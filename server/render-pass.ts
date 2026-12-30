// editor-tabs ET4.3 (ET-D8, бывший SWR1.3; SWR-D4/D5/D6): ЕДИНЫЙ ПРОПУСК на синтез WAV (F-0033, RS-D1) и
// УЧЁТ СПРОСА в нём. Раньше пропуск жил внутри `createAudioRenderer` (audio-render.ts) как карта
// «путь кэша → обещание»; теперь это отдельный модуль, чтобы приоритет процесса и обрыв проверялись юнитами
// с подставными `setPriority`/обрывом, без Gnaural.exe.
//
// Что такое спрос. Каждый, кто сейчас ЖДЁТ этот рендер, — спрос, и у него есть состояние:
//   * проигрыватель (HTTP `/api/audio/file`, `renderGnauralSpectrogramWav`) — всегда «живой»;
//   * вкладка редактора (владелец — сокет, ключ — идентичность файла) — «живая», пока открытие её файла не
//     освобождено; «фон» — вкладка ушла в фон (`spectrogram:release-file`, reason «background»); «закрыта» —
//     вкладку закрыли или закрылся сокет (reason «closed», `dropOwner`). Состояние держит ПРОПУСК, общий для
//     всех сокетов, а не сессия: рендер, который ждут два окна, не должен падать от ухода одного.
//
// Приоритет процесса рендера считается из спроса его ждущих, заново при любом изменении:
//   * хоть один «живой»  -> обычный приоритет;
//   * иначе хоть один «фон» -> idle, рендер доходит до кэша (потолком не считается, не обрывается);
//   * иначе -> БРОШЕННЫЙ: idle и под потолком в два (SWR-D5): когда брошенным становится третий,
//     обрывается СТАРЕЙШИЙ по началу рендера — дерево процесса гасится по PID, временный WAV удаляется,
//     кэш не трогается, все его ждущие получают отказ `RenderAbortedError`.
// Рендер с живым спросом потолком не ограничен и не обрывается никогда. Возврат к оборванному файлу
// рендерит его заново (запись из карты убрана в момент обрыва).
//
// solo-render-demand SRD1.1 (F-0130, SRD-D2/D3): спрос — у ОТКРЫТИЯ, а не у файла. Вкладка показывает файл
// целиком, а каждый набор соло — свой рендер; ждущий, которого отозвали (`RenderRequest.signal`: открытие
// перебито новым набором соло, график закрыт), из набора ждущих убирается, уровень пересчитывается, потолок
// применяется, а обещание ИМЕННО ЭТОГО ждущего сразу отвергается `RenderWithdrawnError`. Рендер, который после
// отзыва не ждёт никто, — брошенный (idle, потолок); другой ждущий того же рендера свой спрос сохраняет. До SRD1.1
// пять смен соло при открытой вкладке давали пять «живых» рендеров без потолка (в T-05 — до 19 одновременно).
//
// score-levels-wait SLW1.4 (F-0144; SLW-D9, D11, D13–D15, D18): ЗАСТОЙ, ПОВТОР И ОСТАНОВКА.
//   * Ход. Движок (SLW1.3) печатает раз в секунду строку пульса `Pulse: stage=… done=… total=… serial=… what=…`;
//     производитель отдаёт каждую строку stdout заданию (`onStdoutLine`, общий читатель `readRenderStdout`), пропуск
//     разбирает пульс и раздаёт ход ВСЕМ ждущим задания (`RenderRequest.onProgress`, присоединившимся тоже).
//   * Застой. `serial` (или стадия) не менялся `RENDER_STALL_MS`; проверка — таймером раз в `STALL_CHECK_MS`, так что
//     и вставший целиком процесс (строки не приходят вовсе) — застой. Судится ТОЛЬКО рендер с живым спросом (обычный
//     приоритет; стал обычным — отсчёт с этого момента), только в стадиях `load` и `synth` (у `generator` свой срок в
//     движке, после `end` судить нечего), и никогда — процесс без единой строки пульса (движок старой сборки, SLW-D4).
//   * Нехватка процессора (load-aware-deadlines LAD2.2, F-0151; LAD-D1, LAD-D8). В `RENDER_STALL_MS` идёт только время,
//     когда процессу было на чём работать: проверка, заставшая рендер в очереди к процессору
//     (`HostKitCore/server/process-cpu-wait.ts`), отрезок не засчитывает; не засчитывается и время, когда стоял сам
//     сервер. Исправный рендер ждёт сколько придётся и продолжает с того же места; зависший в очереди не стоит — его
//     срок прежний и на занятой машине.
//   * Повтор. Застой гасит дерево процесса по PID и удаляет временный файл; если хоть один ждущий — живой ЗРИТЕЛЬ
//     (`RenderRequest.viewer` истинен, а у вкладки ещё и спрос не «закрыта»), то после выхода процесса тот же рендер
//     запускается заново: новый вызов производителя с новым контекстом (новая попытка), ждущие ждут дальше, отказ
//     погашенной попытки поглощается. Без предела (треб. 6). Зрителя нет — рендер гасится без повтора, задание
//     кончается отказом `RenderStalledError` (его никто не показывает).
//   * Состояние. Застой с повтором — событие `render_status` `retrying` (вся диагностика SLW-D15); рендер дошёл или
//     отказал — `cleared`. «Остановить всё» (`stopAll`) гасит все рендеры в `retrying`, кладёт на их КЛЮЧ СОДЕРЖИМОГО
//     (`RenderRequest.contentKey`) отметку «остановлено» и отвергает их ждущих `RenderStoppedError`; пока отметка
//     стоит, тот же ключ отказывается сразу, без запуска. Снимают отметки «Запустить снова» (`restartAll`), правка
//     файла (запрос с новой ревизией исходника снимает отметки этого файла с прежней ревизией) и перезапуск сервера.
//     «Перерисовать всё» (`redrawFile`) гасит все рендеры файла, снимает его отметки и удаляет его кэш.
//
// Без побочных эффектов при импорте. Всё, что трогает ОС (`os.setPriority`, `taskkill`), приходит
// зависимостями с умолчаниями — тесты подставляют свои.

import { stat, unlink } from "node:fs/promises"
import { constants, setPriority as osSetPriority } from "node:os"
import { basename } from "node:path"

import { cpuWaiters, type CpuWaiters } from "../../HostKitCore/server/process-cpu-wait"
import { DEADLINE_TICK_MS } from "../../HostKitCore/server/process-deadline"
import { killProcessTree } from "../../HostKitCore/server/process-tree"
import { projectIdentityKey } from "./project-store"
import {
  RENDER_STOPPED_CODE,
  type RenderStallDiagnostics,
  type RenderStatusEvent,
  type RenderStatusKind,
  type WorkStall,
} from "./protocol"

/**
 * SLW-D9 (владелец, треб. 4: «когда счётчик замер 10 с»): счётчик жизни движка не менялся столько — рендер завис.
 * Своя константа сервера, со сроками клиента не связана: правка `FIRST_ATTEMPT_TIMEOUT_MS` порог гашения не сдвигает.
 */
export const RENDER_STALL_MS = 10_000

/** SLW-D9: период проверки застоя — тот же, что у строк пульса движка (`PULSE_PERIOD_MS`, GnauralPulse.pas). */
export const STALL_CHECK_MS = 1_000

/** Состояние спроса вкладки на файл в пропуске («закрыта» — спроса нет). */
export type FileDemandState = "active" | "background" | "closed"

/** Один ждущий рендер: проигрыватель или вкладка (владелец-сокет + идентичность файла). */
export type RenderDemand =
  | { readonly kind: "player" }
  | { readonly kind: "tab"; readonly owner: string; readonly fileKey: string }

/** Приоритет, который пропуск просит у ОС для процесса рендера. */
export type RenderPriority = "idle" | "normal"

/**
 * Отказ ждущим оборванного рендера (SWR-D5): не ошибка рендера, клиент такие открытия игнорирует. SLW-D18: та же
 * форма у рендеров, погашенных «Перерисовать всё» (причина `redraw`) — их потребители спросят заново по `cleared`.
 */
export class RenderAbortedError extends Error {
  /** SLW-D19: причина обрыва — поле, а не только текст: опрос уровней, погашенный перерисовкой, отвечает «ещё считается». */
  readonly reason: string
  constructor(aLabel: string, aReason = "abandoned") {
    super(`render aborted: ${aReason} (${aLabel})`)
    this.name = "RenderAbortedError"
    this.reason = aReason
  }
}

/** Отказ ОТОЗВАННОМУ ждущему (SRD-D3): открытие больше не нужно клиенту; не ошибка рендера, рендер идёт для других. */
export class RenderWithdrawnError extends Error {
  constructor(aLabel: string) {
    super(`render wait withdrawn (${aLabel})`)
    this.name = "RenderWithdrawnError"
  }
}

/**
 * SLW-D13: рендер остановлен пользователем («Остановить всё») — ЕДИНСТВЕННЫЙ отказ, который застой доводит до
 * ждущих. Код `render-stopped` и ключ содержимого (SLW-D14) доезжают до клиента: HTTP — телом
 * `RenderStoppedRefusal`, ws — полями `code`/`key` у `spectrogram:error`.
 */
export class RenderStoppedError extends Error {
  readonly code: typeof RENDER_STOPPED_CODE = RENDER_STOPPED_CODE
  readonly key: string
  constructor(aKey: string, aLabel: string) {
    super(`render stopped by the user (${aLabel})`)
    this.name = "RenderStoppedError"
    this.key = aKey
  }
}

/** SLW-D9: застой без живого зрителя — погашен без повтора. Внутренний отказ: его никто не показывает. */
export class RenderStalledError extends Error {
  constructor(aLabel: string) {
    super(`render stalled with no viewer (${aLabel})`)
    this.name = "RenderStalledError"
  }
}

/**
 * engine-pcm-memory EPM2.1 (EPM-D6, F-0139): что процесс рендера сказал о себе последней строкой stdout —
 * `Render stats: peakPrivateBytes=<n> pcm=mapped:<a>,copied:<b>,skipped:<c>` (GnauralApp.printRenderStats).
 * Пик частной памяти меряет сам процесс (опрос снаружи пропускает короткие рендеры); счёт — как его
 * PCM-голоса получили звук: отображён WAV / частная копия (не-WAV) / не загружен (заглушён в рендере).
 */
export interface RenderStats {
  /** Пик частной памяти процесса в байтах; null — ОС не сказала (движок печатает -1). */
  readonly peakPrivateBytes: number | null
  readonly pcmMapped: number
  readonly pcmCopied: number
  readonly pcmSkipped: number
}

const RENDER_STATS_RE = /^Render stats: peakPrivateBytes=(-?\d+) pcm=mapped:(\d+),copied:(\d+),skipped:(\d+)\r?$/m

/** Итоговая строка рендера из ЦЕЛОГО stdout процесса; null — строки нет (exe до EPM1.1, обрыв, отказ). */
export const parseRenderStats = (aStdout: string): RenderStats | null => {
  const match = RENDER_STATS_RE.exec(aStdout)
  if (match === null) return null
  const peak = Number(match[1])
  return {
    peakPrivateBytes: peak >= 0 ? peak : null,
    pcmMapped: Number(match[2]),
    pcmCopied: Number(match[3]),
    pcmSkipped: Number(match[4]),
  }
}

/** Поля строки следа (EPM-D6): `peakPrivateMB=45.2 pcm=mapped:30,copied:0,skipped:0` (МБ = 2^20 байт, одна цифра после точки). */
export const formatRenderStatsFields = (aStats: RenderStats): string => {
  const pcm = `pcm=mapped:${aStats.pcmMapped},copied:${aStats.pcmCopied},skipped:${aStats.pcmSkipped}`
  return aStats.peakPrivateBytes === null
    ? pcm
    : `peakPrivateMB=${(aStats.peakPrivateBytes / (1024 * 1024)).toFixed(1)} ${pcm}`
}

/** SLW-D7: стадия движка в строке пульса; `end` — итоговая строка перед `Range:` / `Render stats` / `Done.`. */
export type RenderPulseStage = "load" | "generator" | "synth" | "end"

/** SLW-D7: одна строка пульса движка (GnauralPulse.pas). */
export interface RenderPulse {
  readonly stage: RenderPulseStage
  /** Кадров записано. */
  readonly done: number
  /** Кадров всего; null — неизвестно (движок печатает -1). */
  readonly total: number | null
  /** Счётчик жизни: законченные единицы работы, монотонен в пределах запуска. */
  readonly serial: number
  /** Что движок делает сейчас; пусто — движок напечатал `-`. */
  readonly what: string
}

const PULSE_RE = /^Pulse: stage=(load|generator|synth|end) done=(\d+) total=(-?\d+) serial=(\d+) what=(.*?)\r?$/

/** SLW-D7: строка пульса движка; null — это не строка пульса. Разбор — здесь, рядом с `parseRenderStats`. */
export const parsePulseLine = (aLine: string): RenderPulse | null => {
  const match = PULSE_RE.exec(aLine)
  if (match === null) return null
  const total = Number(match[3])
  const what = match[5] ?? ""
  return {
    stage: match[1] as RenderPulseStage,
    done: Number(match[2]),
    total: total >= 0 ? total : null,
    serial: Number(match[4]),
    what: what === "-" ? "" : what,
  }
}

/**
 * SLW1.4: ОБЩИЙ читатель stdout процесса рендера. Возвращает ВЕСЬ текст (как прежнее `new Response(stdout).text()` —
 * для `parseRenderStats` и `Range:`), а каждую законченную строку по мере прихода отдаёт `aOnLine` — так пульс
 * движка доходит до задания пропуска, пока процесс ещё работает. Без `aOnLine` — прежнее чтение целиком.
 */
export const readRenderStdout = async (
  aStream: ReadableStream<Uint8Array> | null | undefined,
  aOnLine?: (aLine: string) => void,
): Promise<string> => {
  if (aStream === null || aStream === undefined) return ""
  if (aOnLine === undefined) return await new Response(aStream).text()
  const emit = (aLine: string): void => {
    try {
      aOnLine(aLine.endsWith("\r") ? aLine.slice(0, -1) : aLine)
    } catch {
      // разбор строки не имеет права оборвать чтение канала: непрочитанный канал остановил бы движок
    }
  }
  const decoder = new TextDecoder()
  const reader = aStream.getReader()
  let text = ""
  let pending = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = decoder.decode(value, { stream: true })
    text += chunk
    pending += chunk
    let newline = pending.indexOf("\n")
    while (newline >= 0) {
      emit(pending.slice(0, newline))
      pending = pending.slice(newline + 1)
      newline = pending.indexOf("\n")
    }
  }
  const tail = decoder.decode()
  text += tail
  pending += tail
  if (pending !== "") emit(pending)
  return text
}

/**
 * SLW-D14: ревизия исходника для отметок «остановлено» — размер и время изменения файла. Правка меняет ревизию, и
 * запрос с новой ревизией снимает отметки этого файла с прежней. Файла нет — пустая строка (отметки не трогаются).
 */
export const sourceRevision = async (aSourcePath: string): Promise<string> => {
  try {
    const info = await stat(aSourcePath)
    return `${info.size}:${info.mtimeMs}`
  } catch {
    return ""
  }
}

/** SLW-D5/D9: ход рендера для ждущих — из последней строки пульса текущей попытки. */
export interface RenderProgress {
  /** null — строк пульса этой попытки ещё не было (или движок старой сборки). */
  readonly stage: RenderPulseStage | null
  readonly done: number | null
  readonly total: number | null
  readonly serial: number | null
  /** Номер попытки (1 — первая; после застоя — следующая). */
  readonly attempt: number
  /** Последний застой этого рендера; null — не было. */
  readonly stall: WorkStall | null
  /** LAD-D10: рендер стоит, потому что ему не дают процессор; пошёл или больше не ждёт — `false`. */
  readonly waitsForCpu: boolean
}

/** Что пропуск даёт замыканию рендера: узнать PID процесса и путь временного WAV, спросить про обрыв. */
export interface RenderJobContext {
  /** Рендер породил процесс: пропуск применит к нему текущий приоритет (а при обрыве — погасит дерево). */
  readonly onSpawn: (aPid: number) => void
  /** Путь временного WAV, который пропуск удалит при обрыве. */
  readonly setTempWav: (aPath: string) => void
  /** Рендер оборван (брошенный, застой этой попытки, остановка): завершать его нужно без переименования в кэш. */
  readonly isAborted: () => boolean
  /** EPM2.1: итоговая строка процесса рендера (parseRenderStats) — в строку следа «render завершён». */
  readonly reportStats: (aStats: RenderStats) => void
  /** SLW1.4: строка stdout процесса по мере прихода (`readRenderStdout`) — пропуск берёт из неё пульс движка. */
  readonly onStdoutLine: (aLine: string) => void
  /** SLW-D9: номер этой попытки (1 — первая). */
  readonly attempt: number
  /**
   * SLW-D16: итог ВСЕГО задания (всех попыток), после выхода процесса последней: исполнен — рендер дошёл, отвергнут —
   * его отказом. Окно куска разрешается им, а не первой упавшей попыткой.
   */
  readonly finished: Promise<void>
}

/** Узкая часть пропуска, которой пользуются сессии спектрограммы (через источник звука сокета). */
export interface RenderDemandControl {
  /** Состояние спроса вкладки `owner` на файл `fileKey`; «closed» убирает запись. */
  readonly setFileState: (aOwner: string, aFileKey: string, aState: FileDemandState) => void
  /** Сокет закрылся: все его спросы сняты. */
  readonly dropOwner: (aOwner: string) => void
}

export interface RenderPassDeps {
  /** `os.setPriority` по умолчанию; бросок (процесс уже вышел) глотается и пишется в след. */
  readonly setPriority?: (aPid: number, aLevel: RenderPriority) => void
  /** Через сколько после потери спроса понижать приоритет; 0 — сразу. По умолчанию `LOWER_DELAY_MS`. */
  readonly lowerDelayMs?: number
  /** Погасить ДЕРЕВО процесса по PID; по умолчанию — HostKitCore/server/process-tree.ts. */
  readonly killTree?: (aPid: number) => Promise<void>
  /** Удалить временный WAV (тесты подставляют свой; ошибки не важны). */
  readonly removeFile?: (aPath: string) => Promise<void>
  /** След (SWR-D6): строка в ui-diag.log. */
  readonly diag?: (aLine: string) => void
  readonly now?: () => number
  /** Потолок брошенных рендеров (SWR-D5). */
  readonly maxAbandoned?: number
  /** SLW-D15: публикация `render_status` в ws-тему `"ui"`; нет — состояние видно только снимком. */
  readonly publish?: (aEvent: RenderStatusEvent) => void
  /** SLW-D9: порог застоя (тесты); по умолчанию `RENDER_STALL_MS`. */
  readonly stallMs?: number
  /** SLW-D9: период проверки застоя (тесты); по умолчанию `STALL_CHECK_MS`. */
  readonly stallCheckMs?: number
  /** LAD2.2: кто сейчас ждёт процессор (тесты); по умолчанию снимок потоков системы. */
  readonly waiters?: CpuWaiters
}

export interface RenderRequest {
  readonly demand: RenderDemand
  /** Имя файла для строк следа (исходник, не хэш-имя кэша). */
  readonly label?: string
  /**
   * SRD-D3: отзыв ЭТОГО ждущего. Сработал — ждущий выбывает из расчёта уровня, его обещание отвергается
   * `RenderWithdrawnError`; сработал до вызова — рендер не запускается и к идущему никто не присоединяется.
   */
  readonly signal?: AbortSignal
  /**
   * SLW-D9: ждёт ли этот ждущий результат ПРЯМО СЕЙЧАС (пользователь смотрит). Повтор после застоя запускается,
   * только если хоть один предикат истинен (у вкладки — ещё и её спрос не «закрыта»). Нет — не зритель (фоновый
   * рендер, прогрев).
   */
  readonly viewer?: () => boolean
  /** SLW-D14: ключ содержимого для отметки «остановлено»; по умолчанию — `aCachePath`. Берётся у создавшего задание. */
  readonly contentKey?: string
  /** SLW-D15: вид рендера для диалога и следа; по умолчанию `full`. */
  readonly kind?: RenderStatusKind
  /** SLW-D15: набор голосов (`mix` или `solo:<id,…>`); по умолчанию `mix`. */
  readonly set?: string
  /** SLW-D14/D18: исходник рендера — для снятия отметок правкой и для «Перерисовать всё». */
  readonly sourcePath?: string
  /** SLW-D14: ревизия исходника (`sourceRevision`); новая снимает отметки файла с прежней. */
  readonly revision?: string
  /** SLW-D15: запрошенный интервал куска, секунды. */
  readonly rangeSec?: readonly [number, number]
  /** SLW-D11: ход рендера этому ждущему (и присоединившемуся — сразу текущий). */
  readonly onProgress?: (aProgress: RenderProgress) => void
}

export interface RenderPass {
  /**
   * F-0033: второй желающий за тем же `aCachePath` ЖДЁТ первого. Обещание лежит в карте ДО первого await
   * (RS-D3). Отказ первого — отказ и ему (причина общая).
   */
  readonly renderOnce: (
    aCachePath: string,
    aRequest: RenderRequest,
    aProduce: (aContext: RenderJobContext) => Promise<void>,
  ) => Promise<string>
  readonly control: RenderDemandControl
  /** Для тестов и диагностики: сколько рендеров идёт и сколько из них брошенных. */
  readonly stats: () => { readonly inFlight: number; readonly abandoned: number }
  /** Для тестов: сколько ждущих сейчас у всех идущих рендеров вместе. */
  readonly waiterCount: () => number
  /** SLW-D15: «Остановить всё» — сколько рендеров остановлено. */
  readonly stopAll: () => number
  /** SLW-D15: «Запустить снова» — сколько отметок снято. */
  readonly restartAll: () => number
  /** SLW-D18: «Перерисовать всё» файла — погасить его рендеры, снять отметки, удалить кэш (`aDeleteCache`), `cleared`. */
  readonly redrawFile: (aSourcePath: string, aDeleteCache: () => Promise<void>) => Promise<void>
  /** SLW-D15: снимок текущих `retrying` и `stopped` — для открытия сокета. */
  readonly statusSnapshot: () => RenderStatusEvent[]
  /** SLW-D9: одна проверка застоя (её же зовёт таймер раз в `stallCheckMs`). */
  readonly checkStalls: () => void
}

type JobLevel = "normal" | "background" | "abandoned"

interface Waiter {
  readonly demand: RenderDemand
  readonly viewer: (() => boolean) | undefined
  readonly onProgress: ((aProgress: RenderProgress) => void) | undefined
}

/** SLW-D9: одна попытка задания — один процесс движка. */
interface Attempt {
  readonly n: number
  pid: number | null
  tempWav: string | null
  /** Погашена (застой, остановка, перерисовка): её отказ не доходит до ждущих. */
  killed: boolean
  /** Последняя строка пульса этой попытки; null — строк не было. */
  pulse: RenderPulse | null
  /** Когда `serial` или стадия менялись в последний раз (или спрос стал живым) — от этого считается застой. */
  lastMoveAt: number
  /** LAD2.2: до какого времени отрезки уже разобраны проверкой застоя. */
  checkedAt: number
  /** LAD2.2: сколько с последнего движения рендер стоял без процессора — в застой не идёт. */
  starvedMs: number
  /** LAD2.2: по обычным часам срок застоя вышел, но рендеру не хватало процессора (строка следа уже есть). */
  held: boolean
  /** LAD-D10: по последней проверке рендер стоит в очереди к процессору — это показывается в окне. */
  waitsForCpu: boolean
  /** Отложенное понижение приоритета (`lowerDelayMs`); null — не ждёт. */
  lowering: ReturnType<typeof setTimeout> | null
}

interface JobMeta {
  readonly contentKey: string
  readonly kind: RenderStatusKind
  readonly set: string
  readonly sourcePath: string | null
  /** Идентичность исходника (`projectIdentityKey`); null — исходник не назван. */
  readonly fileId: string | null
  readonly revision: string | null
  readonly rangeSec: readonly [number, number] | null
}

interface Job {
  readonly cachePath: string
  readonly label: string
  readonly startedAt: number
  readonly seq: number
  readonly waiters: Set<Waiter>
  readonly meta: JobMeta
  readonly produce: (aContext: RenderJobContext) => Promise<void>
  level: JobLevel
  attempt: Attempt
  /** EPM2.1: что процесс сказал о себе (reportStats); null — не сказал (подставной рендер, сборка, exe старше). */
  stats: RenderStats | null
  /** Оборван брошенным (SWR-D5). */
  aborted: boolean
  /** Остановлен пользователем или перерисовкой (SLW-D14, D18): ждущим отказано, повтора нет. */
  stopped: boolean
  /** Отказ, которым кончилось оборванное или остановленное задание (для `finished`). */
  abortError: unknown
  settled: boolean
  /** SLW-D9: решение, принятое при застое текущей попытки: повторить после выхода процесса. */
  retryAfterExit: boolean
  /** SLW-D15: опубликовано `retrying` (строка диалога есть). */
  retrying: boolean
  lastStall: WorkStall | null
  readonly result: Promise<string>
  readonly resolveResult: (aPath: string) => void
  readonly rejectResult: (aError: unknown) => void
  readonly finished: Promise<void>
  readonly resolveFinished: () => void
  readonly rejectFinished: (aError: unknown) => void
}

/** SLW-D14/D15: состояние ключа содержимого — `retrying` (задание идёт) или `stopped` (отметка). */
interface KeyStatus {
  readonly state: "retrying" | "stopped"
  readonly diagnostics: RenderStallDiagnostics
  readonly fileId: string | null
  readonly revision: string | null
}

// В типах Node нет PRIORITY_IDLE: на Windows PRIORITY_LOW (19) — это IDLE_PRIORITY_CLASS (libuv). Замерено
// 2026-10-28 на запущенном процессе: PriorityClass Normal -> Idle -> Normal через `Get-Process`.
const defaultSetPriority = (aPid: number, aLevel: RenderPriority): void => {
  osSetPriority(aPid, aLevel === "idle" ? constants.priority.PRIORITY_LOW : constants.priority.PRIORITY_NORMAL)
}

// linux-macos LMX7.5: в Linux и macOS вернуть приоритет без прав администратора нельзя (EACCES). А спрос открытого файла
// на десятки миллисекунд пропадает, пока страница меняет один запрос другим: понизь мы сразу — показанный файл считался
// бы на приоритете фоновых до конца. Поэтому там понижает только пропажа, которая держится.
const LOWER_DELAY_MS = process.platform === "win32" ? 0 : 1_000

const stateKey = (aOwner: string, aFileKey: string): string => `${aOwner}\u0000${aFileKey}`

const levelWord = (aLevel: JobLevel): string => (aLevel === "background" ? "фон" : "брошен")

const kindWord = (aKind: RenderStatusKind): string =>
  aKind === "chunk" ? "кусок" : aKind === "export" ? "экспорт" : "полный"

/** Ключ в строке следа: у пути — только имя (каталог кэша один), остальное — как есть. */
const keyWord = (aKey: string): string => basename(aKey)

const seconds = (aMs: number): number => Math.round(aMs / 100) / 10

export const createRenderPass = (aDeps: RenderPassDeps = {}): RenderPass => {
  const setPriority = aDeps.setPriority ?? defaultSetPriority
  const lowerDelayMs = aDeps.lowerDelayMs ?? LOWER_DELAY_MS
  const killTree = aDeps.killTree ?? killProcessTree
  const removeFile = aDeps.removeFile ?? ((aPath: string) => unlink(aPath))
  const diag = aDeps.diag ?? ((): void => undefined)
  const now = aDeps.now ?? Date.now
  const maxAbandoned = aDeps.maxAbandoned ?? 2
  const publish = aDeps.publish ?? ((): void => undefined)
  const stallMs = aDeps.stallMs ?? RENDER_STALL_MS
  const stallCheckMs = aDeps.stallCheckMs ?? STALL_CHECK_MS
  const waiters = aDeps.waiters ?? cpuWaiters

  const jobs = new Map<string, Job>()
  // Состояние спроса вкладок: нет записи = «закрыта».
  const fileStates = new Map<string, FileDemandState>()
  // SLW-D14/D15: состояние ключей содержимого — `retrying` идущих заданий и отметки `stopped`.
  const statuses = new Map<string, KeyStatus>()
  let jobSeq = 0
  let stallTimer: ReturnType<typeof setInterval> | null = null

  const say = (aLine: string): void => {
    try {
      diag(aLine)
    } catch {
      // след не имеет права уронить рендер
    }
  }

  const emit = (aEvent: RenderStatusEvent): void => {
    try {
      publish(aEvent)
    } catch {
      // публикация не имеет права уронить рендер
    }
  }

  const levelOf = (aJob: Job): JobLevel => {
    let background = false
    for (const waiter of aJob.waiters) {
      if (waiter.demand.kind === "player") return "normal"
      const state = fileStates.get(stateKey(waiter.demand.owner, waiter.demand.fileKey)) ?? "closed"
      if (state === "active") return "normal"
      if (state === "background") background = true
    }
    return background ? "background" : "abandoned"
  }

  /** SLW-D9: живой зритель — предикат истинен, а у вкладки ещё и спрос не «закрыта» (сокет не ушёл). */
  const isViewer = (aWaiter: Waiter): boolean => {
    if (aWaiter.viewer === undefined) return false
    let watching = false
    try {
      watching = aWaiter.viewer() === true
    } catch {
      watching = false
    }
    if (!watching) return false
    if (aWaiter.demand.kind === "tab") return fileStates.has(stateKey(aWaiter.demand.owner, aWaiter.demand.fileKey))
    return true
  }

  const hasViewer = (aJob: Job): boolean => [...aJob.waiters].some(isViewer)

  const line = (aJob: Job, aText: string, aTail = ""): void => {
    say(`render ${aText} файл=${aJob.label} pid=${aJob.attempt.pid ?? "—"} ms=${now() - aJob.startedAt}${aTail}`)
  }

  const progressOf = (aJob: Job): RenderProgress => {
    const pulse = aJob.attempt.pulse
    return {
      stage: pulse?.stage ?? null,
      done: pulse?.done ?? null,
      total: pulse?.total ?? null,
      serial: pulse?.serial ?? null,
      attempt: aJob.attempt.n,
      stall: aJob.lastStall,
      waitsForCpu: aJob.attempt.waitsForCpu,
    }
  }

  const tellWaiter = (aWaiter: Waiter, aProgress: RenderProgress): void => {
    if (aWaiter.onProgress === undefined) return
    try {
      aWaiter.onProgress(aProgress)
    } catch {
      // ход — подсказка ждущему; его сбой рендер не трогает
    }
  }

  const notify = (aJob: Job): void => {
    const progress = progressOf(aJob)
    for (const waiter of aJob.waiters) tellWaiter(waiter, progress)
  }

  /** SLW-D15: диагностика задания для диалога — стадия и предмет из пульса текущей попытки (или последнего застоя). */
  const diagnosticsOf = (aJob: Job): RenderStallDiagnostics => {
    const attempt = aJob.attempt
    const pulse = attempt.pulse
    const at = now()
    return {
      key: aJob.meta.contentKey,
      filePath: aJob.meta.sourcePath ?? aJob.label,
      set: aJob.meta.set,
      kind: aJob.meta.kind,
      rangeSec: aJob.meta.rangeSec,
      stage: pulse?.stage ?? aJob.lastStall?.stage ?? null,
      what: pulse?.what ?? aJob.lastStall?.what ?? null,
      attempt: attempt.n,
      stalledSec: seconds(at - attempt.lastMoveAt),
      elapsedSec: seconds(at - aJob.startedAt),
      pid: attempt.pid,
      serial: pulse?.serial ?? null,
      done: pulse?.done ?? null,
      total: pulse?.total ?? null,
      atMs: at,
    }
  }

  const statusEvent = (aStatus: KeyStatus): RenderStatusEvent => ({
    type: "render_status",
    state: aStatus.state,
    ...aStatus.diagnostics,
  })

  /** SLW-D15: строка задания уходит из диалога — рендер дошёл, отказал, оборван, погашен без зрителя. */
  const dropRetrying = (aJob: Job): void => {
    if (!aJob.retrying) return
    aJob.retrying = false
    const status = statuses.get(aJob.meta.contentKey)
    if (status?.state === "retrying") statuses.delete(aJob.meta.contentKey)
    emit({
      type: "render_status",
      state: "cleared",
      filePath: aJob.meta.sourcePath ?? aJob.label,
      keys: [aJob.meta.contentKey],
      redraw: false,
    })
  }

  /** Отсчёт застоя — с этого момента. */
  const restartStall = (aAttempt: Attempt): void => {
    aAttempt.lastMoveAt = now()
    aAttempt.starvedMs = 0
    aAttempt.held = false
  }

  /** LAD2.2: отрезок от прошлой проверки (или движения) до `aAt` в застой не идёт. */
  const excuse = (aAttempt: Attempt, aAt: number): void => {
    aAttempt.starvedMs += Math.max(0, aAt - Math.max(aAttempt.lastMoveAt, aAttempt.checkedAt))
    aAttempt.checkedAt = aAt
  }

  const applyPriority = (aJob: Job, aLevel: RenderPriority): void => {
    const pid = aJob.attempt.pid
    if (pid === null) return
    try {
      setPriority(pid, aLevel)
    } catch (error) {
      say(
        `render приоритет ${aLevel} НЕ ВЫСТАВЛЕН файл=${aJob.label} pid=${pid} ` +
          `(${error instanceof Error ? error.message : String(error)})`,
      )
    }
  }

  const lower = (aJob: Job, aLevel: JobLevel): void => {
    applyPriority(aJob, "idle")
    line(aJob, `понижен до idle (${levelWord(aLevel)})`)
  }

  const lowerLater = (aJob: Job): void => {
    const attempt = aJob.attempt
    attempt.lowering = setTimeout(() => {
      attempt.lowering = null
      if (aJob.level === "normal" || aJob.attempt !== attempt || attempt.killed || aJob.settled) return
      lower(aJob, aJob.level)
    }, lowerDelayMs)
    attempt.lowering.unref?.()
  }

  /** Применить смену уровня к уже запущенному процессу и сказать об этом в следе (SWR-D6). */
  const announce = (aJob: Job, aPrev: JobLevel | null, aNext: JobLevel): void => {
    if (aJob.attempt.lowering !== null) {
      // Процесс ещё на обычном приоритете: вернулся спрос — понижать нечего, сменился фон на «брошен» — скажет таймер.
      if (aNext !== "normal") return
      clearTimeout(aJob.attempt.lowering)
      aJob.attempt.lowering = null
      return
    }
    if (aNext === "normal") {
      applyPriority(aJob, "normal")
      line(aJob, "обычный приоритет (спрос)")
      return
    }
    if (aPrev === null || aPrev === "normal") {
      if (lowerDelayMs > 0) lowerLater(aJob)
      else lower(aJob, aNext)
      return
    }
    // фон <-> брошен: процесс уже в idle, меняется только то, считается ли он под потолком
    line(aJob, `остаётся idle: ${levelWord(aPrev)} -> ${levelWord(aNext)}`)
  }

  /** Погасить текущую попытку: процесс по PID (или сразу при появлении, onSpawn) и её временный файл. */
  const killAttempt = (aAttempt: Attempt): Promise<void> => {
    aAttempt.killed = true
    const kills: Promise<void>[] = []
    if (aAttempt.pid !== null) kills.push(killTree(aAttempt.pid).catch(() => undefined))
    if (aAttempt.tempWav !== null) kills.push(removeFile(aAttempt.tempWav).catch(() => undefined))
    return Promise.all(kills).then(() => undefined)
  }

  /** SWR-D5: обрыв брошенного — дерево по PID, временный WAV, отказ ждущим; кэш не трогается. */
  const abortJob = async (aJob: Job): Promise<void> => {
    aJob.aborted = true
    if (jobs.get(aJob.cachePath) === aJob) jobs.delete(aJob.cachePath)
    line(aJob, "ОБОРВАН брошенный (третий)")
    dropRetrying(aJob)
    const error = new RenderAbortedError(aJob.label)
    aJob.abortError = error
    await killAttempt(aJob.attempt)
    aJob.rejectResult(error)
  }

  const enforceCap = (): void => {
    const abandoned = [...jobs.values()]
      .filter((aJob) => aJob.level === "abandoned")
      .sort((aLeft, aRight) => aLeft.startedAt - aRight.startedAt || aLeft.seq - aRight.seq)
    while (abandoned.length > maxAbandoned) {
      const oldest = abandoned.shift()
      if (oldest === undefined) break
      void abortJob(oldest)
    }
  }

  const recompute = (aJob: Job): void => {
    if (aJob.aborted || aJob.settled || aJob.stopped) return
    const next = levelOf(aJob)
    const prev = aJob.level
    if (next === prev) return
    aJob.level = next
    // SLW-D9: спрос стал живым — отсчёт застоя с этого момента (в фоне Windows вправе не давать процессор вовсе).
    if (next === "normal") restartStall(aJob.attempt)
    // До появления процесса приоритет применять не к чему: его применит onSpawn по текущему уровню.
    if (aJob.attempt.pid !== null) announce(aJob, prev, next)
  }

  const recomputeAll = (): void => {
    for (const job of [...jobs.values()]) recompute(job)
    enforceCap()
  }

  const settle = (aJob: Job, aError: unknown, aFailed: boolean): void => {
    aJob.settled = true
    if (jobs.get(aJob.cachePath) === aJob) jobs.delete(aJob.cachePath)
    // EPM2.1 (EPM-D6): конец рендера виден в следе — с пиком памяти процесса и счётом его PCM-голосов, когда
    // процесс их назвал; без строки (exe старше EPM1.1, сборка без процесса) — та же строка без полей.
    const tail = aJob.stats === null ? "" : ` ${formatRenderStatsFields(aJob.stats)}`
    const attemptTail = aJob.attempt.n > 1 ? ` попытка=${aJob.attempt.n}` : ""
    if (aFailed) {
      const reason = aError instanceof Error ? aError.message : String(aError)
      line(aJob, "ошибка", `${tail}${attemptTail} (${reason.split(/\r?\n/)[0] ?? ""})`)
    } else {
      line(aJob, "завершён", `${tail}${attemptTail}`)
    }
    // SLW-D15: строка диалога уходит — рендер дошёл (или отказал по другой причине).
    dropRetrying(aJob)
    if (aFailed) aJob.rejectResult(aError)
    else aJob.resolveResult(aJob.cachePath)
  }

  /** SLW-D9: застой текущей попытки — погасить; повтор после выхода процесса, если есть живой зритель. */
  const stall = (aJob: Job, aStillMs: number): void => {
    const attempt = aJob.attempt
    const pulse = attempt.pulse
    if (pulse === null) return
    aJob.lastStall = { attempt: attempt.n, stage: pulse.stage, what: pulse.what }
    const retry = hasViewer(aJob)
    aJob.retryAfterExit = retry
    say(
      `render рендер завис файл=${aJob.label} pid=${attempt.pid ?? "—"} serial=${pulse.serial} stage=${pulse.stage} ` +
        `what=${pulse.what === "" ? "-" : pulse.what} attempt=${attempt.n} без движения ms=${aStillMs} ` +
        (attempt.starvedMs > 0 ? `и без процессора ms=${attempt.starvedMs} ` : "") +
        `вид=${kindWord(aJob.meta.kind)} набор=${aJob.meta.set} ключ=${keyWord(aJob.meta.contentKey)} ` +
        `-> ${retry ? `повтор, попытка ${attempt.n + 1}` : "погашен без повтора: зрителя нет"}`,
    )
    if (retry) {
      const status: KeyStatus = {
        state: "retrying",
        diagnostics: diagnosticsOf(aJob),
        fileId: aJob.meta.fileId,
        revision: aJob.meta.revision,
      }
      statuses.set(aJob.meta.contentKey, status)
      aJob.retrying = true
      emit(statusEvent(status))
      notify(aJob)
    }
    void killAttempt(attempt)
  }

  const checkStalls = (): void => {
    if (jobs.size === 0) {
      if (stallTimer !== null) {
        clearInterval(stallTimer)
        stallTimer = null
      }
      return
    }
    const at = now()
    for (const job of [...jobs.values()]) {
      if (job.settled || job.aborted || job.stopped) continue
      const attempt = job.attempt
      if (attempt.killed) continue // уже ждёт выхода процесса
      const stood = at - attempt.lastMoveAt
      // Снимок потоков стоит ~10 мс — только рендеру, который и правда стоит, а не ждёт своей секундной строки. Фон не
      // спрашивается: процессор ему и не обещан.
      const starved = job.level === "normal" && stood >= 2 * stallCheckMs && attempt.pid !== null && waiters()?.has(attempt.pid) === true
      if (attempt.waitsForCpu !== starved) {
        attempt.waitsForCpu = starved
        notify(job)
      }
      // Старый движок (ни одной строки пульса) не судится.
      if (attempt.pulse === null) continue
      // `generator` — свой срок в движке (30 с); `end` — итоговые строки, судить нечего.
      if (attempt.pulse.stage !== "load" && attempt.pulse.stage !== "synth") continue
      // Фон не судится (треб. 6): без живого спроса Windows вправе не давать процессу процессор.
      if (job.level !== "normal") continue
      if (starved) excuse(attempt, at)
      attempt.checkedAt = at
      const still = stood - attempt.starvedMs
      if (still >= stallMs) {
        stall(job, still)
      } else if (stood >= stallMs && !attempt.held) {
        attempt.held = true
        line(job, "ждёт процессор: застоем не считается", ` без движения ms=${stood} из них без процессора ms=${attempt.starvedMs}`)
      }
    }
  }

  const ensureStallTimer = (): void => {
    if (stallTimer !== null) return
    let tickAt = performance.now()
    stallTimer = setInterval(() => {
      const elapsed = performance.now() - tickAt
      tickAt += elapsed
      // LAD2.2: стоял сам сервер — строки пульса ещё не прочитаны, судить по ним рано (порог — как у `startProcessDeadline`).
      if (elapsed - stallCheckMs > DEADLINE_TICK_MS) for (const job of jobs.values()) excuse(job.attempt, now())
      checkStalls()
    }, stallCheckMs)
    ;(stallTimer as { unref?: () => void }).unref?.()
  }

  const contextFor = (aJob: Job, aAttempt: Attempt): RenderJobContext => ({
    attempt: aAttempt.n,
    finished: aJob.finished,
    onSpawn: (aPid) => {
      aAttempt.pid = aPid
      // SLW-D9: строка на КАЖДЫЙ запуск процесса — по ней замок SLW2.2 находит, кого заморозить.
      say(
        `render процесс pid=${aPid} попытка=${aAttempt.n} вид=${kindWord(aJob.meta.kind)} набор=${aJob.meta.set} ` +
          `ключ=${keyWord(aJob.meta.contentKey)} файл=${aJob.label}`,
      )
      if (aJob.aborted || aJob.stopped || aAttempt.killed) {
        // Обрыв пришёл, пока процесса ещё не было: гасим сразу, как он появился.
        void killTree(aPid).catch(() => undefined)
        return
      }
      if (aJob.level !== "normal") announce(aJob, null, aJob.level)
    },
    setTempWav: (aPath) => {
      aAttempt.tempWav = aPath
    },
    isAborted: () => aJob.aborted || aJob.stopped || aAttempt.killed,
    reportStats: (aStats) => {
      aJob.stats = aStats
    },
    onStdoutLine: (aLine) => {
      if (aAttempt !== aJob.attempt || aAttempt.killed) return
      const pulse = parsePulseLine(aLine)
      if (pulse === null) return
      const previous = aAttempt.pulse
      if (previous === null || previous.serial !== pulse.serial || previous.stage !== pulse.stage) {
        if (aAttempt.held) line(aJob, "дождался процессора, идёт дальше", ` стоял ms=${now() - aAttempt.lastMoveAt}`)
        restartStall(aAttempt)
        aAttempt.waitsForCpu = false
      }
      aAttempt.pulse = pulse
      notify(aJob)
    },
  })

  const newAttempt = (aN: number): Attempt => ({
    n: aN,
    pid: null,
    tempWav: null,
    killed: false,
    pulse: null,
    lastMoveAt: now(),
    checkedAt: now(),
    starvedMs: 0,
    held: false,
    waitsForCpu: false,
    lowering: null,
  })

  /** SLW-D9: попытки задания — каждая новым вызовом производителя; следующая — только после выхода процесса прежней. */
  const runAttempts = async (aJob: Job): Promise<void> => {
    let failure: { readonly error: unknown } | null = null
    try {
      for (;;) {
        const attempt = aJob.attempt
        let threw = false
        let error: unknown
        try {
          await aJob.produce(contextFor(aJob, attempt))
        } catch (caught) {
          threw = true
          error = caught
        }
        if (aJob.aborted || aJob.stopped) {
          // Обрыв брошенного, «Остановить всё», «Перерисовать всё»: ждущим уже отказано, процесс погашен —
          // замыкание дошло до конца, убрать то, что осталось.
          if (attempt.tempWav !== null) await removeFile(attempt.tempWav).catch(() => undefined)
          failure = { error: aJob.abortError }
          return
        }
        if (attempt.killed) {
          // Погашена за застой: её отказ («gnaural render failed», код 1) ждущим не отдаётся.
          if (attempt.tempWav !== null) await removeFile(attempt.tempWav).catch(() => undefined)
          if (aJob.retryAfterExit && hasViewer(aJob)) {
            aJob.attempt = newAttempt(attempt.n + 1)
            aJob.stats = null
            notify(aJob)
            continue
          }
          if (aJob.retryAfterExit) line(aJob, "повтор отменён: зрителя больше нет")
          const stalled = new RenderStalledError(aJob.label)
          settle(aJob, stalled, true)
          failure = { error: stalled }
          return
        }
        if (threw) {
          settle(aJob, error, true)
          failure = { error }
        } else {
          settle(aJob, undefined, false)
        }
        return
      }
    } finally {
      if (failure === null) aJob.resolveFinished()
      else aJob.rejectFinished(failure.error)
    }
  }

  /** SRD-D3: отозванный ждущий выбывает; уровень и потолок — заново. Завершённому или оборванному — ничего. */
  const withdraw = (aJob: Job, aWaiter: Waiter): void => {
    if (aJob.settled || aJob.aborted || aJob.stopped) return
    if (!aJob.waiters.delete(aWaiter)) return
    line(aJob, `ждущий отозван (осталось ${aJob.waiters.size})`)
    recompute(aJob)
    enforceCap()
  }

  /** Ожидание одного ждущего: путь кэша или отказ рендера — либо RenderWithdrawnError при отзыве (SRD-D3). */
  const waitFor = (aJob: Job, aWaiter: Waiter, aSignal: AbortSignal | undefined): Promise<string> => {
    if (aSignal === undefined) return aJob.result
    return new Promise<string>((aResolve, aReject) => {
      const onAbort = (): void => {
        withdraw(aJob, aWaiter)
        aReject(new RenderWithdrawnError(aJob.label))
      }
      aSignal.addEventListener("abort", onAbort, { once: true })
      aJob.result.then(
        (aPath) => {
          aSignal.removeEventListener("abort", onAbort)
          aResolve(aPath)
        },
        (aError: unknown) => {
          aSignal.removeEventListener("abort", onAbort)
          aReject(aError)
        },
      )
    })
  }

  /** SLW-D14: запрос с новой ревизией исходника снимает отметки «остановлено» этого файла с прежней ревизией. */
  const clearStaleMarks = (aSourcePath: string, aRevision: string): void => {
    if (aRevision === "") return
    const fileId = projectIdentityKey(aSourcePath)
    const keys: string[] = []
    for (const [key, status] of [...statuses]) {
      if (status.state !== "stopped" || status.fileId !== fileId) continue
      if (status.revision === null || status.revision === "" || status.revision === aRevision) continue
      statuses.delete(key)
      keys.push(key)
    }
    if (keys.length === 0) return
    say(`render отметки «остановлено» сняты правкой файл=${basename(aSourcePath)} ключей=${keys.length}`)
    emit({ type: "render_status", state: "cleared", filePath: aSourcePath, keys, redraw: false })
  }

  const renderOnce: RenderPass["renderOnce"] = async (aCachePath, aRequest, aProduce) => {
    const signal = aRequest.signal
    const label = aRequest.label ?? basename(aCachePath)
    // SRD-D3: открытие отозвали раньше, чем оно дошло сюда, — ни своего рендера, ни присоединения к чужому.
    if (signal?.aborted === true) throw new RenderWithdrawnError(label)
    const contentKey = aRequest.contentKey ?? aCachePath
    if (aRequest.sourcePath !== undefined && aRequest.revision !== undefined) {
      clearStaleMarks(aRequest.sourcePath, aRequest.revision)
    }
    // SLW-D14: ключ остановлен пользователем — отказ сразу, без запуска движка (готовый файл кэша вызывающий
    // проверил раньше: он отдаётся и при отметке).
    if (statuses.get(contentKey)?.state === "stopped") {
      say(`render отказ: остановлено пользователем файл=${label} ключ=${keyWord(contentKey)}`)
      throw new RenderStoppedError(contentKey, label)
    }
    const waiter: Waiter = { demand: aRequest.demand, viewer: aRequest.viewer, onProgress: aRequest.onProgress }
    const running = jobs.get(aCachePath)
    if (running !== undefined) {
      // Второй желающий ЖДЁТ первого, а не запускает свой Gnaural. Его спрос может вернуть рендер к
      // обычному приоритету (вернулись к файлу, открыл проигрыватель) — пересчёт ДО ожидания.
      running.waiters.add(waiter)
      recompute(running)
      enforceCap()
      // SLW-D11: присоединившийся сразу видит тот же ход, что и остальные ждущие.
      if (running.attempt.pulse !== null || running.attempt.n > 1) tellWaiter(waiter, progressOf(running))
      return await waitFor(running, waiter, signal)
    }

    let resolveResult: (aPath: string) => void = () => undefined
    let rejectResult: (aError: unknown) => void = () => undefined
    const result = new Promise<string>((aResolve, aReject) => {
      resolveResult = aResolve
      rejectResult = aReject
    })
    let resolveFinished: () => void = () => undefined
    let rejectFinished: (aError: unknown) => void = () => undefined
    const finished = new Promise<void>((aResolve, aReject) => {
      resolveFinished = aResolve
      rejectFinished = aReject
    })
    const sourcePath = aRequest.sourcePath ?? null
    const job: Job = {
      cachePath: aCachePath,
      label,
      startedAt: now(),
      seq: (jobSeq += 1),
      waiters: new Set([waiter]),
      meta: {
        contentKey,
        kind: aRequest.kind ?? "full",
        set: aRequest.set ?? "mix",
        sourcePath,
        fileId: sourcePath === null ? null : projectIdentityKey(sourcePath),
        revision: aRequest.revision ?? null,
        rangeSec: aRequest.rangeSec ?? null,
      },
      produce: aProduce,
      level: "normal",
      attempt: newAttempt(1),
      stats: null,
      aborted: false,
      stopped: false,
      abortError: null,
      settled: false,
      retryAfterExit: false,
      retrying: false,
      lastStall: null,
      result,
      resolveResult,
      rejectResult,
      finished,
      resolveFinished,
      rejectFinished,
    }
    job.level = levelOf(job)
    // Отказ без ждущих (все ушли) не должен стать необработанным.
    result.catch(() => undefined)
    finished.catch(() => undefined)
    // RS-D3: обещание в карте ДО первого await.
    jobs.set(aCachePath, job)
    ensureStallTimer()
    // zero-anchor-chunks ZAC-D7 (F-0133): КАЖДЫЙ рендер виден в следе с рождения — и живой, у которого уровень
    // не меняется никогда (раньше такой рендер не оставлял в следе пропуска ни строки, и по следу нельзя было
    // сказать, прошёл ли кусок графика через пропуск вообще).
    line(job, `начат (${job.level === "normal" ? "обычный" : levelWord(job.level)})`)
    enforceCap()
    void runAttempts(job)
    return await waitFor(job, waiter, signal)
  }

  /** SLW-D14/D15: «Остановить всё» — погасить все рендеры в `retrying`, отметить их ключи, отказать их ждущим. */
  const stopAll = (): number => {
    let stopped = 0
    for (const job of [...jobs.values()]) {
      if (!job.retrying || job.settled || job.aborted || job.stopped) continue
      job.stopped = true
      job.retrying = false
      if (jobs.get(job.cachePath) === job) jobs.delete(job.cachePath)
      const status: KeyStatus = {
        state: "stopped",
        diagnostics: diagnosticsOf(job),
        fileId: job.meta.fileId,
        revision: job.meta.revision,
      }
      statuses.set(job.meta.contentKey, status)
      say(
        `render ОСТАНОВЛЕН пользователем файл=${job.label} pid=${job.attempt.pid ?? "—"} attempt=${job.attempt.n} ` +
          `ключ=${keyWord(job.meta.contentKey)}`,
      )
      emit(statusEvent(status))
      const error = new RenderStoppedError(job.meta.contentKey, job.label)
      job.abortError = error
      void killAttempt(job.attempt)
      job.rejectResult(error)
      stopped += 1
    }
    return stopped
  }

  /** SLW-D15: «Запустить снова» — снять все отметки «остановлено», `cleared` по файлам. */
  const restartAll = (): number => {
    const byFile = new Map<string, { readonly filePath: string; readonly keys: string[] }>()
    for (const [key, status] of [...statuses]) {
      if (status.state !== "stopped") continue
      statuses.delete(key)
      const group = status.fileId ?? status.diagnostics.filePath
      let entry = byFile.get(group)
      if (entry === undefined) {
        entry = { filePath: status.diagnostics.filePath, keys: [] }
        byFile.set(group, entry)
      }
      entry.keys.push(key)
    }
    let cleared = 0
    for (const entry of byFile.values()) {
      cleared += entry.keys.length
      emit({ type: "render_status", state: "cleared", filePath: entry.filePath, keys: entry.keys, redraw: false })
    }
    say(`render «Запустить снова»: снято отметок=${cleared}`)
    return cleared
  }

  /** SLW-D18: «Перерисовать всё» файла — погасить его рендеры (зависшие и здоровые), снять отметки, удалить кэш. */
  const redrawFile = async (aSourcePath: string, aDeleteCache: () => Promise<void>): Promise<void> => {
    const fileId = projectIdentityKey(aSourcePath)
    const keys = new Set<string>()
    const ends: Promise<void>[] = []
    let killed = 0
    for (const job of [...jobs.values()]) {
      if (job.meta.fileId !== fileId || job.settled || job.aborted || job.stopped) continue
      job.stopped = true
      if (jobs.get(job.cachePath) === job) jobs.delete(job.cachePath)
      keys.add(job.meta.contentKey)
      if (job.retrying) {
        job.retrying = false
        if (statuses.get(job.meta.contentKey)?.state === "retrying") statuses.delete(job.meta.contentKey)
      }
      const error = new RenderAbortedError(job.label, "redraw")
      job.abortError = error
      ends.push(killAttempt(job.attempt))
      // Кэш удаляется, когда движок отпустил свои файлы (замыкание задания дошло до конца).
      ends.push(job.finished.catch(() => undefined))
      job.rejectResult(error)
      killed += 1
    }
    let marks = 0
    for (const [key, status] of [...statuses]) {
      if (status.fileId !== fileId) continue
      statuses.delete(key)
      keys.add(key)
      marks += 1
    }
    say(`render «Перерисовать всё» файл=${basename(aSourcePath)} погашено=${killed} отметок снято=${marks}`)
    await Promise.all(ends)
    try {
      await aDeleteCache()
    } finally {
      emit({ type: "render_status", state: "cleared", filePath: aSourcePath, keys: [...keys], redraw: true })
    }
  }

  const control: RenderDemandControl = {
    setFileState: (aOwner, aFileKey, aState) => {
      if (aState === "closed") fileStates.delete(stateKey(aOwner, aFileKey))
      else fileStates.set(stateKey(aOwner, aFileKey), aState)
      recomputeAll()
    },
    dropOwner: (aOwner) => {
      const prefix = `${aOwner}\u0000`
      for (const key of [...fileStates.keys()]) {
        if (key.startsWith(prefix)) fileStates.delete(key)
      }
      recomputeAll()
    },
  }

  return {
    renderOnce,
    control,
    stats: () => ({
      inFlight: jobs.size,
      abandoned: [...jobs.values()].filter((aJob) => aJob.level === "abandoned").length,
    }),
    waiterCount: () => [...jobs.values()].reduce((aSum, aJob) => aSum + aJob.waiters.size, 0),
    stopAll,
    restartAll,
    redrawFile,
    statusSnapshot: () => [...statuses.values()].map(statusEvent),
    checkStalls,
  }
}

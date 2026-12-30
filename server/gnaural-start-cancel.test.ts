// ЗАМОК (ESC1.1, план MindWaveCore/docs/engine-start-cancel) — продолжение F-0042:
// ОТМЕНЯЮЩАЯ КОМАНДА, УЖЕ ЛЕЖАЩАЯ В БУФЕРЕ STDIN, ОБЯЗАНА ОТМЕНИТЬ СТАРТ — В САМОМ ДВИЖКЕ.
//
// ЧТО СТЕРЕЖЁТСЯ. Командный цикл Gnaural.exe однопоточный: прочитать одну строку → выполнить одну
// команду → по кругу. `startAudioOutput` открывает поток PortAudio, и ПОКА ОН ОТКРЫВАЕТСЯ, stdin не
// читается вообще — `stop`, посланный следом за `start`, просто ждёт своей очереди, а звук за это
// время успевает начаться. План stop-in-start-window закрыл пять путей проглатывания стопа на
// стороне TypeScript и честно оставил остаток: 322–327 мс реального звука. Из TS его не убрать —
// команда `start` уже у движка. Здесь он убирается в источнике.
//
// ПОЧЕМУ НАСТОЯЩИЙ ДВИЖОК, А НЕ ПОДМЕНА `Bun.spawn` (ESC-D4). Поведение живёт в FPC. Фальшивый
// процесс доказал бы ровно то, что мы сами в него заложили. Прецедент — T-64
// (`gnaural-stdin-batch.test.ts`), тоже замок на дефект движка.
//
// ПОЧЕМУ ОДНОЙ ЗАПИСЬЮ (ESC-D1). Отмена решается по УЖЕ БУФЕРИЗОВАННЫМ строкам: движок смотрит
// содержимое текстового буфера `TextRec(Input)` и не двигает `BufPos`. `ReadLn` в FPC читает не
// построчно, а блоками до `TextRecBufSize` (256 байт), поэтому пачка `load`+`start`+`stop`
// (~125 байт) попадает в буфер ОДНИМ чтением — ровно так, как её шлёт живой TS, вплотную. Команда,
// ещё лежащая в трубе ОС и не попавшая в буфер, честно считается «не пришла», и на такой случай
// тест не претендует.
//
// НАСКОЛЬКО ЭТО БЫЛО ШИРОКО ДО ESR1.1a (замер ESC3.1; ИСТОРИЯ, а не описание сегодняшнего
// движка). Окно отмены оказалось тогда много шире одной записи: движок смотрел в stdin РОВНО РАЗ В
// 100 мс. В `tryReadStdinLineWithTimeout` `WaitForSingleObject` на handle анонимной трубы
// возвращался сразу (файловый handle не сигнализирует о данных), `PeekNamedPipe` давал 0 байт, и
// ветка «bytesAvail = 0» делала `Sleep(aTimeoutMs)` = 100 мс. Проверено предсказанием: при шаге
// посылки 137 / 250 / 170 мс задержка ответа предсказуемо равнялась 63 / 50 / 30 мс (измерено
// 62.7 / 47.7 / 31.6). Поэтому стоп, написанный в пределах ~100 мс после старта, приезжал движку
// ТЕМ ЖЕ чтением — и отменялся. Замерено: задержка 0..50 мс — отмена 100 % случаев (3/3 на каждой
// ступени), 100 мс — граница, 200 мс — отмены нет и остаток звука прежний. Полоса была ШИРОКОЙ, но
// СЛУЧАЙНОЙ по фазе чужого сна, и стоила задержки ответа до 100 мс на ЛЮБУЮ команду; владелец
// принял этот размен сознательно (F-0047, 2026-08-29), а замок QA-I49 держал обе его половины:
// букву решения (T-104, `gnaural-stdin-poll-step.test.ts`) и поведение (шестой случай этого файла,
// «отменяется не реже 4 раз из 20 при промежутке 40 мс»). С ESR1.1a `Sleep(100)` в пути ввода нет
// вовсе: T-104 удалён (его предмет исчез из источника), а шестой случай заменён двумя случаями
// «ПОЛОСА» ниже — с промежутком, ИЗМЕРЕННЫМ в том же прогоне, а не обещанным. Задержку ответа
// теперь стережёт отдельный замок T-106 (`gnaural-stdin-latency.test.ts`, p90 ≤ 25 мс).
//
// ЧТО ИЗМЕНИЛОСЬ В ДВИЖКЕ (ESR1.1a–ESR1.2, план MindWaveCore/docs/engine-stdin-reader; решения
// ESR-D1..ESR-D4). Абзацы выше описывают движок ВРЕМЁН ESC1.1 — тот, чей дефект здесь заперт;
// случаи 1–5 стерегут ПОВЕДЕНИЕ и переезд механизма пережили без единой правки. Сегодня:
//   * stdin читает ОТДЕЛЬНЫЙ ПОТОК (`TStdinReader`, ESR-D1): он блокируется на `ReadLn` и кладёт
//     строки в очередь под секцией; главный цикл ЖДЁТ событие, а не опрашивает трубу;
//   * заглядывание вперёд больше НЕ ходит по текстовому буферу `TextRec(Input)` (ESR-D3): судят
//     хвост уже вычерпанного пакета и снимок очереди. Буфер в 256 байт перестал быть судьёй —
//     кроме одного случая, где он судил ОБРАТНОЕ: «ЗА 256 БАЙТ» ниже;
//   * `start` заглядывает ДВАЖДЫ (ESR-D4): до открытия устройства и сразу после возврата из
//     `TAudioOutput.Create`, ДО `Pa_StartStream`. Между этими взглядами поток-читатель продолжает
//     наполнять очередь — и это окно ОТКРЫТИЯ УСТРОЙСТВА и есть новая полоса отмены:
//     детерминированная (не зависит от фазы чужого сна) и стоящая НОЛЬ миллисекунд задержки.
//
// ПОЛОСА ТЕПЕРЬ ИЗМЕРЯЕТСЯ, А НЕ ОБЕЩАЕТСЯ (ESR-D7(1), по итогам ESR1.1b/ESR1.2). Ширина окна
// открытия НЕ постоянна: замерено ≈ 40–60 мс в одном сеансе и ≈ 210–270 мс в другом (ноутбук на
// батарее — слово владельца), а самое первое открытие в жизни процесса — 600–700 мс; закрытие
// стабильно ~200–230 мс. Поэтому число «40 мс» из прежнего шестого случая годилось только на том
// стенде, где его написали: при окне 40 мс промежуток 40 стоит РОВНО НА ГРАНИЦЕ — случай в
// одиночку краснел 20/20, а в полном прогоне зеленел. Два случая «ПОЛОСА» ниже сначала МЕРЯЮТ окно
// контрольными парами в СВОЁМ ЖЕ процессе и только потом выбирают промежутки относительно
// измеренного: внутренняя сторона — треть окна, наружная — окно + 150 мс.
//
// ПОЧЕМУ НЕТ ACK НА ПРОПУЩЕННЫЙ СТАРТ (ESC-D2). `ok:true` заявил бы, что играем. `ok:false` уводит
// TS в ветку `!aAck.ok`, которая для `start` выставляет idle И ПОКАЗЫВАЕТ ПОЛЬЗОВАТЕЛЮ ОШИБКУ, а
// это штатная отмена, а не ошибка. Поэтому идёт отдельное событие `start_cancelled`: проверено
// чтением `forwardStream` в `gnaural-session.ts` — оно не подходит ни под один разбор
// (`stdio_ack` / `server_ready` / `loaded` / `playback_completed` / `playback_progress` /
// `level:"error"`) и молча игнорируется, ветки «иначе ошибка» там нет.
//
// ПОЧЕМУ ЗАМОК НЕ МОЖЕТ ПОЗЕЛЕНЕТЬ ПО ПОСТОРОННЕЙ ПРИЧИНЕ. «Звук не начался» бывает истинным и по
// вине оснастки: нет файла, нет звукового устройства, движок вообще не поднялся, расписание
// доиграло само. Поэтому:
//   * ПЕРВЫМ идёт КОНТРОЛЬ: тот же exe, та же фикстура, тот же `load`+`start` БЕЗ стопа доводит
//     движок до `stdio_ack start ok:true` и до `playback_progress` — то есть звук в этой среде
//     реально начинается;
//   * внутри самого замка положительными условиями требуется, чтобы движок ДОШЁЛ до места: ack на
//     `load` (жив, фикстура принята) и ack на `stop` (пачка исполнена ЦЕЛИКОМ). Очередь строго
//     FIFO, `stop` стоял ПОСЛЕ `start` — значит к моменту его ack `start` уже был разобран, и
//     «ack на start не пришёл» больше не может означать «ещё не дошло»;
//   * ПОСЛЕ проверки замок повторяет старт в ТОМ ЖЕ процессе, уже с пустым буфером, и требует
//     звука — то есть отмена одноразовая, а среда исправна (это внутренний контроль, не зависящий
//     от порядка запуска тестов);
//   * длительность фикстуры проверяется по событию `loaded` (≥ 30 с при `loops` = 1) — расписание
//     не может доиграть само за время теста;
//   * ожидание — всегда по УСЛОВИЮ, фиксированных пауз в роли барьера нет (правило 5 QA-контура:
//     фиксированная пауза уже родила ложную находку F-0001). Единственный `sleep` — шаг опроса.
//
// КРАСНЫЙ ДО ПОЧИНКИ — настоящий прогон на Gnaural.exe от 2026-08-22, 2 fail / 2 pass:
//   +7ms   {"event":"server_ready"}
//   +186ms {"event":"loaded", … 27298 байт}
//   +186ms {"event":"stdio_ack","cmd":"load","ok":true}
//   +258ms {"event":"stdio_ack","cmd":"start","ok":true}      <- устройство открылось
//   +258ms {"event":"playback_progress","pos":0.000,"loop":1} <- звук пошёл
//   +476ms {"event":"stdio_ack","cmd":"stop","ok":true}       <- 218 мс спустя закрылось
// Красными были ровно два теста — сам замок и его двойник на `quit`; КОНТРОЛЬ и «Already running»
// были зелены и до починки, как и положено.
//
// ПЯТЫЙ ТЕСТ — КОНТРАКТ QA-I51 (F-0048, вердикт владельца 2026-08-30): ОБРАТНЫЙ порядок в пачке
// (`load`+`stop`+`start`) отменой НЕ является. Труба — лента времени, итог определяет ПОСЛЕДНЯЯ
// команда: стоп исполняется вхолостую (играть ещё нечего) и отвечает ok:true, старт обязан
// заиграть. Почему «отложенный стоп» отвергнут — в qa-knowledge, QA-I51, и в шапке
// GnauralControlProtocol.pas.
//
// КАКОЙ СЛУЧАЙ ЧТО СТЕРЕЖЁТ (после ESR2.1):
//   1  КОНТРОЛЬ — та же оснастка доводит движок до звука (без него молчание ничего не значит);
//   2  ЗАМОК ESC1.1 — пачка `load`+`start`+`stop` одной записью не даёт звука вовсе (F-0042);
//   3  ESC-D3 — то же с `quit`;
//   4  КОНТРАКТ QA-I51 — `load`+`stop`+`start` ОБЯЗАНА заиграть (F-0048);
//   5  ESC2.2 — `start` при открытом устройстве по-прежнему отвечает «Already running»;
//   6  ЗА 256 БАЙТ (ESR-D7(4)) — тот же `stop`, но за границей текстового буфера FPC: прежнее
//      заглядывание по `TextRec` не видело его физически, очередь ESR-D3 видит;
//   7  ГЛАВНЫЙ ВЫИГРЫШ (ESR-D7(2)) — `stop`, которого В ТРУБЕ ЕЩЁ НЕ БЫЛО, когда движок принялся
//      за `start`: он написан ВНУТРЬ окна открытия устройства и всё равно отменяет запуск. Это то
//      единственное, чего не мог старый однопоточный цикл ни при каком стечении обстоятельств;
//   8  ПОЛОСА, ВНУТРЕННЯЯ СТОРОНА (ESR-D7(1)) — промежуток внутри ИЗМЕРЕННОГО окна: отменены ВСЕ;
//   9  ПОЛОСА, НАРУЖНАЯ СТОРОНА (ESR-D7(1)) — промежуток за окном: сыграли ВСЕ (обратная сторона:
//      полоса не расползлась, отложенного стопа не завелось; зелена по обе стороны починки).
// Случаи 6–9 требуют звукового устройства, как и 1–5. Соседи по этому же движку: T-64 (пачка
// целиком, QA-I45, БЕЗ устройства — поэтому случай 6 живёт здесь, а не там), T-105 (канарейка
// транспорта Bun.spawn), T-106 (задержка ответа, p90 ≤ 25 мс).
//
// ЗВУК — ТОЛЬКО ПО ФЛАГУ (NP-D34, AGENTS.md п. 6b). Этот файл — единственный в `bun test ui
// server`, который открывает устройство по умолчанию и ИГРАЕТ (сверено 2026-09-27 по всем
// запускам Gnaural.exe в наборах; критерий — в шапке `./gnaural-audio-locks`). По счёту случаев
// выше это 33 запуска звука за прогон: случаи 1, 2, 4, 5, 7 — по одному; 8 — четыре пары замера
// окна (прогревочная и три контрольные); 9 — те же четыре и двадцать пар наружной стороны.
// Поэтому весь describe идёт только при GNAURAL_AUDIO_TESTS=1; без флага все его тесты — `skip`.
// Флаг ставят шаги, трогающие движок и воспроизведение, PAUSE-шаги и ночной прогон.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { resolve } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { audioLocksEnabled, audioLockTitle } from "./gnaural-audio-locks"
import { gnauralExeLocksEnabled, requireTrackedFixture } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const FIXTURE = requireTrackedFixture(resolve(import.meta.dir, "../examples/circle/circle.gnaural"))
const canRun = gnauralExeLocksEnabled("gnaural-start-cancel.test.ts")
/** NP-D34: без GNAURAL_AUDIO_TESTS=1 файл не открывает устройство ни разу (см. шапку). */
const audible = audioLocksEnabled("gnaural-start-cancel.test.ts")

/** Предохранитель ожидания: ждём УСЛОВИЯ, это лишь верхняя граница, а не барьер. */
const WAIT_MS = 20_000
/** Шаг опроса условия. */
const POLL_MS = 20
/** Фикстура обязана быть заведомо длиннее теста, иначе тишину объяснял бы конец расписания. */
const MIN_FIXTURE_SEC = 30

interface EngineLine {
  readonly atMs: number
  /**
   * ESR2.1: монотонная метка прихода строки, снятая в обработчике `data`. `atMs` (Date.now) годится
   * для ленты диагностики, но не для промежутков в десятки миллисекунд: шаг системных часов и их
   * подводка тут одного порядка с измеряемой величиной. Замер по УСЛОВИЮ через `waitFor` тоже не
   * годится — он квантовал бы результат шагом опроса POLL_MS (20 мс) при окне в 40.
   */
  readonly atPerf: number
  readonly stream: "out" | "err"
  readonly raw: string
  readonly json: Record<string, unknown> | null
}

interface Engine {
  /** Одна запись в stdin как есть — ею и создаётся «пачка в буфере». */
  readonly write: (aText: string) => void
  readonly send: (aCommand: Record<string, unknown>) => void
  readonly acks: (aCmd: string) => readonly Record<string, unknown>[]
  readonly events: (aEvent: string) => readonly Record<string, unknown>[]
  readonly waitFor: (aPredicate: () => boolean, aMs?: number) => Promise<boolean>
  /** ESR2.1: метка прихода ПОСЛЕДНЕЙ подходящей строки (для замера окна открытия устройства). */
  readonly lastAtPerf: (aPredicate: (aJson: Record<string, unknown>) => boolean) => number | null
  /** ESR2.1: сколько строк уже в ленте — метка «ждать начиная отсюда», снимается ДО записи. */
  readonly mark: () => number
  /**
   * ESR2.1: ждать первую строку по предикату начиная с места aFrom, просыпаясь по ПРИХОДУ строки, а
   * не по опросу. Нужно там, где на ответ надо ответить В ПРЕДЕЛАХ окна открытия устройства: шаг
   * опроса POLL_MS = 20 мс съел бы половину тёплого окна (≈ 40 мс). Возвращает null по сроку.
   */
  readonly onLine: (
    aFrom: number,
    aPredicate: (aLine: EngineLine) => boolean,
    aMs?: number,
  ) => Promise<EngineLine | null>
  /** ESR2.1: место ПЕРВОЙ подходящей строки в ленте, −1 если её нет (для проверок порядка). */
  readonly indexOf: (aPredicate: (aJson: Record<string, unknown>) => boolean) => number
  readonly transcript: () => string
  readonly exited: () => number | null
  readonly kill: () => void
}

let running: ChildProcessWithoutNullStreams | null = null
afterEach(() => {
  running?.kill()
  running = null
})

const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

const parseLine = (aRaw: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(aRaw)
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const startEngine = (): Engine => {
  const child = spawn(gnauralExePath, ["--server"], { cwd: gnauralCwd, stdio: ["pipe", "pipe", "pipe"] })
  running = child
  const started = Date.now()
  const lines: EngineLine[] = []
  const listeners = new Set<() => void>()
  let exitCode: number | null = null
  child.on("exit", (aCode) => { exitCode = aCode ?? -1 })

  const attach = (aStream: NodeJS.ReadableStream, aName: "out" | "err"): void => {
    let buffered = ""
    aStream.on("data", (aChunk: Buffer) => {
      const atPerf = performance.now()
      buffered += aChunk.toString("utf8")
      const parts = buffered.split("\n")
      buffered = parts.pop() ?? ""
      for (const part of parts) {
        const raw = part.trim()
        if (raw === "") continue
        lines.push({ atMs: Date.now() - started, atPerf, stream: aName, raw, json: parseLine(raw) })
      }
      // ESR2.1: разбудить тех, кто ждёт строку, а не опрашивает ленту (см. onLine).
      for (const listener of [...listeners]) listener()
    })
  }
  attach(child.stdout, "out")
  attach(child.stderr, "err")

  const objects = (aPredicate: (aJson: Record<string, unknown>) => boolean): readonly Record<string, unknown>[] =>
    lines.flatMap((aLine) => (aLine.json !== null && aPredicate(aLine.json) ? [aLine.json] : []))

  return {
    write: (aText) => { child.stdin.write(aText) },
    send: (aCommand) => { child.stdin.write(JSON.stringify(aCommand) + "\n") },
    acks: (aCmd) => objects((aJson) => aJson.event === "stdio_ack" && aJson.cmd === aCmd),
    events: (aEvent) => objects((aJson) => aJson.event === aEvent),
    waitFor: async (aPredicate, aMs = WAIT_MS) => {
      const deadline = Date.now() + aMs
      for (;;) {
        if (aPredicate()) return true
        if (Date.now() >= deadline) return false
        await sleep(POLL_MS)
      }
    },
    mark: () => lines.length,
    onLine: (aFrom, aPredicate, aMs = WAIT_MS) =>
      new Promise<EngineLine | null>((aResolve) => {
        // Объявления идут раньше первой проверки намеренно: check ссылается и на timer, и на
        // finish, и порядок здесь — не гигиена, а условие того, что TDZ невозможен.
        let timer: ReturnType<typeof setTimeout> | null = null
        let settled = false
        const finish = (aLine: EngineLine | null): void => {
          if (settled) return
          settled = true
          if (timer !== null) clearTimeout(timer)
          listeners.delete(check)
          aResolve(aLine)
        }
        function check(): void {
          for (let i = aFrom; i < lines.length; i += 1) {
            const line = lines[i]
            if (line !== undefined && aPredicate(line)) {
              finish(line)
              return
            }
          }
        }
        timer = setTimeout(() => { finish(null) }, aMs)
        listeners.add(check)
        check()
      }),
    lastAtPerf: (aPredicate) => {
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]
        if (line !== undefined && line.json !== null && aPredicate(line.json)) return line.atPerf
      }
      return null
    },
    indexOf: (aPredicate) =>
      lines.findIndex((aLine) => aLine.json !== null && aPredicate(aLine.json)),
    // Событие `loaded` несёт всё расписание целиком (десятки КБ) — в диагностике оно топит суть,
    // поэтому строки режутся. Смысл сообщения — порядок и время событий, а не их содержимое.
    transcript: () =>
      lines
        .map((aLine) => {
          const shown = aLine.raw.length > 140 ? `${aLine.raw.slice(0, 140)}… (${aLine.raw.length} байт)` : aLine.raw
          return `  +${aLine.atMs}ms ${aLine.stream}: ${shown}`
        })
        .join("\n"),
    exited: () => exitCode,
    kill: () => child.kill(),
  }
}

/** Движок поднялся и объявил готовность — иначе всё дальнейшее меряло бы неподнявшийся процесс. */
const awaitReady = async (aEngine: Engine): Promise<void> => {
  const ready = await aEngine.waitFor(() => aEngine.events("server_ready").length > 0)
  if (!ready) throw new Error(`движок не объявил server_ready за ${WAIT_MS} мс:\n${aEngine.transcript()}`)
}

/** Фикстура принята и она достаточно длинная, чтобы не доиграть сама. */
const assertFixtureIsLongEnough = (aEngine: Engine): void => {
  const loaded = aEngine.events("loaded")[0]
  if (loaded === undefined) throw new Error(`нет события loaded:\n${aEngine.transcript()}`)
  const duration = typeof loaded.duration === "number" ? loaded.duration : 0
  const loops = typeof loaded.loops === "number" ? loaded.loops : 0
  if (duration * Math.max(loops, 1) < MIN_FIXTURE_SEC) {
    throw new Error(
      `фикстура короче ${MIN_FIXTURE_SEC} с (duration=${duration}, loops=${loops}) — ` +
        "«звука нет» объяснялось бы концом расписания, а не отменой",
    )
  }
}

// ═══ ОСНАСТКА ESR2.1 (решение ESR-D7) ═══

/** Размер текстового буфера FPC (TextRecBufSize) — та самая граница «видно / не видно» до ESR-D3. */
const TEXT_REC_BUF_SIZE = 256
/** Строк наполнителя в случае «ЗА 256 БАЙТ»: 24 × 15 байт = 360 — заведомо больше буфера. */
const NOPE_LINES = 24

/** Пар в случае «ГЛАВНЫЙ ВЫИГРЫШ»: исход детерминирован, пять — запас на редкий сбой стенда. */
const MAIN_WIN_TRIALS = 5

/** Пар в каждой стороне полосы — столько же, сколько было в прежнем шестом случае. */
const BAND_TRIALS = 20
/** Сколько пар позволено НЕ СОСТОЯТЬСЯ, прежде чем прогон объявляется недоказуемым (ESR-D7(1)). */
const BAND_MAX_SKIPPED = 3
/** Контрольных пар для замера окна — после прогревочной, которая выбрасывается. */
const WINDOW_SAMPLES = 3
/**
 * Ниже этого измеренное окно означает, что мерили не окно: самое узкое наблюдение — ≈ 40 мс
 * (ESR1.1b, питание от сети), и половина от 20 мс была бы уже неотличима от шума планировщика.
 * Это число — под шаг таймера Windows (15,6 мс). В Linux и macOS шаг — 1 мс, а нулевая карта ALSA открывается за
 * 18–22 мс (ВМ, LMX7.2): между заказанной третью и пределом в три четверти там 5/12 окна, и 5 мс дают два шага.
 */
const MIN_WINDOW_MS = process.platform === "win32" ? 20 : 5
/** Наружная сторона: насколько промежуток заведомо шире самого широкого измеренного окна. */
const OUTER_MARGIN_MS = 150
/** Пол наружного промежутка: он обязан быть шире и старой полосы базового exe (сон опроса 100 мс). */
const OUTER_MIN_GAP_MS = 400
/** Наружная сторона: насколько промежуток вправе выйти КОРОЧЕ заказанного и всё ещё считаться. */
const OUTER_SLACK_MS = 20
/** Пауза после пары: устройству — закрыться (замерено 200–230 мс), движку — успокоиться. */
const PAIR_SETTLE_MS = 300
/** Пауза ПЕРЕД парой, случайной длины: развод с фазой сна опроса у базового exe. */
const PAIR_PAUSE_BASE_MS = 400
const PAIR_PAUSE_SPREAD_MS = 100

interface OpenWindow {
  readonly minMs: number
  readonly maxMs: number
  readonly samples: readonly number[]
}

interface BandPair {
  readonly index: number
  /** ФАКТИЧЕСКИЙ промежуток между двумя записями, мс — измеренный, а не заказанный. */
  readonly gapMs: number
  readonly cancelled: boolean
  readonly played: boolean
}

const describeWindow = (aWindow: OpenWindow): string =>
  `${aWindow.samples.map((aValue) => aValue.toFixed(0)).join(" / ")} мс`

/** Что движок объявил про явную паузу отмены (ESR1.2): у базового exe этого поля нет вовсе. */
const graceOf = (aEngine: Engine): string => {
  const ready = aEngine.events("server_ready")[0]
  const value = ready?.startCancelGraceMs
  return typeof value === "number" ? `startCancelGraceMs=${value}` : "поля startCancelGraceMs нет (базовый exe)"
}

/**
 * Одна контрольная пара `start` → ack → `stop` → ack. Возвращает ИЗМЕРЕННОЕ ОКНО: время от записи
 * `start` до `stdio_ack start ok:true`.
 *
 * ЭТО ВЕРХНЯЯ ОЦЕНКА СРОКА ОТМЕНЫ, и знать это обязательно. Отмена решается на шаге (3) ESR-D4 —
 * сразу после возврата из `TAudioOutput.Create` и ДО `Pa_StartStream`; ack печатается позже, уже
 * после запуска потока. Насколько позже — изнутри теста не видно, поэтому внутренняя сторона берёт
 * ПОЛОВИНУ измеренного, а не «чуть меньше».
 *
 * Стоп пишется только ПОСЛЕ ack на старт, то есть заведомо за окном: контрольная пара обязана
 * сыграть, иначе она мерила бы отмену вместо открытия. Заодно это положительное условие всего
 * случая — в ЭТОМ процессе устройство открывается и играет.
 */
const measureOpenWindow = async (aEngine: Engine, aWhat: string): Promise<number> => {
  const startAcks0 = aEngine.acks("start").length
  const stopAcks0 = aEngine.acks("stop").length

  const wroteAt = performance.now()
  aEngine.write(JSON.stringify({ cmd: "start" }) + "\n")
  if (!(await aEngine.waitFor(() => aEngine.acks("start").length > startAcks0))) {
    throw new Error(
      `${aWhat}: ack на start не пришёл — окно мерить нечем (нет звукового устройства?):\n${aEngine.transcript()}`,
    )
  }
  const ack = aEngine.acks("start")[startAcks0]
  if (ack?.ok !== true) {
    throw new Error(`${aWhat}: ack на start = ${JSON.stringify(ack)}, ожидалось ok:true:\n${aEngine.transcript()}`)
  }
  const ackAtPerf = aEngine.lastAtPerf((aJson) => aJson.event === "stdio_ack" && aJson.cmd === "start")
  if (ackAtPerf === null) {
    throw new Error(`${aWhat}: ack на start есть, а метки времени нет — оснастка сломана`)
  }

  aEngine.write(JSON.stringify({ cmd: "stop" }) + "\n")
  if (!(await aEngine.waitFor(() => aEngine.acks("stop").length > stopAcks0))) {
    throw new Error(`${aWhat}: нет ack на stop — устройство не закрылось:\n${aEngine.transcript()}`)
  }
  await sleep(PAIR_SETTLE_MS)

  return ackAtPerf - wroteAt
}

/**
 * Замер окна открытия устройства в ТЕКУЩЕМ процессе движка (ESR-D7(1)).
 *
 * ПЕРВАЯ ПАРА ВЫБРАСЫВАЕТСЯ: самое первое открытие в жизни процесса грузит PortAudio и стоит
 * 600–700 мс, тогда как и живое приложение после первого Пуска, и все пары ниже работают с ТЁПЛЫМ
 * устройством. Мерить полосу холодным открытием значило бы мерить не ту величину.
 */
const calibrateOpenWindow = async (aEngine: Engine): Promise<OpenWindow> => {
  await measureOpenWindow(aEngine, "прогревочная пара")

  const samples: number[] = []
  for (let i = 0; i < WINDOW_SAMPLES; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- пары идут строго по одной: это и есть замер
    samples.push(await measureOpenWindow(aEngine, `контрольная пара ${i + 1}`))
  }

  const minMs = Math.min(...samples)
  const maxMs = Math.max(...samples)
  if (minMs < MIN_WINDOW_MS) {
    throw new Error(
      `окно открытия устройства измерено как ${samples.map((aValue) => aValue.toFixed(1)).join(" / ")} мс — ` +
        `меньше ${MIN_WINDOW_MS} мс; это не окно, а шум: случай недоказуем на этом стенде`,
    )
  }

  return { minMs, maxMs, samples }
}

/**
 * Одна пара «`start`, промежуток, `stop`» ДВУМЯ записями, с замером ФАКТИЧЕСКОГО промежутка.
 *
 * Барьер — ack на `stop`: очередь FIFO, `stop` записан ПОСЛЕ `start`, значит к его подтверждению
 * старт уже разобран, и «ack на start не пришёл» больше не значит «ещё не дошло».
 *
 * Исход обязан быть РОВНО ОДИН и обязан читаться по двум признакам сразу: сыгравшая пара — это
 * `ack start ok:true` И хотя бы одно `playback_progress`; отменённая — `start_cancelled` и ни
 * одного нового `playback_progress`. Любое расхождение — исключение, а не тихий счёт.
 */
const runBandPair = async (aEngine: Engine, aOrderedGapMs: number, aIndex: number): Promise<BandPair> => {
  const startAcks0 = aEngine.acks("start").length
  const cancelled0 = aEngine.events("start_cancelled").length
  const stopAcks0 = aEngine.acks("stop").length
  const progress0 = aEngine.events("playback_progress").length

  // Случайный сдвиг перед парой: у допочиненного движка фазы нет вовсе, а у базового есть сон
  // опроса на 100 мс, и постоянный ритм теста мог бы залипнуть по его фазе. Не барьер: барьер ниже.
  await sleep(PAIR_PAUSE_BASE_MS + Math.random() * PAIR_PAUSE_SPREAD_MS)

  const wroteStartAt = performance.now()
  aEngine.write(JSON.stringify({ cmd: "start" }) + "\n")
  await sleep(aOrderedGapMs)
  const wroteStopAt = performance.now()
  aEngine.write(JSON.stringify({ cmd: "stop" }) + "\n")

  if (!(await aEngine.waitFor(() => aEngine.acks("stop").length > stopAcks0))) {
    throw new Error(`пара ${aIndex}: нет ack на stop — пара не исполнена целиком:\n${aEngine.transcript()}`)
  }

  const cancelled = aEngine.events("start_cancelled").length > cancelled0
  const played = aEngine.acks("start").length > startAcks0
  const progressed = aEngine.events("playback_progress").length > progress0

  if (cancelled === played) {
    throw new Error(
      `пара ${aIndex}: исход неоднозначен (отменена=${cancelled}, сыграла=${played}) — среда ` +
        `неисправна, счёт ничего не значит:\n${aEngine.transcript()}`,
    )
  }
  if (played) {
    const ack = aEngine.acks("start")[startAcks0]
    if (ack?.ok !== true) {
      throw new Error(
        `пара ${aIndex}: ack на start = ${JSON.stringify(ack)} — это не «сыграла»:\n${aEngine.transcript()}`,
      )
    }
    if (!progressed) {
      throw new Error(
        `пара ${aIndex}: ack start ok:true пришёл, а playback_progress нет — устройство открылось, ` +
          `но звука нет, исход не читается:\n${aEngine.transcript()}`,
      )
    }
  } else if (progressed) {
    throw new Error(
      `пара ${aIndex}: старт отменён, но playback_progress всё же пришёл — Pa_StartStream звался ` +
        `после отмены:\n${aEngine.transcript()}`,
    )
  }

  // Устройству — закрыться, движку — успокоиться, прежде чем мерить следующую пару.
  await sleep(PAIR_SETTLE_MS)

  return { index: aIndex, gapMs: wroteStopAt - wroteStartAt, cancelled, played }
}

describe.if(canRun && audible)(audioLockTitle("ESC1.1: отменяющая команда в буфере stdin отменяет старт в самом движке"), () => {
  test("КОНТРОЛЬ: тот же load+start БЕЗ стопа доводит НАСТОЯЩИЙ движок до звука", async () => {
    const engine = startEngine()
    await awaitReady(engine)

    engine.send({ cmd: "load", file: FIXTURE })
    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load:\n${engine.transcript()}`)
    }
    expect(engine.acks("load")[0]?.ok).toBe(true)
    assertFixtureIsLongEnough(engine)

    // ДО действия ожидаемое состояние ЛОЖНО — иначе зелень ничего не значила бы.
    expect(engine.acks("start").length).toBe(0)
    expect(engine.events("playback_progress").length).toBe(0)

    engine.send({ cmd: "start" })
    const playing = await engine.waitFor(
      () => engine.acks("start").length > 0 && engine.events("playback_progress").length > 0,
    )
    if (!playing) {
      throw new Error(
        "оснастка неисправна: движок НЕ доходит до звука даже без стопа — " +
          `нет устройства, нет фикстуры или движок не тот. Замок недоказуем.\n${engine.transcript()}`,
      )
    }
    expect(engine.acks("start")[0]?.ok).toBe(true)
    expect(engine.events("playback_progress").length).toBeGreaterThanOrEqual(1)
  }, 60_000)

  test("ЗАМОК: в пачке load+start+stop устройство не открывается, звука нет вовсе", async () => {
    const engine = startEngine()
    await awaitReady(engine)

    // ОДНОЙ записью — так пачка и попадает в текстовый буфер FPC одним чтением (ESC-D1).
    engine.write(
      JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n" +
        JSON.stringify({ cmd: "start" }) + "\n" +
        JSON.stringify({ cmd: "stop" }) + "\n",
    )

    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load — движок не дошёл до пачки:\n${engine.transcript()}`)
    }
    expect(engine.acks("load")[0]?.ok).toBe(true)
    assertFixtureIsLongEnough(engine)

    // БАРЬЕР ПО УСЛОВИЮ: ack на `stop` означает, что пачка исполнена ЦЕЛИКОМ. Очередь FIFO, `stop`
    // стоял ПОСЛЕ `start` — значит `start` к этому моменту уже разобран, и его отсутствие ниже
    // нельзя списать на «ещё не дошло».
    if (!(await engine.waitFor(() => engine.acks("stop").length > 0))) {
      throw new Error(`нет ack на stop — пачка не исполнена целиком:\n${engine.transcript()}`)
    }

    const startAcks = engine.acks("start")
    const progress = engine.events("playback_progress")
    if (startAcks.length > 0 || progress.length > 0) {
      throw new Error(
        `движок ВСЁ РАВНО запустил звук, хотя stop уже лежал в буфере: ` +
          `ack на start = ${JSON.stringify(startAcks)}, playback_progress = ${progress.length} шт.\n` +
          `${engine.transcript()}`,
      )
    }

    // ESC-D2: вместо ack — отдельное диагностическое событие, которое TS игнорирует.
    const cancelled = engine.events("start_cancelled")
    if (cancelled.length !== 1 || cancelled[0]?.reason !== "stop") {
      throw new Error(
        `ожидалось ровно одно {"event":"start_cancelled","reason":"stop"}, получено ` +
          `${JSON.stringify(cancelled)}\n${engine.transcript()}`,
      )
    }

    // ESC-D5: порядок не переставлен — стоп, лежавший СЛЕДОМ за пропущенным стартом, исполнен
    // своим чередом и ответил как обычно.
    expect(engine.acks("stop").length).toBe(1)
    expect(engine.acks("stop")[0]?.ok).toBe(true)

    // ВНУТРЕННИЙ КОНТРОЛЬ, в ТОМ ЖЕ процессе: буфер пуст — старт обязан заиграть. Доказывает, что
    // тишина выше вызвана отменой, а не мёртвой средой, и что отмена одноразовая.
    engine.send({ cmd: "start" })
    const playsAfterwards = await engine.waitFor(
      () => engine.acks("start").length > 0 && engine.events("playback_progress").length > 0,
    )
    if (!playsAfterwards) {
      throw new Error(
        "внутренний контроль провален: после отменённого старта обычный старт тоже не играет — " +
          `отмена не одноразовая либо среда неисправна.\n${engine.transcript()}`,
      )
    }
    expect(engine.acks("start")[0]?.ok).toBe(true)
  }, 60_000)

  test("ESC-D3: quit в буфере отменяет старт так же, как stop", async () => {
    const engine = startEngine()
    await awaitReady(engine)

    engine.write(
      JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n" +
        JSON.stringify({ cmd: "start" }) + "\n" +
        JSON.stringify({ cmd: "quit" }) + "\n",
    )

    if (!(await engine.waitFor(() => engine.acks("quit").length > 0))) {
      throw new Error(`нет ack на quit — пачка не исполнена целиком:\n${engine.transcript()}`)
    }
    expect(engine.acks("load")[0]?.ok).toBe(true)
    assertFixtureIsLongEnough(engine)

    const startAcks = engine.acks("start")
    const progress = engine.events("playback_progress")
    if (startAcks.length > 0 || progress.length > 0) {
      throw new Error(
        `движок открыл устройство ради немедленного выхода: ack на start = ${JSON.stringify(startAcks)}, ` +
          `playback_progress = ${progress.length} шт.\n${engine.transcript()}`,
      )
    }
    const cancelled = engine.events("start_cancelled")
    if (cancelled.length !== 1 || cancelled[0]?.reason !== "quit") {
      throw new Error(
        `ожидалось ровно одно {"event":"start_cancelled","reason":"quit"}, получено ` +
          `${JSON.stringify(cancelled)}\n${engine.transcript()}`,
      )
    }

    // Порядок не сломан: quit исполнен своим чередом и процесс вышел.
    expect(engine.acks("quit")[0]?.ok).toBe(true)
    expect(await engine.waitFor(() => engine.exited() !== null)).toBe(true)
  }, 60_000)

  test("КОНТРАКТ QA-I51 (F-0048): в пачке load+stop+start стоп холостой, старт обязан заиграть", async () => {
    const engine = startEngine()
    await awaitReady(engine)

    // ОДНОЙ записью, как и замок выше (ESC-D1), но стоп стоит РАНЬШЕ старта. По контракту трубы
    // (QA-I51) команды исполняются строго в порядке записи, `stop` гасит только УЖЕ запущенное —
    // здесь ему гасить нечего, он холостой, и итог пачки определяет последняя команда: `start`.
    // Тест стережёт контракт от «симметричного улучшения» — отложенного стопа, гасящего будущий
    // старт из того же чтения буфера: границы чтений (256 байт, опрос раз в 100 мс) клиенту не
    // видны, итог стал бы случайным, а законная пачка перезапуска stop+load+start молча перестала
    // бы играть.
    engine.write(
      JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n" +
        JSON.stringify({ cmd: "stop" }) + "\n" +
        JSON.stringify({ cmd: "start" }) + "\n",
    )

    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load — движок не дошёл до пачки:\n${engine.transcript()}`)
    }
    expect(engine.acks("load")[0]?.ok).toBe(true)
    assertFixtureIsLongEnough(engine)

    // Холостой стоп отвечает как обычно: он идемпотентен, «останавливать нечего» — не ошибка.
    if (!(await engine.waitFor(() => engine.acks("stop").length > 0))) {
      throw new Error(`нет ack на stop — пачка не исполнена:\n${engine.transcript()}`)
    }
    expect(engine.acks("stop")[0]?.ok).toBe(true)

    // Последняя команда ленты — start: движок обязан дойти до звука. Требование ПОЛОЖИТЕЛЬНОЕ
    // (ack + playback_progress), даром не зеленеет: движок с «отложенным стопом» сюда не дошёл бы.
    // Что оснастка вообще способна довести до звука, доказывает КОНТРОЛЬ первым тестом.
    const playing = await engine.waitFor(
      () => engine.acks("start").length > 0 && engine.events("playback_progress").length > 0,
    )
    if (!playing) {
      throw new Error(
        `стоп, стоявший РАНЬШЕ старта, съел запуск — контракт QA-I51 нарушен:\n${engine.transcript()}`,
      )
    }
    expect(engine.acks("start")[0]?.ok).toBe(true)

    // Отмена здесь не участвует вовсе: к моменту разбора start стоп уже исполнен, позади пусто.
    expect(engine.events("start_cancelled").length).toBe(0)
  }, 60_000)

  test("ESC2.2: start при уже открытом устройстве по-прежнему отвечает «Already running»", async () => {
    const engine = startEngine()
    await awaitReady(engine)

    engine.send({ cmd: "load", file: FIXTURE })
    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load:\n${engine.transcript()}`)
    }
    assertFixtureIsLongEnough(engine)

    engine.send({ cmd: "start" })
    const playing = await engine.waitFor(
      () => engine.acks("start").length > 0 && engine.events("playback_progress").length > 0,
    )
    if (!playing) throw new Error(`движок не заиграл — проверять нечего:\n${engine.transcript()}`)
    expect(engine.acks("start")[0]?.ok).toBe(true)

    // Второй старт идёт ОДИН, буфер пуст: отменять нечего, охранник обязан сработать как раньше.
    engine.send({ cmd: "start" })
    if (!(await engine.waitFor(() => engine.acks("start").length >= 2))) {
      throw new Error(
        `на повторный start ответа нет — охранник «Already running» проглочен отменой:\n${engine.transcript()}`,
      )
    }
    const second = engine.acks("start")[1]
    expect(second?.ok).toBe(false)
    expect(String(second?.error ?? "")).toContain("Already running")
    expect(engine.events("start_cancelled").length).toBe(0)
  }, 60_000)

  // ═══ ЗА 256 БАЙТ (ESR2.1, решение ESR-D7(4)) ═══
  //
  // ЧТО СТЕРЕЖЁТСЯ И ЧЕМ ЭТО ОТЛИЧАЕТСЯ ОТ ВТОРОГО СЛУЧАЯ. Второй случай («load+start+stop») был
  // зелёным и ДО переделки: пачка в ~125 байт целиком помещалась в текстовый буфер FPC
  // (TextRecBufSize = 256 байт), и прежнее заглядывание по `TextRec(Input)` видело в нём `stop`.
  // Здесь та же пачка, но `stop` отодвинут за границу буфера наполнителем. Прежний движок его НЕ
  // ВИДЕЛ ФИЗИЧЕСКИ — не по недосмотру, а потому что байты за BufEnd ещё принадлежали трубе ОС, —
  // и честно открывал устройство. Новый судит по ОЧЕРЕДИ (ESR-D3): читатель вычерпывает трубу
  // целиком, границы чтений перестали решать, что видно. Это и есть главный выигрыш ESR-D3,
  // выраженный поведением, а не устройством кода.
  //
  // ПОЧЕМУ `load` ПЕРВОЙ СТРОКОЙ — ОБЯЗАТЕЛЬНО. Он занимает главный поток на сотню миллисекунд
  // (разбор расписания и порождение соседнего процесса-генератора), и ровно за это время
  // поток-читатель успевает уложить в очередь ВЕСЬ остаток пачки. Без него `start` мог бы быть
  // разобран раньше, чем `stop` доедет до очереди, и тогда зелёный говорил бы о скорости стенда,
  // а не о свойстве движка.
  //
  // ПОЧЕМУ ЗДЕСЬ, А НЕ В T-64 (`gnaural-stdin-batch.test.ts`). Тот замок намеренно идёт БЕЗ
  // звукового устройства (ESD-D4): залипание пачки живёт в цикле чтения, а не в звуке. Этот же
  // случай на СЛОМАННОМ движке открывает устройство и играет — то есть на машине без звука он
  // краснел бы по постороннему поводу и испортил бы T-64 его главное свойство. Здесь устройство
  // требуется и так, и рядом стоит КОНТРОЛЬ, доказывающий, что оно есть.
  //
  // ПОЧЕМУ НЕ МОЖЕТ ПОЗЕЛЕНЕТЬ ПО ПОСТОРОННЕЙ ПРИЧИНЕ: положительными условиями требуется, чтобы
  // движок ДОШЁЛ до места и исполнил пачку ЦЕЛИКОМ — ack на `load` (жив, фикстура принята), ack на
  // каждую строку наполнителя (все NOPE_LINES штук) и ack на `stop` последней; порядок ленты
  // проверяется явно (ack на `load` РАНЬШЕ `start_cancelled`); длина наполнителя проверяется
  // арифметически, а не на глаз.
  //
  // КРАСНЫЙ ДО ПОЧИНКИ: базовый exe отвечает `stdio_ack start ok:true` и шлёт `playback_progress`
  // — устройство открылось и звук пошёл, потому что `stop` лежал за 256-байтовой границей.
  // Числа прогона сессии: см. tests.json, T-70.
  test("ЗА 256 БАЙТ: stop за границей текстового буфера FPC всё равно отменяет старт", async () => {
    const engine = startEngine()
    await awaitReady(engine)

    const loadLine = JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n"
    const startLine = JSON.stringify({ cmd: "start" }) + "\n"
    const nopeLine = JSON.stringify({ cmd: "nope" }) + "\n"
    const stopLine = JSON.stringify({ cmd: "stop" }) + "\n"
    const fillerBytes = Buffer.byteLength(nopeLine, "utf8") * NOPE_LINES

    // САМОПРОВЕРКА ОСНАСТКИ. Буфер `TextRec` — 256 байт ЦЕЛИКОМ, поэтому от текущей позиции чтения
    // до конца буфера всегда меньше 256 байт. Наполнителя строго больше — значит `stop` заведомо за
    // границей того буфера, в котором был разобран `start`, и красный базового exe не зависит ни от
    // длины пути к фикстуре, ни от того, как труба поделила запись на чтения.
    if (fillerBytes <= TEXT_REC_BUF_SIZE) {
      throw new Error(
        `наполнителя ${fillerBytes} байт при буфере ${TEXT_REC_BUF_SIZE}: stop мог попасть в тот же ` +
          "буфер, что и start, и случай перестал бы отличаться от второго",
      )
    }

    // ОДНОЙ записью — как и второй случай (ESC-D1): пачка уходит движку одним куском, вплотную.
    engine.write(loadLine + startLine + nopeLine.repeat(NOPE_LINES) + stopLine)

    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load — движок не дошёл до пачки:\n${engine.transcript()}`)
    }
    expect(engine.acks("load")[0]?.ok).toBe(true)
    assertFixtureIsLongEnough(engine)

    // БАРЬЕР ПО УСЛОВИЮ: ack на `stop` — последней строке пачки — значит пачка исполнена ЦЕЛИКОМ.
    if (!(await engine.waitFor(() => engine.acks("stop").length > 0))) {
      throw new Error(`нет ack на stop — пачка не исполнена целиком:\n${engine.transcript()}`)
    }

    const startAcks = engine.acks("start")
    const progress = engine.events("playback_progress")
    if (startAcks.length > 0 || progress.length > 0) {
      throw new Error(
        "движок открыл устройство: stop, отодвинутый за 256 байт, не был замечен — заглядывание " +
          `снова судит по буферу чтения, а не по очереди (ESR-D3). ack на start = ` +
          `${JSON.stringify(startAcks)}, playback_progress = ${progress.length} шт.\n${engine.transcript()}`,
      )
    }

    const cancelled = engine.events("start_cancelled")
    if (cancelled.length !== 1 || cancelled[0]?.reason !== "stop") {
      throw new Error(
        `ожидалось ровно одно {"event":"start_cancelled","reason":"stop"}, получено ` +
          `${JSON.stringify(cancelled)}\n${engine.transcript()}`,
      )
    }

    // ПОРЯДОК ЛЕНТЫ: ack на `load` пришёл РАНЬШЕ отмены — движок дошёл до места своим чередом, а не
    // отменил старт до того, как вообще принялся за пачку.
    const loadAt = engine.indexOf((aJson) => aJson.event === "stdio_ack" && aJson.cmd === "load")
    const cancelAt = engine.indexOf((aJson) => aJson.event === "start_cancelled")
    expect(loadAt, "ack на load обязан стоять в ленте раньше start_cancelled").toBeLessThan(cancelAt)

    // Наполнитель исполнен весь и в свой черёд: очередь FIFO, ни одна строка не съедена
    // заглядыванием (ESC-D5).
    expect(engine.acks("unknown").length).toBe(NOPE_LINES)
    expect(engine.acks("stop").length).toBe(1)
    expect(engine.acks("stop")[0]?.ok).toBe(true)
  }, 60_000)

  // ═══ ГЛАВНЫЙ ВЫИГРЫШ (ESR2.1, решение ESR-D7(2)) ═══
  //
  // ЧТО СТЕРЕЖЁТСЯ. Пока главный поток открывал устройство, движок был СЛЕП: stdin не читался
  // вовсе (одна нить: прочитать строку → исполнить → по кругу). Стоп, написанный В ЭТО ОКНО, лежал
  // в трубе, пока устройство не откроется и не заиграет, и гасил уже начавшийся звук — измерено
  // 208..222 мс. Это и есть выигрыш ESR-D1/ESR-D2, ради которого заведён поток-читатель: труба
  // вычерпывается ВСЕГДА, в том числе пока главный поток занят, и шаг (3) ESR-D4 видит стоп ДО
  // Pa_StartStream. Ни один из случаев 2–4 этого не проверяет: там стоп лежал в трубе ЗАРАНЕЕ.
  // По инварианту это самая глубокая точка QA-I48 («остановлено» — утверждение о ДВИЖКЕ, а не о
  // поле состояния): последние миллисекунды, которые оставались за движком и которых не мог
  // закрыть ни один охранник на стороне TypeScript (F-0042, пути 1–5 плана stop-in-start-window).
  //
  // ПОЧЕМУ СЛУЧАЙ ДЕТЕРМИНИРОВАН, А НЕ «ЧАЩЕ ВСЕГО». Стоп пишется не по часам, а ПО СОБЫТИЮ: одной
  // записью уходят ДВЕ строки — `{"cmd":"nope"}` и `{"cmd":"start"}`, — и стоп пишется, как только
  // пришёл ответ на первую. Ответ «unknown» печатается ДО исполнения `start` на ОБОИХ exe, и это
  // проверено по источникам, а не предположено: у базового командный цикл берёт строки по одной
  // из уже заполненного текстового буфера и отвечает на первую раньше, чем разбирает вторую; у
  // нового пакет разбирается целиком (parseLines), а исполняется по индексам, и `unknown`
  // печатается на своём индексе. Значит к моменту записи стопа движок ГАРАНТИРОВАННО уже забрал
  // `start` из трубы и ушёл открывать устройство: стоп попадает ровно в окно, а не рядом с ним.
  // Никакой фазы и никакой доли — 5 пар из 5.
  //
  // ПОЧЕМУ ОЖИДАНИЕ ОТВЕТА — СОБЫТИЕМ, А НЕ ОПРОСОМ (`onLine`, не `waitFor`). Шаг опроса ленты —
  // 20 мс, а тёплое окно бывает 40 мс: половина окна ушла бы на то, чтобы ЗАМЕТИТЬ ответ, и стоп
  // приходил бы к его концу. Это не ускорение ради ускорения — без него случай мерил бы оснастку.
  //
  // ЧТО ЭТО ДАЁТ СВЕРХ ВТОРОГО СЛУЧАЯ. Там стоп виден в том же буфере ЕЩЁ ДО открытия устройства,
  // и базовый exe отменяет запуск сам. Здесь стопа физически не существовало, когда движок принялся
  // за `start`, поэтому базовый exe открывает устройство и играет, а новый отменяет: случай
  // РАЗДЕЛЯЕТ две версии движка одним прогоном, и разделяет детерминированно.
  //
  // ПОЧЕМУ НЕ МОЖЕТ ПОЗЕЛЕНЕТЬ ПО ПОСТОРОННЕЙ ПРИЧИНЕ. Положительными условиями требуется, чтобы
  // движок ДОШЁЛ до места и исполнил пару целиком: ответ на `nope` (жив, пачку принял) и ack на
  // `stop` (FIFO, стоп стоял после старта — значит старт уже разобран). Отмена требуется ИМЕННО
  // одна и именно с причиной "stop", `playback_progress` не должно прибавиться ни одного, а в
  // конце — ВНУТРЕННИЙ КОНТРОЛЬ в ТОМ ЖЕ процессе: обычный `start` обязан заиграть, иначе тишина
  // выше объяснялась бы мёртвым устройством.
  //
  // КРАСНЫЙ ДО ПОЧИНКИ: базовый exe на каждой паре отвечает `stdio_ack start ok:true`, шлёт
  // `playback_progress`, а ack на `stop` приходит ~200 мс спустя — обе величины печатаются в
  // сообщении о падении. Числа прогона сессии: см. tests.json, T-70.
  test(`ГЛАВНЫЙ ВЫИГРЫШ: stop, написанный ВНУТРЬ окна открытия устройства, отменяет старт — ${MAIN_WIN_TRIALS} из ${MAIN_WIN_TRIALS}`, async () => {
    const engine = startEngine()
    await awaitReady(engine)
    engine.send({ cmd: "load", file: FIXTURE })
    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load:\n${engine.transcript()}`)
    }
    expect(engine.acks("load")[0]?.ok).toBe(true)
    assertFixtureIsLongEnough(engine)

    const cancelWindows: number[] = []
    for (let i = 0; i < MAIN_WIN_TRIALS; i += 1) {
      const pair = i + 1
      const unknownAcks0 = engine.acks("unknown").length
      const startAcks0 = engine.acks("start").length
      const cancelled0 = engine.events("start_cancelled").length
      const stopAcks0 = engine.acks("stop").length
      const progress0 = engine.events("playback_progress").length

      const mark = engine.mark()
      // ОДНОЙ записью: обе строки уходят движку вплотную — так их шлёт и живой TS.
      engine.write(JSON.stringify({ cmd: "nope" }) + "\n" + JSON.stringify({ cmd: "start" }) + "\n")

      // eslint-disable-next-line no-await-in-loop -- пары идут строго по одной, это и есть замер
      const nopeAck = await engine.onLine(
        mark,
        (aLine) => aLine.json?.event === "stdio_ack" && aLine.json?.cmd === "unknown",
      )
      if (nopeAck === null) {
        throw new Error(`пара ${pair}: движок не ответил на первую строку пачки:\n${engine.transcript()}`)
      }
      expect(engine.acks("unknown").length, `пара ${pair}: ответов на первую строку`).toBe(unknownAcks0 + 1)

      // НЕМЕДЛЕННО, без единой паузы: движок в этот момент внутри открытия устройства.
      engine.write(JSON.stringify({ cmd: "stop" }) + "\n")

      // eslint-disable-next-line no-await-in-loop -- барьер по условию: пара исполнена целиком
      if (!(await engine.waitFor(() => engine.acks("stop").length > stopAcks0))) {
        throw new Error(`пара ${pair}: нет ack на stop — пара не исполнена целиком:\n${engine.transcript()}`)
      }

      const played = engine.acks("start").length > startAcks0
      const progressed = engine.events("playback_progress").length > progress0
      if (played || progressed) {
        const ackStartAt = engine.lastAtPerf((aJson) => aJson.event === "stdio_ack" && aJson.cmd === "start")
        const ackStopAt = engine.lastAtPerf((aJson) => aJson.event === "stdio_ack" && aJson.cmd === "stop")
        const openMs = ackStartAt !== null ? (ackStartAt - nopeAck.atPerf).toFixed(0) : "?"
        const soundMs = ackStartAt !== null && ackStopAt !== null ? (ackStopAt - ackStartAt).toFixed(0) : "?"
        throw new Error(
          `пара ${pair}: движок ОТКРЫЛ устройство (окно ${openMs} мс от ответа на первую строку) и играл ` +
            `~${soundMs} мс — стоп, написанный ВНУТРЬ этого окна, был прочитан только после того, как ` +
            "звук уже пошёл. Труба не вычерпывается, пока главный поток занят: поток-читатель не поднялся " +
            `либо шаг (3) ESR-D4 не перепроверяет очередь. Новых ack на start = ` +
            `${JSON.stringify(engine.acks("start").slice(startAcks0))}, playback_progress прибавилось ` +
            `${engine.events("playback_progress").length - progress0}.\n${engine.transcript()}`,
        )
      }

      const cancelled = engine.events("start_cancelled").slice(cancelled0)
      if (cancelled.length !== 1 || cancelled[0]?.reason !== "stop") {
        throw new Error(
          `пара ${pair}: ожидалось ровно одно {"event":"start_cancelled","reason":"stop"}, получено ` +
            `${JSON.stringify(cancelled)}\n${engine.transcript()}`,
        )
      }
      const cancelAt = engine.lastAtPerf((aJson) => aJson.event === "start_cancelled")
      if (cancelAt !== null) cancelWindows.push(cancelAt - nopeAck.atPerf)

      // eslint-disable-next-line no-await-in-loop -- устройству закрыться, движку успокоиться
      await sleep(PAIR_SETTLE_MS)
    }

    // Замер печатается ЧЕСТНО, вместе с тем, что в него входит: от ответа на первую строку пачки до
    // `start_cancelled` — это окно открытия устройства ПЛЮС его закрытие (~200–230 мс), потому что
    // отменённый старт сперва делает `FreeAndNil(FaudioOutput)` и только потом печатает событие.
    // Отдельного числа «только окно» здесь нет и быть не может: изнутри теста эта граница не видна.
    console.log(
      `  · ESR-D7(2): ${MAIN_WIN_TRIALS} пар из ${MAIN_WIN_TRIALS} отменены; ответ на первую строку → ` +
        `start_cancelled (окно открытия + закрытие устройства): ` +
        `${cancelWindows.map((aValue) => aValue.toFixed(0)).join(" / ")} мс`,
    )

    // ВНУТРЕННИЙ КОНТРОЛЬ в ТОМ ЖЕ процессе: обычный старт, без стопа следом, обязан заиграть.
    const startAcksBefore = engine.acks("start").length
    engine.send({ cmd: "start" })
    const playsAfterwards = await engine.waitFor(
      () => engine.acks("start").length > startAcksBefore && engine.events("playback_progress").length > 0,
    )
    if (!playsAfterwards) {
      throw new Error(
        `внутренний контроль провален: после ${MAIN_WIN_TRIALS} отменённых пар обычный старт тоже не ` +
          `играет — среда неисправна, и счёт отмен ничего не значит:\n${engine.transcript()}`,
      )
    }
    expect(engine.acks("start")[startAcksBefore]?.ok).toBe(true)
  }, 120_000)

  // ═══ ПОЛОСА ОТМЕНЫ, ОБЕ СТОРОНЫ (ESR2.1, решение ESR-D7(1)) ═══
  //
  // Два случая ниже пришли на место прежнего шестого (QA-I49, «20 пар через 40 мс — отменено ≥ 4»).
  // Прежний стерёг ДОЛЮ отмен: полоса бралась из случайной фазы сна опроса, и свойством была
  // вероятность. Теперь полоса — окно открытия устройства (ESR-D4), она детерминированная, и
  // свойство стало категорическим: внутри окна отменяются ВСЕ пары, снаружи играют ВСЕ.
  //
  // ПОЧЕМУ ОКНО МЕРЯЕТСЯ, А НЕ ПИШЕТСЯ ЧИСЛОМ. Оно не постоянно: ≈ 40–60 мс на сети и ≈ 210–270 мс
  // на батарее (ESR1.2, слово владельца), 600–700 мс на первом открытии в жизни процесса. Число,
  // записанное в тесте, было бы верно ровно на том стенде, где его написали, — и прежний случай
  // это показал: в одиночку 20/20 красный, в полном прогоне зелёный. Поэтому каждый случай СНАЧАЛА
  // меряет окно контрольными парами в СВОЁМ ЖЕ процессе и только потом выбирает промежуток.
  //
  // ПОЧЕМУ ДВА ОТДЕЛЬНЫХ СЛУЧАЯ, А НЕ ОДИН В ДВЕ ФАЗЫ. Стороны противоположны по смыслу, и каждая
  // обязана отчитываться сама: при одной фазе красная внутренняя сторона унесла бы с собой и
  // наружную, о которой мы тогда не узнали бы ничего. Цена — второй процесс движка и второй
  // прогрев; выигрыш — каждое число измерено ТАМ ЖЕ, где применяется (окно у процесса своё).
  //
  // ПОЧЕМУ ЭТО НЕ ЗАМОК НА ФИКСИРОВАННУЮ ПАУЗУ (класс F-0001). Паузы здесь — не барьеры, а
  // ПРЕДМЕТ: промежуток между двумя записями и есть проверяемая величина, и он не назначается, а
  // ИЗМЕРЯЕТСЯ по факту (`performance.now()` вокруг обеих записей). Пара, чей фактический
  // промежуток вышел не таким, как заказано (нас сняли с процессора), к делу не относится и в счёт
  // не идёт; таких позволено не больше BAND_MAX_SKIPPED из BAND_TRIALS, иначе стенд объявляется
  // перегруженным и случай — недоказуемым (это исключение с числами, а не красный по существу).
  // Все барьеры — по условию: ack на `stop`.
  //
  // ПОЧЕМУ НЕ МОГУТ ПОЗЕЛЕНЕТЬ ПО ПОСТОРОННЕЙ ПРИЧИНЕ. Контрольные пары замера — сами по себе
  // положительное условие: они получают `stdio_ack start ok:true`, то есть в ЭТОМ процессе, на ЭТОМ
  // стенде устройство открывается и играет. Дальше каждая пара обязана иметь РОВНО ОДИН исход:
  // «отменена» (есть `start_cancelled`, нет ack на start) или «сыграла» (ack start ok:true И хотя
  // бы одно `playback_progress`); совпадение или расхождение этих признаков — исключение, а не
  // молчаливый ноль.
  // На маке не идёт (LMX7.7): живой звук там не проверяется (LMX-D12), а виртуальное устройство CI открывается то за 7, то за
  // 24 мс — по трём замерам такое окно не измерить. Код отмены на всех системах один.
  test.skipIf(process.platform === "darwin")("ПОЛОСА, ВНУТРЕННЯЯ СТОРОНА: промежуток втрое короче ИЗМЕРЕННОГО окна — отменяются ВСЕ пары", async () => {
    const engine = startEngine()
    await awaitReady(engine)
    engine.send({ cmd: "load", file: FIXTURE })
    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load:\n${engine.transcript()}`)
    }
    expect(engine.acks("load")[0]?.ok).toBe(true)
    assertFixtureIsLongEnough(engine)

    const deviceWindow = await calibrateOpenWindow(engine)
    // ЗАСЧИТЫВАЕТСЯ пара, чей ФАКТИЧЕСКИЙ промежуток уложился в ТРИ ЧЕТВЕРТИ измеренного окна.
    // Верхняя граница именно такая, потому что измеренное окно (запись `start` → ack) ЗАВЕДОМО
    // ШИРЕ настоящего срока отмены: отмена решается на шаге (3) ESR-D4, сразу после возврата из
    // `TAudioOutput.Create`, а до ack успевают ещё `Pa_StartStream` и печать строки. Насколько
    // шире — изнутри теста не видно, и четверть окна отдана этой неизвестной.
    const eligibleLimitMs = (deviceWindow.minMs * 3) / 4
    // ЗАКАЗЫВАЕТСЯ ТРЕТЬ окна, а не половина, и это не подгонка, а зазор под планировщик: Windows
    // будит по тику 15.6 мс, поэтому `sleep(N)` регулярно возвращается на тик-другой позже, и при
    // половине окна такая пара вылезала бы за три четверти и вылетала из счёта — на проверке
    // оснастки подменным движком (окно 47 мс) при половине выпадала 1 пара из 20, при трети — ни
    // одной. Промежуток при этом далёк от нуля: у базового exe отмена «двумя записями» тем
    // вероятнее, чем короче промежуток, и треть его собственного (широкого) окна оставляет ему
    // вероятность около половины на пару — то есть шанс, что ВСЕ 20 пар у него отменятся, ничтожен.
    const gapMs = Math.floor(deviceWindow.minMs / 3)

    const pairs: BandPair[] = []
    for (let i = 0; i < BAND_TRIALS; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- пары идут строго по одной, это и есть замер
      pairs.push(await runBandPair(engine, gapMs, i + 1))
    }

    const eligible = pairs.filter((aPair) => aPair.gapMs <= eligibleLimitMs)
    const cancelled = eligible.filter((aPair) => aPair.cancelled)
    const survived = eligible.filter((aPair) => !aPair.cancelled)
    console.log(
      `  · ESR-D7(1), внутренняя сторона: окно ${describeWindow(deviceWindow)}; промежуток ${gapMs} мс ` +
        `(засчитывается до ${eligibleLimitMs.toFixed(0)}); состоялось ${eligible.length}/${BAND_TRIALS}, ` +
        `из них отменено ${cancelled.length}, сыграло ${survived.length}`,
    )

    if (BAND_TRIALS - eligible.length > BAND_MAX_SKIPPED) {
      throw new Error(
        `стенд перегружен, случай недоказуем: не состоялось ${BAND_TRIALS - eligible.length} пар из ` +
          `${BAND_TRIALS} при пороге ${BAND_MAX_SKIPPED} (фактические промежутки: ` +
          `${pairs.map((aPair) => aPair.gapMs.toFixed(0)).join(", ")} при заказанном ${gapMs} мс)`,
      )
    }

    expect(
      survived.map((aPair) => `#${aPair.index}: ${aPair.gapMs.toFixed(0)} мс`),
      `пары с промежутком ВНУТРИ измеренного окна (${describeWindow(deviceWindow)}) обязаны отменяться ВСЕ: ` +
        "полоса отмены — это окно открытия устройства (ESR-D4), а не случайная фаза сна опроса. " +
        "Сыграли пары, перечисленные выше — заглядывание после Create (шаг 3) не увидело stop " +
        "либо окно на этом стенде уже промежутка",
    ).toEqual([])
  }, 240_000)

  test("ПОЛОСА, НАРУЖНАЯ СТОРОНА: промежуток за ИЗМЕРЕННЫМ окном + 150 мс — играют ВСЕ пары", async () => {
    const engine = startEngine()
    await awaitReady(engine)
    engine.send({ cmd: "load", file: FIXTURE })
    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load:\n${engine.transcript()}`)
    }
    expect(engine.acks("load")[0]?.ok).toBe(true)
    assertFixtureIsLongEnough(engine)

    const deviceWindow = await calibrateOpenWindow(engine)
    // САМОЕ ШИРОКОЕ измеренное окно плюс OUTER_MARGIN_MS: 150 мс больше всего разброса окна внутри
    // одного сеанса (40 → 60 и 210 → 270 мс, ESR1.1b/ESR1.2), то есть стоп заведомо приходит после
    // шага (3). Пол OUTER_MIN_GAP_MS нужен ради КРАСНОГО НЕ ПО ТОМУ ПОВОДУ: у базового exe полоса
    // отмены — сон опроса шириной 100 мс, и промежуток меньше него давал бы отмены на базе,
    // то есть эта сторона краснела бы там, где обязана быть зелёной по обе стороны починки.
    const gapMs = Math.max(Math.round(deviceWindow.maxMs) + OUTER_MARGIN_MS, OUTER_MIN_GAP_MS)

    const pairs: BandPair[] = []
    for (let i = 0; i < BAND_TRIALS; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- пары идут строго по одной, это и есть замер
      pairs.push(await runBandPair(engine, gapMs, i + 1))
    }

    // Здесь «не состоялась» значит «промежуток вышел КОРОЧЕ заказанного» — только так пара могла бы
    // случайно попасть внутрь окна. Длиннее заказанного она быть вправе: это лишь дальше от окна.
    const eligible = pairs.filter((aPair) => aPair.gapMs >= gapMs - OUTER_SLACK_MS)
    const played = eligible.filter((aPair) => aPair.played)
    const cancelled = eligible.filter((aPair) => !aPair.played)
    console.log(
      `  · ESR-D7(1), наружная сторона: окно ${describeWindow(deviceWindow)}; промежуток ${gapMs} мс; ` +
        `состоялось ${eligible.length}/${BAND_TRIALS}, из них сыграло ${played.length}, ` +
        `отменено ${cancelled.length}`,
    )

    if (BAND_TRIALS - eligible.length > BAND_MAX_SKIPPED) {
      throw new Error(
        `стенд перегружен, случай недоказуем: не состоялось ${BAND_TRIALS - eligible.length} пар из ` +
          `${BAND_TRIALS} при пороге ${BAND_MAX_SKIPPED} (фактические промежутки: ` +
          `${pairs.map((aPair) => aPair.gapMs.toFixed(0)).join(", ")} при заказанном ${gapMs} мс)`,
      )
    }

    expect(
      cancelled.map((aPair) => `#${aPair.index}: ${aPair.gapMs.toFixed(0)} мс`),
      `пары с промежутком ЗА измеренным окном (${describeWindow(deviceWindow)}) обязаны играть ВСЕ: стоп, ` +
        "пришедший после шага (3) ESR-D4, гасит уже идущее воспроизведение, а не будущее (QA-I51). " +
        "Отменились пары, перечисленные выше — полоса шире окна, то есть кто-то завёл отложенный " +
        `стоп либо явную паузу START_CANCEL_GRACE_MS (server_ready сообщил ${graceOf(engine)})`,
    ).toEqual([])
  }, 240_000)
})

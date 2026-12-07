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
// Без побочных эффектов при импорте. Всё, что трогает ОС (`os.setPriority`, `taskkill`), приходит
// зависимостями с умолчаниями — тесты подставляют свои.

import { spawn } from "node:child_process"
import { unlink } from "node:fs/promises"
import { constants, setPriority as osSetPriority } from "node:os"
import { basename } from "node:path"

/** Состояние спроса вкладки на файл в пропуске («закрыта» — спроса нет). */
export type FileDemandState = "active" | "background" | "closed"

/** Один ждущий рендер: проигрыватель или вкладка (владелец-сокет + идентичность файла). */
export type RenderDemand =
  | { readonly kind: "player" }
  | { readonly kind: "tab"; readonly owner: string; readonly fileKey: string }

/** Приоритет, который пропуск просит у ОС для процесса рендера. */
export type RenderPriority = "idle" | "normal"

/** Отказ ждущим оборванного рендера (SWR-D5): не ошибка рендера, клиент такие открытия игнорирует. */
export class RenderAbortedError extends Error {
  constructor(aLabel: string) {
    super(`render aborted: abandoned (${aLabel})`)
    this.name = "RenderAbortedError"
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

/** Что пропуск даёт замыканию рендера: узнать PID процесса и путь временного WAV, спросить про обрыв. */
export interface RenderJobContext {
  /** Рендер породил процесс: пропуск применит к нему текущий приоритет (а при обрыве — погасит дерево). */
  readonly onSpawn: (aPid: number) => void
  /** Путь временного WAV, который пропуск удалит при обрыве. */
  readonly setTempWav: (aPath: string) => void
  /** Рендер оборван: завершать его нужно без переименования в кэш. */
  readonly isAborted: () => boolean
  /** EPM2.1: итоговая строка процесса рендера (parseRenderStats) — в строку следа «render завершён». */
  readonly reportStats: (aStats: RenderStats) => void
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
  /** Погасить ДЕРЕВО процесса по PID (Windows — `taskkill /T /F`). */
  readonly killTree?: (aPid: number) => Promise<void>
  /** Удалить временный WAV (тесты подставляют свой; ошибки не важны). */
  readonly removeFile?: (aPath: string) => Promise<void>
  /** След (SWR-D6): строка в ui-diag.log. */
  readonly diag?: (aLine: string) => void
  readonly now?: () => number
  /** Потолок брошенных рендеров (SWR-D5). */
  readonly maxAbandoned?: number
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
}

type JobLevel = "normal" | "background" | "abandoned"

interface Waiter {
  readonly demand: RenderDemand
}

interface Job {
  readonly cachePath: string
  readonly label: string
  readonly startedAt: number
  readonly seq: number
  readonly waiters: Set<Waiter>
  level: JobLevel
  pid: number | null
  tempWav: string | null
  /** EPM2.1: что процесс сказал о себе (reportStats); null — не сказал (подставной рендер, сборка, exe старше). */
  stats: RenderStats | null
  aborted: boolean
  settled: boolean
  readonly result: Promise<string>
  readonly resolveResult: (aPath: string) => void
  readonly rejectResult: (aError: unknown) => void
}

// В типах Node нет PRIORITY_IDLE: на Windows PRIORITY_LOW (19) — это IDLE_PRIORITY_CLASS (libuv). Замерено
// 2026-10-28 на запущенном процессе: PriorityClass Normal -> Idle -> Normal через `Get-Process`.
const defaultSetPriority = (aPid: number, aLevel: RenderPriority): void => {
  osSetPriority(aPid, aLevel === "idle" ? constants.priority.PRIORITY_LOW : constants.priority.PRIORITY_NORMAL)
}

/** Жёстко добить дерево процесса по PID: Windows — `taskkill /PID <pid> /T /F`; иначе SIGKILL самому процессу. */
export const killRenderTree = (aPid: number): Promise<void> => {
  if (process.platform !== "win32") {
    try {
      process.kill(aPid, "SIGKILL")
    } catch {
      // уже вышел
    }
    return Promise.resolve()
  }
  return new Promise((aResolve) => {
    const killer = spawn("taskkill", ["/PID", String(aPid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    killer.once("error", () => aResolve())
    killer.once("close", () => aResolve())
  })
}

const stateKey = (aOwner: string, aFileKey: string): string => `${aOwner}\u0000${aFileKey}`

const levelWord = (aLevel: JobLevel): string => (aLevel === "background" ? "фон" : "брошен")

export const createRenderPass = (aDeps: RenderPassDeps = {}): RenderPass => {
  const setPriority = aDeps.setPriority ?? defaultSetPriority
  const killTree = aDeps.killTree ?? killRenderTree
  const removeFile = aDeps.removeFile ?? ((aPath: string) => unlink(aPath))
  const diag = aDeps.diag ?? ((): void => undefined)
  const now = aDeps.now ?? Date.now
  const maxAbandoned = aDeps.maxAbandoned ?? 2

  const jobs = new Map<string, Job>()
  // Состояние спроса вкладок: нет записи = «закрыта».
  const fileStates = new Map<string, FileDemandState>()
  let jobSeq = 0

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

  const line = (aJob: Job, aText: string, aTail = ""): void => {
    try {
      diag(`render ${aText} файл=${aJob.label} pid=${aJob.pid ?? "—"} ms=${now() - aJob.startedAt}${aTail}`)
    } catch {
      // след не имеет права уронить рендер
    }
  }

  const applyPriority = (aJob: Job, aLevel: RenderPriority): void => {
    if (aJob.pid === null) return
    try {
      setPriority(aJob.pid, aLevel)
    } catch (error) {
      try {
        diag(
          `render приоритет ${aLevel} НЕ ВЫСТАВЛЕН файл=${aJob.label} pid=${aJob.pid} ` +
            `(${error instanceof Error ? error.message : String(error)})`,
        )
      } catch {
        // см. line()
      }
    }
  }

  /** Применить смену уровня к уже запущенному процессу и сказать об этом в следе (SWR-D6). */
  const announce = (aJob: Job, aPrev: JobLevel | null, aNext: JobLevel): void => {
    if (aNext === "normal") {
      applyPriority(aJob, "normal")
      line(aJob, "обычный приоритет (спрос)")
      return
    }
    if (aPrev === null || aPrev === "normal") {
      applyPriority(aJob, "idle")
      line(aJob, `понижен до idle (${levelWord(aNext)})`)
      return
    }
    // фон <-> брошен: процесс уже в idle, меняется только то, считается ли он под потолком
    line(aJob, `остаётся idle: ${levelWord(aPrev)} -> ${levelWord(aNext)}`)
  }

  /** SWR-D5: обрыв брошенного — дерево по PID, временный WAV, отказ ждущим; кэш не трогается. */
  const abortJob = async (aJob: Job): Promise<void> => {
    aJob.aborted = true
    if (jobs.get(aJob.cachePath) === aJob) jobs.delete(aJob.cachePath)
    line(aJob, "ОБОРВАН брошенный (третий)")
    if (aJob.pid !== null) {
      await killTree(aJob.pid).catch(() => undefined)
    }
    if (aJob.tempWav !== null) {
      await removeFile(aJob.tempWav).catch(() => undefined)
    }
    aJob.rejectResult(new RenderAbortedError(aJob.label))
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
    if (aJob.aborted || aJob.settled) return
    const next = levelOf(aJob)
    const prev = aJob.level
    if (next === prev) return
    aJob.level = next
    // До появления процесса приоритет применять не к чему: его применит onSpawn по текущему уровню.
    if (aJob.pid !== null) announce(aJob, prev, next)
  }

  const recomputeAll = (): void => {
    for (const job of [...jobs.values()]) recompute(job)
    enforceCap()
  }

  const settle = (aJob: Job, aError: unknown, aFailed: boolean): void => {
    if (aJob.aborted) {
      // Рендер оборван: его процесс погашен, а замыкание дошло до конца — убрать то, что осталось.
      if (aJob.tempWav !== null) void removeFile(aJob.tempWav).catch(() => undefined)
      return
    }
    aJob.settled = true
    if (jobs.get(aJob.cachePath) === aJob) jobs.delete(aJob.cachePath)
    // EPM2.1 (EPM-D6): конец рендера виден в следе — с пиком памяти процесса и счётом его PCM-голосов, когда
    // процесс их назвал; без строки (exe старше EPM1.1, сборка без процесса) — та же строка без полей.
    const tail = aJob.stats === null ? "" : ` ${formatRenderStatsFields(aJob.stats)}`
    if (aFailed) {
      const reason = aError instanceof Error ? aError.message : String(aError)
      line(aJob, "ошибка", `${tail} (${reason.split(/\r?\n/)[0] ?? ""})`)
      aJob.rejectResult(aError)
    } else {
      line(aJob, "завершён", tail)
      aJob.resolveResult(aJob.cachePath)
    }
  }

  /** SRD-D3: отозванный ждущий выбывает; уровень и потолок — заново. Завершённому или оборванному — ничего. */
  const withdraw = (aJob: Job, aWaiter: Waiter): void => {
    if (aJob.settled || aJob.aborted) return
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

  const renderOnce: RenderPass["renderOnce"] = async (aCachePath, aRequest, aProduce) => {
    const signal = aRequest.signal
    // SRD-D3: открытие отозвали раньше, чем оно дошло сюда, — ни своего рендера, ни присоединения к чужому.
    if (signal?.aborted === true) throw new RenderWithdrawnError(aRequest.label ?? basename(aCachePath))
    const waiter: Waiter = { demand: aRequest.demand }
    const running = jobs.get(aCachePath)
    if (running !== undefined) {
      // Второй желающий ЖДЁТ первого, а не запускает свой Gnaural. Его спрос может вернуть рендер к
      // обычному приоритету (вернулись к файлу, открыл проигрыватель) — пересчёт ДО ожидания.
      running.waiters.add(waiter)
      recompute(running)
      enforceCap()
      return await waitFor(running, waiter, signal)
    }

    let resolveResult: (aPath: string) => void = () => undefined
    let rejectResult: (aError: unknown) => void = () => undefined
    const result = new Promise<string>((aResolve, aReject) => {
      resolveResult = aResolve
      rejectResult = aReject
    })
    const job: Job = {
      cachePath: aCachePath,
      label: aRequest.label ?? basename(aCachePath),
      startedAt: now(),
      seq: (jobSeq += 1),
      waiters: new Set([waiter]),
      level: "normal",
      pid: null,
      tempWav: null,
      stats: null,
      aborted: false,
      settled: false,
      result,
      resolveResult,
      rejectResult,
    }
    job.level = levelOf(job)
    // Отказ без ждущих (все ушли) не должен стать необработанным.
    result.catch(() => undefined)
    // RS-D3: обещание в карте ДО первого await.
    jobs.set(aCachePath, job)
    // zero-anchor-chunks ZAC-D7 (F-0133): КАЖДЫЙ рендер виден в следе с рождения — и живой, у которого уровень
    // не меняется никогда (раньше такой рендер не оставлял в следе пропуска ни строки, и по следу нельзя было
    // сказать, прошёл ли кусок графика через пропуск вообще).
    line(job, `начат (${job.level === "normal" ? "обычный" : levelWord(job.level)})`)
    enforceCap()

    const context: RenderJobContext = {
      onSpawn: (aPid) => {
        job.pid = aPid
        if (job.aborted) {
          // Обрыв пришёл, пока процесса ещё не было: гасим сразу, как он появился.
          void killTree(aPid).catch(() => undefined)
          return
        }
        if (job.level !== "normal") announce(job, null, job.level)
      },
      setTempWav: (aPath) => {
        job.tempWav = aPath
      },
      isAborted: () => job.aborted,
      reportStats: (aStats) => {
        job.stats = aStats
      },
    }
    void (async (): Promise<void> => {
      try {
        await aProduce(context)
        settle(job, undefined, false)
      } catch (error) {
        settle(job, error, true)
      }
    })()
    return await waitFor(job, waiter, signal)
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
  }
}

// ОСНАСТКА ДЛЯ ЗАМКОВ НАД `GnauralSession` — фальшивый движок на месте `Bun.spawn`.
//
// НЕ `*.test.ts` НАМЕРЕННО: раннер не должен подбирать этот файл как набор тестов. Здесь нет ни
// одной проверки, только стенд.
//
// ЧТО ЭТО ЗА СТЕНД. Подменён РОВНО ОДИН шов — `Bun.spawn`, — а сам класс сессии настоящий. Момент,
// в который движок подтверждает команды, задаётся тестом детерминированно (ворота `openAckGate`,
// поштучные `ackOne`/`failOne`), поэтому окна, которые на живом движке пришлось бы ловить гонкой,
// воспроизводятся точно. Обоснование выбора юнита вместо сценария UI — SSW-D1 в плане
// `MindWaveCore/docs/stop-in-start-window`.
//
// ПОЧЕМУ ОБЩИЙ МОДУЛЬ, А НЕ КОПИЯ (SRK-D4, план `MindWaveCore/docs/stop-refusal-kill`). Извлечено
// из `gnaural-stop-start-window.test.ts` (замок T-68) без изменения поведения, когда тот же стенд
// понадобился замку на F-0046. Копия на 130 строк разошлась бы с оригиналом — переиспользуя
// оснастку, переиспользуй и её гарантии, иначе расхождение спрячется именно в копии.
import { resolve } from "node:path"

import { createGnauralSession, type GnauralSession } from "./gnaural-session"
import type { AudioServerEvent } from "./protocol"

export const EXAMPLES_ROOT = resolve(import.meta.dir, "../examples")
export const FIXTURE_A = resolve(EXAMPLES_ROOT, "circle/circle.gnaural")
export const FIXTURE_B = resolve(EXAMPLES_ROOT, "hypnosis/hypnosis.gnaural")

/** Предел ожидания условия. Это граница ОТКАЗА, а не пауза: успех наступает раньше. */
export const WAIT_LIMIT_MS = 5000

/**
 * Код выхода убитого процесса. Значение произвольно и НИ НА ЧТО не влияет — сессия его только
 * пересылает клиенту в `audio_exit`; важно лишь, что оно не ноль, то есть «умер не сам».
 */
export const KILLED_EXIT_CODE = 137

export const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

export const waitFor = async (aPredicate: () => boolean, aWhat: string): Promise<void> => {
  const deadline = Date.now() + WAIT_LIMIT_MS
  for (;;) {
    if (aPredicate()) return
    if (Date.now() >= deadline) throw new Error(`не дождались условия за ${WAIT_LIMIT_MS} мс: ${aWhat}`)
    await sleep(5)
  }
}

/**
 * Фальшивый движок на месте `Bun.spawn` — ЕДИНСТВЕННАЯ подмена. Сам класс сессии настоящий.
 * Записывает всё, что сессия пишет в stdin процесса (это и есть ДЕЙСТВИТЕЛЬНОСТЬ для SSW-D5), и
 * подтверждает команды только когда тест откроет ворота — так момент ack-а становится
 * детерминированным вместо гонки с настоящим движком.
 */
export interface FakeEngine {
  /** Имена команд в том порядке, в каком они ФАКТИЧЕСКИ записаны в процесс. */
  readonly commands: () => string[]
  /** editor-tabs ET3.4: те же команды целиком (с аргументами — `pos` перемотки и т. п.), в том же порядке. */
  readonly records: () => Record<string, unknown>[]
  readonly spawnCount: () => number
  /** Подтвердить накопленное и подтверждать всё дальнейшее по мере поступления. */
  readonly openAckGate: () => void
  /** Копить команды без подтверждения — так ловится окно, в котором движок «ещё думает». */
  readonly closeAckGate: () => void
  /**
   * Подтвердить РОВНО ОДНУ следующую неподтверждённую команду, не открывая ворота.
   * Без этого оснастка структурно не умела развести две половины пути 2: ворота открывались только
   * ПОСЛЕ стопа, поэтому под-режим «стоп ПОЗЖЕ ack на `load`» был невоспроизводим, а замок обещал
   * больше, чем стерёг. Возвращает подтверждённую команду или null, если подтверждать нечего.
   */
  readonly ackOne: () => string | null
  /** То же, но ОТКАЗОМ (`ok:false`) — для проверки путей выхода по ошибке. */
  readonly failOne: (aError: string) => string | null
  /**
   * Событие `loaded` от движка — ОТДЕЛЬНО от подтверждений, потому что оно даёт сессии
   * ДЛИТЕЛЬНОСТЬ. Нужно там, где проверяется, что длительность пережила быстрый повторный Пуск;
   * остальные тесты его не зовут, чтобы не менять свои последовательности публикаций.
   */
  readonly emitLoaded: (aDurationSec: number) => void
  /**
   * GCY3.6 (замок L3): событие `loaded` С РАСПИСАНИЕМ — то, из которого сессия делает
   * `audio_schedule_loaded`. Отдельно от `emitLoaded`, чтобы не менять последовательности публикаций
   * тестов, которые его зовут. `aSchedule` — разобранный вид расписания (как его печатает движок).
   */
  readonly emitLoadedSchedule: (aFilePath: string, aSchedule: unknown) => void
  /**
   * Событие «расписание доиграло». Движок шлёт его сам, и оно уводит транспорт в `idle` — в том
   * числе когда наш новый `start` уже в трубе: stdout читается асинхронно, поэтому событие от
   * ПРЕДЫДУЩЕГО прогона может лежать непрочитанным, пока мы отправляем следующий запуск.
   */
  readonly emitPlaybackCompleted: () => void
  /** Движок умер САМ (не по нашей команде): разрешает `exited`, что будит watchExit. */
  readonly killProcess: () => void
  /**
   * Сколько раз ПРОДУКТОВЫЙ код звал `kill()` на процессе (SRK-D5, план
   * `MindWaveCore/docs/stop-refusal-kill`). Это ДЕЙСТВИТЕЛЬНОСТЬ для замка на F-0046: проверка
   * «процесс добит» обязана смотреть на сам процесс, а не на опубликованный статус — иначе она
   * зазеленела бы и от починки, которая просто пишет `idle`, не трогая движок.
   */
  readonly killCount: () => number
  readonly restore: () => void
}

export const installFakeEngine = (): FakeEngine => {
  const originalSpawn = Bun.spawn
  const commands: string[] = []
  const records: Record<string, unknown>[] = []
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let spawns = 0
  let killCalls = 0
  let ackGateOpen = false
  let ackedCount = 0
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  /** Убить ПОСЛЕДНИЙ порождённый процесс — этим пользуется `killProcess()` из оснастки. */
  let killLatest: ((aCode: number) => void) | null = null

  const flushAcks = (): void => {
    if (!ackGateOpen || controller === null) return
    while (ackedCount < commands.length) {
      const cmd = commands[ackedCount]
      ackedCount += 1
      controller.enqueue(encoder.encode(`${JSON.stringify({ event: "stdio_ack", cmd, ok: true })}\n`))
    }
  }

  const fakeSpawn = (): unknown => {
    spawns += 1
    // Процесс живёт, пока его не убьют: если бы он «умирал» сам, watchExit сбросил бы всё в idle и
    // замок позеленел бы по посторонней причине.
    let settleExited: (aCode: number) => void = () => undefined
    const exited = new Promise<number>((aResolve) => {
      settleExited = aResolve
    })
    // СМЕРТЬ ОДНОРАЗОВА И ПРИНАДЛЕЖИТ СВОЕМУ ПРОЦЕССУ. Резолвер держится ЗДЕСЬ, в замыкании одного
    // порождения, а не в общей переменной: сессия при перезапуске порождает второй процесс, и
    // общая переменная указывала бы уже на него — убийство первого гасило бы второй.
    const die = (aCode: number): void => {
      if (child.exitCode !== null) return
      child.exitCode = aCode
      settleExited(aCode)
    }
    const child = {
      exitCode: null as number | null,
      exited,
      // НАСТОЯЩЕЕ УБИЙСТВО (SRK-D5). Раньше здесь стояла пустышка `() => undefined`, и это было
      // безвредно ровно до тех пор, пока продуктовый код не начал звать `kill()` сам: на пустышке
      // процесс не умирал, `exited` не разрешалась, watchExit не просыпался — и замок на F-0046
      // проверял бы не починку, а собственную заглушку.
      kill: (): void => {
        killCalls += 1
        die(KILLED_EXIT_CODE)
      },
      stdin: {
        write: (aChunk: Uint8Array): number => {
          for (const line of decoder.decode(aChunk).split("\n")) {
            const trimmed = line.trim()
            if (trimmed === "") continue
            const record = JSON.parse(trimmed) as Record<string, unknown>
            records.push(record)
            commands.push(String(record.cmd))
          }
          flushAcks()
          return aChunk.byteLength
        },
      },
      stdout: new ReadableStream<Uint8Array>({
        start: (aController) => {
          controller = aController
        },
      }),
      stderr: new ReadableStream<Uint8Array>({ start: () => undefined }),
    }
    killLatest = die
    return child
  }

  Bun.spawn = fakeSpawn as unknown as typeof Bun.spawn

  return {
    commands: () => [...commands],
    records: () => records.map((aRecord) => ({ ...aRecord })),
    spawnCount: () => spawns,
    openAckGate: () => {
      ackGateOpen = true
      flushAcks()
    },
    closeAckGate: () => {
      ackGateOpen = false
    },
    ackOne: () => {
      if (controller === null || ackedCount >= commands.length) return null
      const cmd = commands[ackedCount]
      ackedCount += 1
      controller.enqueue(encoder.encode(`${JSON.stringify({ event: "stdio_ack", cmd, ok: true })}\n`))
      return cmd
    },
    failOne: (aError: string) => {
      if (controller === null || ackedCount >= commands.length) return null
      const cmd = commands[ackedCount]
      ackedCount += 1
      controller.enqueue(
        encoder.encode(`${JSON.stringify({ event: "stdio_ack", cmd, ok: false, error: aError })}\n`),
      )
      return cmd
    },
    emitLoaded: (aDurationSec: number) => {
      controller?.enqueue(
        encoder.encode(`${JSON.stringify({ event: "loaded", file: FIXTURE_A, duration: aDurationSec })}\n`),
      )
    },
    emitLoadedSchedule: (aFilePath: string, aSchedule: unknown) => {
      controller?.enqueue(
        encoder.encode(`${JSON.stringify({ event: "loaded", file: aFilePath, schedule: aSchedule })}\n`),
      )
    },
    emitPlaybackCompleted: () => {
      controller?.enqueue(encoder.encode(`${JSON.stringify({ event: "playback_completed" })}\n`))
    },
    killProcess: () => {
      killLatest?.(1)
    },
    killCount: () => killCalls,
    restore: () => {
      Bun.spawn = originalSpawn
    },
  }
}

export interface Harness {
  readonly session: GnauralSession
  readonly engine: FakeEngine
  /** Транспортные состояния в том порядке, в каком они опубликованы КЛИЕНТУ. */
  readonly published: () => string[]
  /**
   * ВСЕ события, ушедшие клиенту, а не только статусы: замку на F-0046 нужны `audio_error` и
   * `audio_exit`, по которым клиент гасит долг остановки и будит очередь локального запуска.
   */
  readonly events: () => AudioServerEvent[]
  /** filePath последнего опубликованного статуса. */
  readonly lastFilePath: () => string | undefined
  /**
   * durationSec последнего опубликованного статуса. Нужен из-за связи ВНИЗ ПО ЦЕПОЧКЕ: стор
   * GnauralCore на статусе `loading` без длительности обнуляет её
   * (`remoteDurationSec = event.durationSec ?? (transportState === 'loading' ? 0 : ...)`).
   * Быстрая ветка публикует `loading`, НЕ вызывая transitionToLoading, поэтому длительность
   * обязана уцелеть — иначе на повторном Пуске у пользователя схлопнется шкала.
   */
  readonly lastDurationSec: () => number | undefined
}

/**
 * Последний установленный фальшивый движок. Восстанавливать `Bun.spawn` ОБЯЗАН каждый тестовый
 * файл сам, своим `afterEach(restoreInstalledEngine)`: регистрировать хук здесь, в импортируемом
 * модуле, значило бы навязывать его молча и в том файле, который о нём не просил.
 */
let installedEngine: FakeEngine | null = null

export const restoreInstalledEngine = (): void => {
  installedEngine?.restore()
  installedEngine = null
}

export const makeHarness = (): Harness => {
  const engine = installFakeEngine()
  installedEngine = engine
  const published: string[] = []
  const events: AudioServerEvent[] = []
  let lastFilePath: string | undefined
  let lastDurationSec: number | undefined
  const session = createGnauralSession(import.meta.dir, {
    onEvent: (aEvent: AudioServerEvent) => {
      events.push(aEvent)
      if (aEvent.type === "audio_status") {
        published.push(aEvent.transportState)
        lastFilePath = aEvent.filePath
        lastDurationSec = aEvent.durationSec
      }
    },
  })

  return {
    session,
    engine,
    published: () => [...published],
    events: () => [...events],
    lastFilePath: () => lastFilePath,
    lastDurationSec: () => lastDurationSec,
  }
}

/**
 * Барьер «всё, что могло уйти в процесс, уже ушло» — БЕЗ фиксированной паузы.
 * Очередь записи в stdin строго FIFO, поэтому любая команда, поставленная в очередь раньше
 * часового, окажется в журнале раньше него. Дождались часового — значит увидели бы и `start`.
 */
export const awaitStdinBarrier = async (aHarness: Harness): Promise<void> => {
  aHarness.session.setVolume(0.25, 0.75)
  await waitFor(
    () => aHarness.engine.commands().includes("set_volume"),
    "команда-часовой set_volume дошла до процесса",
  )
}

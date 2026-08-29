// ЗАМОК (SSW1.2/SSW2.2, план MindWaveCore/docs/stop-in-start-window) — находка F-0042:
// СТОП, ПОПАВШИЙ В ОКНО СТАРТА, ОБЯЗАН ОТМЕНИТЬ СТАРТ.
//
// ЧТО СТЕРЕЖЁТСЯ. Между «нажали Пуск» и «движок заиграл» проходит около 280 мс (замерено на
// настоящем Gnaural.exe: load ack 76..99 мс + start ack 181..207 мс). Стоп, пришедший в это окно,
// раньше проглатывался: клиенту публиковалось `idle`, а движок всё равно доезжал до `playing`.
//
// ЧЕТЫРЕ РАЗНЫХ ПУТИ, И ЗАМОК ДЕРЖИТ КАЖДЫЙ ОТДЕЛЬНО (замерено пробами и живой проверкой, а не
// выведено чтением). Отдельно — потому что закрыты они разными правками, и отключение каждой
// красит свой набор тестов (проверено отключением по одному; см. «МУТАЦИИ» ниже).
// Находка переоткрывалась ТРИЖДЫ, и всякий раз потому, что заплатка закрывала часть точек, а не
// все: сначала чинили только раннюю ветку, потом только половину окна загрузки, потом забыли
// быстрый старт. Отсюда и `sendStartCommand` — ОДНО место отправки `start` вместо трёх.
//   ПУТЬ 1 — «процесса ещё нет». stop() уходит по ранней ветке `childProcess === null`: ставит
//     `idle`, публикует статус и ВОЗВРАЩАЕТСЯ, не трогая очередь `startQueue`. Окно узкое:
//     `ensureProcess()` не содержит ни одного `await` (Bun.spawn синхронный), поэтому
//     `childProcess` перестаёт быть null уже через ОДНУ микрозадачу. Достижимо практически только
//     из того же тика, что и start().
//   ПУТЬ 2 — «процесс есть, идёт загрузка». Это ШИРОКИЙ путь, те самые ~280 мс, и именно в него
//     попадает живой жест владельца (Пуск и Стоп — два разных сообщения вебсокета). Ack движка на
//     `load` приходит за 76..99 мс и делит окно НАДВОЕ. Это не придирка: половины отличаются и
//     механизмом, и тем, что вообще можно починить, поэтому у каждой свой тест.
//     ПУТЬ 2А — стоп РАНЬШЕ ack на `load` (первые ~80 мс). В трубе движка `load, stop`. stop()
//       идёт по второй ветке и шлёт `stop`, но охранник `handleAck`
//       (`cmd === "load" && transportState === "stopping"`) не срабатывал, потому что stop() не
//       переводил транспорт в `stopping`. Ack на `load` проходил, видел
//       `pendingStartAfterLoad === true` и слал `start` → `playing`, причём НАВСЕГДА: `stop` в
//       трубе стоял РАНЬШЕ этого `start`, гасить было уже нечего. Здесь чинится и звук.
//     ПУТЬ 2Б — стоп ПОЗЖЕ ack на `load` (≥ ~80 мс). В трубе движка `load, start, stop`. Отменять
//       из TS нечего: `start` уже у движка. Дефект здесь ДРУГОЙ — ЛОЖЬ КЛИЕНТУ: ack на тот
//       отправленный `start` объявлял `playing` уже ПОСЛЕ принятого стопа («нажал Стоп, а
//       написано Играет»). Чинится симметричным охранником в `case "start"`.
//       ЧЕСТНО: короткий звук (порядка ack на `stop`) здесь остаётся и гаснет сам — замок стережёт
//       публикацию, а не тишину, и его проверка (а) намеренно зелена по обе стороны починки.
//   ПУТЬ 3 — «идёт штатный перезапуск». Найден пробой уже НА ПОЧИНЕННОМ дереве: ни поколение, ни
//     ветка пути 2 сюда не достают. Перезапуск (start другого файла поверх играющего; resume
//     файла, изменившегося на диске) взводит `pendingRestartRequest` и ждёт ack на СВОЙ `stop`, а
//     тот обработчик уходит в transitionToLoading -> load -> start -> playing.
//   ПУТЬ 4 (D-1) — «файл УЖЕ ЗАГРУЖЕН, быстрый старт». Найден ЖИВОЙ проверкой (агент D) уже после
//     починки путей 1..3, подтверждён ~200 мс на экране. Достижимость бытовая: это обычное
//     повторное нажатие Пуска по тому же файлу — `case "stop"` не чистит `loadedFilePath`, так что
//     расписание у движка остаётся. `canStartLoadedFileDirectly` шлёт `{cmd:"start"}` НАПРЯМУЮ,
//     минуя transitionToLoading: транспорт остаётся `idle`, а `pendingStartAfterLoad` тут же
//     снят — поэтому условие ветки пути 2 ложно ПО ОБОИМ членам, `stopping` не выставляется, и
//     охранник пути 2Б не срабатывает. Ack на уже отправленный `start` объявлял `playing` через
//     60..220 мс ПОСЛЕ Стопа. Чинится ШТАМПОМ ПОКОЛЕНИЯ, не зависящим от transportState, и —
//     по решению владельца — публикацией `loading` в самой быстрой ветке (см. ниже).
//   ПУТЬ 5 (D-2) — «окно у ВЫЗЫВАЮЩЕГО, ДО вызова start()». Обработчики вебсокета делают `await`
//     перед `audioSession.start()`, поэтому снимок поколения брался уже ПОСЛЕ стопа: все сверки
//     проходили, отменять было нечего. Замер: клиенту публиковалось `idle`, движку `stop` не
//     уходил вовсе, и сессия сама уходила в `loading`. Окно обычно доли миллисекунды, но одна
//     подключённая недоступная сетевая буква даёт SMB-таймаут — замерено 4912 мс, — и палец в него
//     попадает. Чинится КОНТРАКТОМ `beginStart()` + третьим доводом `start(..., token)`: снимок
//     переносится к вызывающему, до его первого `await`. Сам замок на окно живёт у вызывающего
//     (MindWaveCore); здесь стережётся ДОГОВОР — токен, стоп, и движку не ушло ничего.
//
// ВИДИМОЕ ИЗМЕНЕНИЕ (решение владельца 2026-08-25). Быстрая ветка теперь публикует `loading`, и
// счастливый путь повторного Пуска стал `idle → loading → playing` вместо `idle → playing`. Ради
// этого всё и делалось: при `idle` у клиента `canStop` ложен, кнопка показывает «Старт», и
// остановить уже начатый запуск нечем. По цепочке отсюда следует ещё три вещи, и все три закреплены
// тестами: (1) стоп в этом окне теперь попадает в ветку пути 2 и выставляет `stopping` — значит
// путь 4 закрывается ВТОРЫМ механизмом вдобавок к штампу; (2) Пуск ДРУГОГО файла в этом окне
// уходит в ветку штатного перезапуска, чем закрывается щель «playing по брошенному файлу»;
// (3) `load` движку слать НЕЛЬЗЯ и transitionToLoading звать нельзя — он обнуляет durationSec, а
// стор на статусе `loading` без длительности схлопывает шкалу в 0.
//
// МУТАЦИИ — каждый охранник убиваем, и известно ЧЕМ (иначе он недоказуем):
//   * снять штамп поколения в `case "start"` → краснеет СЛУЧАЙ, КОТОРЫЙ ДЕРЖИТ ТОЛЬКО ШТАМП;
//   * снять охранник `stopping` в `case "start"` → краснеют ПЕРЕЗАПУСК ПОВЕРХ ЗАГРУЖАЮЩЕГОСЯ и
//     ЩЕЛЬ ИЗ ЗАДАЧИ 3 — там stop() не зовут вовсе, поколение не растёт, `stopping` взводит сам
//     перезапуск, и штамп бессилен;
//   * снять публикацию `loading` в быстрой ветке → краснеют счастливый путь, «нет залипшего
//     stopping», щель из задачи 3 и случай со штампом;
//   * сделать её ЧЕРЕЗ `transitionToLoading` (соблазнительно и НЕВЕРНО) → краснеет счастливый путь
//     на «второго `load` быть не должно»;
//   * игнорировать `aStartToken` → краснеют оба теста пути 5;
//   * «забыть» штамп в одном из трёх мест отправки → не краснеет ничто, и это ПРАВИЛЬНО: тот путь
//     идёт через `loading`, его ловит вторая линия. Проверено, а не предположено.
// ИСТОРИЯ ЭТОГО БЛОКА стоит того, чтобы её знать: после публикации `loading` штамп ОДИН РАЗ УЖЕ
// становился неубиваемым — ни один тест его не проверял. Вместо того чтобы объявить его лишним,
// найден случай, где второй механизм бессилен (`playback_completed` уводит транспорт из `loading`
// в `idle`, и выставлять `stopping` стопу уже не из чего), и на него написан тест.
//
// ПОЧЕМУ ЮНИТ, А НЕ СЦЕНАРИЙ UI (SSW-D1). Окно измеряется сотнями миллисекунд; сценарий с живым
// движком попадал бы в него случайно и мерцал — то есть родил бы ровно ту беду, из-за которой
// находку и нашли. Здесь подменён РОВНО ОДИН шов — `Bun.spawn`, — а сам класс сессии настоящий, и
// момент подтверждения команд движком задаётся тестом детерминированно (ворота `openAckGate`).
//
// ПРОВЕРЯЮТСЯ ДВА УТВЕРЖДЕНИЯ РАЗДЕЛЬНО (SSW-D5), из ДВУХ РАЗНЫХ источников:
//   (а) ДЕЙСТВИТЕЛЬНОСТЬ — по командам, фактически записанным в stdin процесса: `start` не ушёл.
//   (б) ПУБЛИКАЦИЯ — по событиям `audio_status`, ушедшим клиенту: `playing` не публиковался.
// Если проверять только (б), зазеленеет починка, которая просто перестала публиковать статус, не
// остановив звук. Разделение не декоративное — оно РАЗНО СРАБАТЫВАЕТ: на пути 2А красным был (а),
// на пути 2Б — только (б), и это ровно та разница, из-за которой у половин разные починки.
//
// ПОЧЕМУ ЗАМОК НЕ МОЖЕТ ПОЗЕЛЕНЕТЬ ПО ПОСТОРОННЕЙ ПРИЧИНЕ. «Движок не дошёл до playing» бывает
// истинным и по вине теста: нет файла, путь вне разрешённых корней, фикстура не читается. Поэтому:
//   * первым в файле стоит КОНТРОЛЬ: без стопа тот же самый вызов доводит движок до `playing` и
//     шлёт `load`+`start` — то есть оснастка исправна;
//   * замки путей 2 и 4 ТРЕБУЮТ, чтобы нужная команда УШЛА в процесс ДО стопа (`expect` ПЕРЕД
//     действием) — то есть доказывают, что запуск действительно был в полёте, а не отвалился
//     раньше. Замок пути 4 вдобавок требует, чтобы четвёртой командой ушёл `start`, а НЕ `load`:
//     иначе тест шёл бы медленной веткой и стерёг бы не тот механизм;
//   * ожидание — всегда по УСЛОВИЮ, фиксированных пауз нет (правило 5 QA-контура: фиксированная
//     пауза уже родила ложную находку F-0001). Барьером служит команда-часовой `set_volume`:
//     очередь записи в stdin строго FIFO, поэтому если бы `start` был поставлен в очередь, он
//     оказался бы в журнале РАНЬШЕ часового.
//
// ПОЧЕМУ ПОКОЛЕНИЕ, А НЕ ФЛАГ (SSW-D2) — стережёт тест «следующий старт после отменённого».
// Булев «отменено» переживает ровно одну гонку и ломается на втором старте подряд.
//
// ЧТО НЕЛЬЗЯ СЛОМАТЬ ПОЧИНКОЙ (SSW-D3) — стережёт тест «штатный перезапуск». `runStart` читает
// `transportState` ДО `await` НАМЕРЕННО: на этом значении стоит ветка перезапуска
// (`pendingRestartRequest`). Правка «перечитать состояние после await и выйти на idle» её обнулит.
//
// КРАСНЫЙ ДО ПОЧИНКИ (настоящие прогоны; на нетронутом HEAD полный замок даёт 5 fail / 2 pass):
//   путь 1  — в процесс ушли [load, start], клиенту [idle, idle, loading, playing];
//   путь 2А — в процесс ушли [load, stop, start], клиенту [idle, loading, loading, idle, playing];
//   путь 2Б — в процесс ушли [load, start, stop], клиенту [idle, loading, stopping, playing, idle]
//             (краснеет ТОЛЬКО проверка (б); проверка (а) зелена и на сломанном коде — так и надо);
//   путь 3  — в процесс ушли [load, start, stop, stop, load, start],
//             клиенту [idle, loading, playing, stopping, stopping, loading, idle, playing];
//   путь 4  — в процесс ушли [load, start, stop, start, stop], клиенту по второму запуску
//             [idle, playing, idle] — «нажал Стоп, и через 60..220 мс написано Играет».
// Зелёными на HEAD остаются сторожа «ничего не сломано»: КОНТРОЛЬ оснастки, SSW-D3, счастливый
// путь быстрого старта и «нет залипшего stopping».
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { createGnauralSession, type GnauralSession } from "./gnaural-session"
import type { AudioServerEvent } from "./protocol"

const EXAMPLES_ROOT = resolve(import.meta.dir, "../examples")
const FIXTURE_A = resolve(EXAMPLES_ROOT, "circle/circle.gnaural")
const FIXTURE_B = resolve(EXAMPLES_ROOT, "hypnosis/hypnosis.gnaural")

/** Предел ожидания условия. Это граница ОТКАЗА, а не пауза: успех наступает раньше. */
const WAIT_LIMIT_MS = 5000

const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

const waitFor = async (aPredicate: () => boolean, aWhat: string): Promise<void> => {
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
interface FakeEngine {
  /** Имена команд в том порядке, в каком они ФАКТИЧЕСКИ записаны в процесс. */
  readonly commands: () => string[]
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
   * Событие «расписание доиграло». Движок шлёт его сам, и оно уводит транспорт в `idle` — в том
   * числе когда наш новый `start` уже в трубе: stdout читается асинхронно, поэтому событие от
   * ПРЕДЫДУЩЕГО прогона может лежать непрочитанным, пока мы отправляем следующий запуск.
   */
  readonly emitPlaybackCompleted: () => void
  /** Движок умер: разрешает `exited`, что будит watchExit. */
  readonly killProcess: () => void
  readonly restore: () => void
}

const installFakeEngine = (): FakeEngine => {
  const originalSpawn = Bun.spawn
  const commands: string[] = []
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let spawns = 0
  let ackGateOpen = false
  let ackedCount = 0
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let resolveExited: ((aCode: number) => void) | null = null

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
    return {
      exitCode: null,
      // Процесс живёт, пока тест сам его не убьёт: если бы он «умирал» сам, watchExit сбросил бы
      // всё в idle и замок позеленел бы по посторонней причине.
      exited: new Promise<number>((aResolve) => {
        resolveExited = aResolve
      }),
      kill: () => undefined,
      stdin: {
        write: (aChunk: Uint8Array): number => {
          for (const line of decoder.decode(aChunk).split("\n")) {
            const trimmed = line.trim()
            if (trimmed === "") continue
            commands.push(String((JSON.parse(trimmed) as { cmd?: unknown }).cmd))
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
  }

  Bun.spawn = fakeSpawn as unknown as typeof Bun.spawn

  return {
    commands: () => [...commands],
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
    emitPlaybackCompleted: () => {
      controller?.enqueue(encoder.encode(`${JSON.stringify({ event: "playback_completed" })}\n`))
    },
    killProcess: () => {
      resolveExited?.(1)
    },
    restore: () => {
      Bun.spawn = originalSpawn
    },
  }
}

interface Harness {
  readonly session: GnauralSession
  readonly engine: FakeEngine
  /** Транспортные состояния в том порядке, в каком они опубликованы КЛИЕНТУ. */
  readonly published: () => string[]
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

let installed: FakeEngine | null = null
afterEach(() => {
  installed?.restore()
  installed = null
})

const makeHarness = (): Harness => {
  const engine = installFakeEngine()
  installed = engine
  const published: string[] = []
  let lastFilePath: string | undefined
  let lastDurationSec: number | undefined
  const session = createGnauralSession(import.meta.dir, {
    onEvent: (aEvent: AudioServerEvent) => {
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
    lastFilePath: () => lastFilePath,
    lastDurationSec: () => lastDurationSec,
  }
}

/**
 * Барьер «всё, что могло уйти в процесс, уже ушло» — БЕЗ фиксированной паузы.
 * Очередь записи в stdin строго FIFO, поэтому любая команда, поставленная в очередь раньше
 * часового, окажется в журнале раньше него. Дождались часового — значит увидели бы и `start`.
 */
const awaitStdinBarrier = async (aHarness: Harness): Promise<void> => {
  aHarness.session.setVolume(0.25, 0.75)
  await waitFor(
    () => aHarness.engine.commands().includes("set_volume"),
    "команда-часовой set_volume дошла до процесса",
  )
}

describe("QA-I48 / F-0042: стоп в окне старта отменяет старт", () => {
  test("ОСНАСТКА ИСПРАВНА (контроль): без стопа тот же вызов доводит движок до playing", async () => {
    // Без этого контроля любая зелень ниже ничего не стоит: «не дошёл до playing» бывает истинным
    // и потому, что фикстуры нет или корень не разрешён.
    expect(existsSync(FIXTURE_A)).toBe(true)
    expect(existsSync(FIXTURE_B)).toBe(true)

    const harness = makeHarness()
    harness.engine.openAckGate()

    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => harness.published().includes("playing"), "движок дошёл до playing")

    expect(harness.engine.spawnCount()).toBe(1)
    expect(harness.engine.commands()).toEqual(["load", "start"])
    expect(harness.published().at(-1)).toBe("playing")
  })

  test("ПУТЬ 1 (процесса ещё нет): стоп в том же тике отменяет поставленный в очередь старт", async () => {
    const harness = makeHarness()
    harness.engine.openAckGate()

    const started = harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    // Тот же тик: runStart ещё не начинался (он поставлен в очередь), childProcess === null,
    // stop() уходит по ранней ветке.
    harness.session.stop()
    await started

    // Барьер БЕЗ паузы: промис start() разрешается только когда runStart отработал целиком, а
    // `load` уходит в процесс последним синхронным действием runStart (transitionToLoading).
    const commandsAfterStart = harness.engine.commands()
    if (commandsAfterStart.length > 0) {
      await sleep(200)
      throw new Error(
        "СТОП ПРОГЛОЧЕН (путь 1): очередь startQueue не отменена. " +
          `В процесс ушло: [${harness.engine.commands().join(", ")}]; ` +
          `клиенту опубликовано: [${harness.published().join(", ")}]. ` +
          "Клиенту сказали idle, а движок доехал до playing.",
      )
    }

    // (а) ДЕЙСТВИТЕЛЬНОСТЬ: в процесс не ушло ничего, чем можно было бы заиграть.
    expect(commandsAfterStart).not.toContain("load")
    expect(commandsAfterStart).not.toContain("start")
    // (б) ПУБЛИКАЦИЯ совпала с действительностью.
    expect(harness.published()).not.toContain("playing")
    expect(harness.published().at(-1)).toBe("idle")
  })

  test("ПУТЬ 2А (стоп РАНЬШЕ ack на load, ~0..79 мс): start в движок не уходит вовсе", async () => {
    const harness = makeHarness()

    const started = harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await started

    // ДО ДЕЙСТВИЯ ожидаемое состояние ЛОЖНО, и это показано явно: запуск РЕАЛЬНО в полёте —
    // `load` уже в процессе, транспорт опубликован как `loading`. Если бы файла не было или
    // корень был не разрешён, здесь бы и упало, а не «позеленело само».
    // Ворота подтверждений ЗАКРЫТЫ — это и есть определение под-режима А: движок ещё «думает» над
    // `load`, ack не пришёл, и потому `start` в трубе ещё нет.
    expect(harness.engine.commands()).toEqual(["load"])
    expect(harness.published().at(-1)).toBe("loading")

    const publishedBeforeStop = harness.published().length
    harness.session.stop()
    await waitFor(() => harness.engine.commands().includes("stop"), "команда stop дошла до процесса")

    // Только теперь движок подтверждает: сначала `load`, следом `stop` — тот самый порядок, в
    // котором раньше между ними успевал проскочить `start`.
    harness.engine.openAckGate()
    await waitFor(
      () => harness.published().slice(publishedBeforeStop).includes("idle"),
      "ack на stop обработан (транспорт опубликован как idle)",
    )
    // handleAck обрабатывает строки stdout строго по очереди, поэтому ack на `load` уже разобран:
    // если бы он поставил `start` в очередь записи, часовой ниже это покажет.
    await awaitStdinBarrier(harness)

    const commands = harness.engine.commands()
    if (commands.includes("start")) {
      await sleep(200)
      throw new Error(
        "СТОП ПРОГЛОЧЕН (путь 2А): ack на load всё равно послал start. " +
          `В процесс ушло: [${harness.engine.commands().join(", ")}]; ` +
          `клиенту опубликовано: [${harness.published().join(", ")}].`,
      )
    }

    // (а) ДЕЙСТВИТЕЛЬНОСТЬ: `start` в движок не ушёл ни разу — звука не будет вовсе.
    expect(commands).not.toContain("start")
    // (б) ПУБЛИКАЦИЯ: клиенту `playing` не показывали, и последнее слово — idle.
    expect(harness.published()).not.toContain("playing")
    expect(harness.published().at(-1)).toBe("idle")
  })

  test("ПУТЬ 2Б (стоп ПОЗЖЕ ack на load, ≥ ~80 мс): клиенту не объявляют playing после стопа", async () => {
    // ВТОРАЯ ПОЛОВИНА пути 2, которую первая версия оснастки выдать НЕ МОГЛА: там ворота
    // подтверждений открывались только ПОСЛЕ стопа, поэтому ack на `load` физически не мог прийти
    // раньше стопа. Настоящий движок подтверждает `load` за 76..99 мс — то есть живой жест
    // попадает в ЭТУ половину всякий раз, когда пользователь замешкался хоть на десятую секунды.
    //
    // ЧЕМ ЭТА ПОЛОВИНА ОТЛИЧАЕТСЯ ПО СУЩЕСТВУ. Здесь `start` УЖЕ УШЁЛ в движок до стопа, и отменить
    // его из TS нечем: `stop` встаёт в трубу сразу за ним. Поэтому предмет замка тут — НЕ звук
    // (короткий звук неизбежен), а ЛОЖЬ КЛИЕНТУ: ack на `start` объявлял `playing` уже после того,
    // как стоп был принят. Разделение SSW-D5 здесь и показывает разницу: (а) остаётся зелёным и на
    // сломанном коде, красным становится (б).
    const harness = makeHarness()

    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    expect(harness.engine.commands()).toEqual(["load"])

    // Движок подтверждает РОВНО `load` (ворота остаются закрытыми) — сессия в ответ шлёт `start`.
    expect(harness.engine.ackOne()).toBe("load")
    await waitFor(
      () => harness.engine.commands().includes("start"),
      "сессия послала start в ответ на ack про load",
    )

    // ДО ДЕЙСТВИЯ ожидаемое состояние ЛОЖНО, показано явно и с ДВУХ сторон: `start` уже в трубе
    // движка (действительность), но `playing` клиенту ещё не объявляли и транспорт — `loading`
    // (публикация). Значит зелень ниже не может достаться «просто так».
    expect(harness.engine.commands()).toEqual(["load", "start"])
    expect(harness.published()).not.toContain("playing")
    expect(harness.published().at(-1)).toBe("loading")

    const publishedBeforeStop = harness.published().length
    harness.session.stop()
    await waitFor(() => harness.engine.commands().includes("stop"), "команда stop дошла до процесса")

    // Теперь движок подтверждает остальное в том же порядке, в каком получил: сначала `start`
    // (он был в трубе раньше), следом `stop`.
    harness.engine.openAckGate()
    await waitFor(
      () => harness.published().slice(publishedBeforeStop).includes("idle"),
      "ack на stop обработан (транспорт опубликован как idle)",
    )
    await awaitStdinBarrier(harness)

    const publishedAfterStop = harness.published().slice(publishedBeforeStop)
    if (publishedAfterStop.includes("playing")) {
      await sleep(200)
      throw new Error(
        "СТОП ПРОГЛОЧЕН (путь 2Б): после принятого стопа ack на start всё равно объявил playing. " +
          `Клиенту после стопа опубликовано: [${publishedAfterStop.join(", ")}]; ` +
          `всего: [${harness.published().join(", ")}]; ` +
          `в процесс ушло: [${harness.engine.commands().join(", ")}]. ` +
          "На экране это «нажал Стоп — и написано Играет».",
      )
    }

    // (б) ПУБЛИКАЦИЯ — предмет этого замка: после стопа клиенту `playing` не объявляли ни разу,
    // и последнее слово — idle.
    expect(publishedAfterStop).not.toContain("playing")
    expect(harness.published().at(-1)).toBe("idle")
    // (а) ДЕЙСТВИТЕЛЬНОСТЬ: НОВЫХ команд запуска после стопа в движок не уходило. Ровно один
    // `start` за весь опыт — тот, что ушёл ДО стопа и неотменяем; см. честную оговорку выше.
    expect(harness.engine.commands().filter((aCommand) => aCommand === "start")).toHaveLength(1)
    expect(harness.engine.commands().slice(harness.engine.commands().indexOf("stop"))).not.toContain("start")
  })

  test("ПУТЬ 3 (идёт штатный перезапуск): стоп снимает отложенный перезапуск", async () => {
    // Найден уже на починенном дереве: поколение и ветка `loading` сюда не достают. Перезапуск
    // взвёл pendingRestartRequest и ждёт ack на свой `stop`, а тот обработчик уходит в
    // transitionToLoading -> load -> start -> playing. Симптом для владельца тот же самый.
    const harness = makeHarness()
    harness.engine.openAckGate()

    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => harness.published().includes("playing"), "первый файл заиграл")

    // Ворота закрываем, чтобы поймать окно `stopping` + pendingRestartRequest: ack на `stop`
    // перезапуска ещё не пришёл, значит transitionToLoading второго файла ещё не случился.
    harness.engine.closeAckGate()
    await harness.session.start(FIXTURE_B, [EXAMPLES_ROOT])

    // ДО ДЕЙСТВИЯ ожидаемое состояние ЛОЖНО: перезапуск РЕАЛЬНО в полёте — транспорт `stopping`,
    // `stop` перезапуска ушёл в процесс, и его подтверждение ещё не разобрано.
    expect(harness.engine.commands()).toEqual(["load", "start", "stop"])
    expect(harness.published().at(-1)).toBe("stopping")

    const publishedBeforeStop = harness.published().length
    harness.session.stop()
    harness.engine.openAckGate()
    await waitFor(
      () => harness.published().slice(publishedBeforeStop).includes("idle"),
      "ack на stop обработан (транспорт опубликован как idle)",
    )
    await awaitStdinBarrier(harness)

    // Первые три команды — доигравший первый файл и `stop` самого перезапуска; предмет проверки
    // всё, что ушло ПОСЛЕ них.
    const commandsAfterStop = harness.engine.commands().slice(3)
    if (commandsAfterStop.includes("load") || commandsAfterStop.includes("start")) {
      await sleep(200)
      throw new Error(
        "СТОП ПРОГЛОЧЕН (путь 3): отложенный перезапуск отработал поверх стопа. " +
          `В процесс ушло: [${harness.engine.commands().join(", ")}]; ` +
          `клиенту опубликовано: [${harness.published().join(", ")}].`,
      )
    }

    // (а) ДЕЙСТВИТЕЛЬНОСТЬ: после стопа движок не получал ни новой загрузки, ни запуска.
    expect(commandsAfterStop).not.toContain("load")
    expect(commandsAfterStop).not.toContain("start")
    // (б) ПУБЛИКАЦИЯ: после стопа клиенту `playing` не показывали, последнее слово — idle.
    expect(harness.published().slice(publishedBeforeStop)).not.toContain("playing")
    expect(harness.published().at(-1)).toBe("idle")
  })

  /**
   * Довести сессию до состояния «файл загружен, воспроизведение остановлено» — того самого, из
   * которого следующий Пуск идёт БЫСТРОЙ веткой. `case "stop"` намеренно НЕ чистит
   * `loadedFilePath`/`loadedFileMtimeMs`, поэтому расписание у движка остаётся.
   */
  const playThenStop = async (aHarness: Harness): Promise<void> => {
    await aHarness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => aHarness.published().includes("playing"), "первый запуск дошёл до playing")
    aHarness.session.stop()
    await waitFor(() => aHarness.published().at(-1) === "idle", "первый запуск остановлен")
  }

  test("ПУТЬ 4 / D-1 (файл уже загружен, быстрый старт): стоп между отправкой start и его ack", async () => {
    // ЧЕТВЁРТЫЙ под-путь того же дефекта, найденный живой проверкой (агент D) уже ПОСЛЕ починки
    // путей 1..3. Достижимость бытовая: это обычное повторное нажатие Пуска по тому же файлу.
    //
    // ПОЧЕМУ ПРЕЖНИЕ ЗАПЛАТКИ СЮДА НЕ ДОСТАЮТ. `canStartLoadedFileDirectly` шлёт `{cmd:"start"}`
    // НАПРЯМУЮ: `transitionToLoading` не зовётся, значит транспорт остаётся `idle`, а
    // `pendingStartAfterLoad` тут же выставлен в false. Условие ветки пути 2
    // (`loading || pendingStartAfterLoad`) ложно ПО ОБОИМ членам, транспорт в `stopping` не
    // переводится — и охранник в `case "start"` не срабатывает.
    const harness = makeHarness()
    harness.engine.openAckGate()
    await playThenStop(harness)

    // Всё, что опубликовано дальше, относится ко ВТОРОМУ запуску.
    const publishedAfterFirstStop = harness.published().length

    // Ворота закрываем: движок «ещё думает» над `start`, ack не пришёл — это и есть окно D-1.
    harness.engine.closeAckGate()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])

    // ДОКАЗАТЕЛЬСТВО, ЧТО МЫ ИМЕННО В БЫСТРОЙ ВЕТКЕ: четвёртой командой ушёл `start`, а НЕ `load`.
    // Если бы файл считался незагруженным, тест шёл бы медленным путём и стерёг бы не то.
    expect(harness.engine.commands()).toEqual(["load", "start", "stop", "start"])
    // ДО ДЕЙСТВИЯ ожидаемое состояние ЛОЖНО с ДВУХ сторон (SSW-D5):
    //   действительность — `start` уже у движка (последняя команда выше);
    //   публикация — после остановки клиенту `playing` ещё не объявляли.
    expect(harness.published().slice(publishedAfterFirstStop)).not.toContain("playing")

    harness.session.stop()
    await waitFor(
      () => harness.engine.commands().slice(3).includes("stop"),
      "второй stop дошёл до процесса",
    )

    // Движок подтверждает в порядке получения: сначала `start` (он был в трубе раньше), потом `stop`.
    harness.engine.openAckGate()
    await waitFor(
      () => harness.published().slice(publishedAfterFirstStop).includes("idle"),
      "ack на второй stop обработан (транспорт опубликован как idle)",
    )
    await awaitStdinBarrier(harness)

    const publishedForSecondRun = harness.published().slice(publishedAfterFirstStop)
    if (publishedForSecondRun.includes("playing")) {
      await sleep(200)
      throw new Error(
        "СТОП ПРОГЛОЧЕН (путь 4 / D-1): быстрый старт уже загруженного файла оставляет транспорт " +
          "в idle, поэтому ack на start объявляет playing уже ПОСЛЕ принятого стопа. " +
          `Клиенту по второму запуску опубликовано: [${publishedForSecondRun.join(", ")}]; ` +
          `всего: [${harness.published().join(", ")}]; ` +
          `в процесс ушло: [${harness.engine.commands().join(", ")}]. ` +
          "На экране это «нажал Стоп — и через 60..220 мс написано Играет».",
      )
    }

    // (б) ПУБЛИКАЦИЯ: после стопа клиенту `playing` не объявляли, последнее слово — idle.
    expect(publishedForSecondRun).not.toContain("playing")
    expect(harness.published().at(-1)).toBe("idle")
    // (а) ДЕЙСТВИТЕЛЬНОСТЬ: новых команд запуска после стопа не уходило. Ровно два `start` за весь
    // опыт — оба ДО своих стопов; тот, что уже у движка, из TS неотменяем (см. честную оговорку
    // про путь 2Б в шапке — здесь ровно та же граница).
    expect(harness.engine.commands().filter((aCommand) => aCommand === "start")).toHaveLength(2)
    expect(harness.engine.commands().slice(4)).not.toContain("start")
  })

  test("СЧАСТЛИВЫЙ ПУТЬ быстрого старта: повторный Пуск того же файла не загружает его заново", async () => {
    // Сторож «счастливый путь не задет». Починку пути 4 можно было сделать переводом быстрой ветки
    // в `loading` — и тогда клиент увидел бы на повторном Пуске лишний `loading`, которого раньше
    // не было. Выбран штамп поколения именно потому, что он НИЧЕГО не меняет на счастливом пути;
    // этот тест закрепляет, что так и осталось: ни лишнего состояния клиенту, ни второй загрузки
    // в движок. Если кто-то позже перепишет починку через состояние — тест это покажет.
    const harness = makeHarness()
    harness.engine.openAckGate()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    // Даём движку сообщить ДЛИТЕЛЬНОСТЬ — иначе проверка про неё ниже была бы пустой: undefined
    // «уцелел» бы сам собой.
    harness.engine.emitLoaded(600)
    await waitFor(() => harness.lastDurationSec() === 600, "движок сообщил длительность")
    await waitFor(() => harness.published().includes("playing"), "первый запуск дошёл до playing")
    harness.session.stop()
    await waitFor(() => harness.published().at(-1) === "idle", "первый запуск остановлен")

    const publishedAfterFirstStop = harness.published().length
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(
      () => harness.published().slice(publishedAfterFirstStop).includes("playing"),
      "повторный запуск дошёл до playing",
    )
    await awaitStdinBarrier(harness)

    // Заново НЕ загружали: второй `load` в движок не уходил. Это главное ограничение задачи 2 —
    // `loading` здесь ТОЛЬКО состояние транспорта, команду `load` слать нельзя.
    expect(harness.engine.commands().filter((aCommand) => aCommand === "load")).toHaveLength(1)
    expect(harness.engine.commands().slice(0, 4)).toEqual(["load", "start", "stop", "start"])
    // ВИДИМОЕ ИЗМЕНЕНИЕ (решение владельца): было ["playing"], стало ["loading", "playing"] —
    // ради этого `loading` всё и делается: при нём canStop истинен и кнопка не показывает «Старт».
    expect(harness.published().slice(publishedAfterFirstStop)).toEqual(["loading", "playing"])
    // И ДЛИТЕЛЬНОСТЬ ОБЯЗАНА УЦЕЛЕТЬ. Если бы починка звала transitionToLoading целиком, она
    // обнулила бы durationSec, а стор на статусе `loading` без длительности схлопывает шкалу в 0.
    expect(harness.lastDurationSec()).toBe(600)
  })

  test("ПЕРЕЗАПУСК поверх ЗАГРУЖАЮЩЕГОСЯ файла: ack старого start не объявляет playing посреди stopping", async () => {
    // Случай, который штамп поколения НЕ ловит: стопа от пользователя нет вовсе, поколение не
    // растёт, штамп совпадает. Перезапуск взводит `stopping` сам, и подтверждение уже отправленного
    // `start` по БРОШЕННОМУ файлу пришло бы посреди него. Это и есть работа второй линии охраны
    // (`transportState === "stopping"`) — без неё она была бы неубиваемой мутацией, то есть
    // недоказуемой.
    const harness = makeHarness()

    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    expect(harness.engine.ackOne()).toBe("load")
    await waitFor(() => harness.engine.commands().includes("start"), "start по файлу A ушёл в движок")

    // Пуск ДРУГОГО файла, пока A ещё не подтвердил старт: ветка штатного перезапуска.
    await harness.session.start(FIXTURE_B, [EXAMPLES_ROOT])
    // ДО ДЕЙСТВИЯ ожидаемое ЛОЖНО: транспорт `stopping`, `start` по A висит неподтверждённым,
    // и `playing` ещё не объявляли ни разу.
    expect(harness.engine.commands()).toEqual(["load", "start", "stop"])
    expect(harness.published().at(-1)).toBe("stopping")
    expect(harness.published()).not.toContain("playing")

    const publishedAfterRestartBegan = harness.published().length
    // Движок подтверждает БРОШЕННЫЙ старт по A — вот он, опасный ack.
    expect(harness.engine.ackOne()).toBe("start")
    // Дальше перезапуск идёт своим чередом: ack на stop, загрузка B, старт B.
    harness.engine.openAckGate()
    await waitFor(
      () => harness.published().slice(publishedAfterRestartBegan).includes("playing"),
      "B заиграл после перезапуска",
    )
    await awaitStdinBarrier(harness)

    // Ровно один переход в playing — по B. Промежуточного «playing по A» не было.
    expect(harness.published().slice(publishedAfterRestartBegan)).toEqual(["loading", "playing"])
    expect(harness.lastFilePath()).toBe(FIXTURE_B)
    expect(harness.engine.commands().slice(0, 5)).toEqual(["load", "start", "stop", "load", "start"])
  })

  test("ПЕРЕЗАПУСК ТОГО ЖЕ файла (beginStartSequence шлёт start без загрузки): стоп в окне ловится", async () => {
    // Третье место, откуда уходит `start`: `beginStartSequence` с needsLoad === false. Оно
    // достижимо только так — Пуск ТОГО ЖЕ файла поверх играющего: перезапуск возвращается в
    // transitionToLoading, а грузить нечего, расписание у движка то же самое.
    // Этот тест появился из мутации: «забыть штамп в beginStartSequence» не красит НИЧЕГО, и надо
    // было понять — это дыра в замке или так и должно быть. Так и должно: путь идёт через
    // `loading`, значит его ловит ВТОРАЯ линия охраны. Тест закрепляет именно это.
    const harness = makeHarness()
    harness.engine.openAckGate()

    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => harness.published().includes("playing"), "A заиграл")

    harness.engine.closeAckGate()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    expect(harness.engine.commands()).toEqual(["load", "start", "stop"])

    // ack на stop уводит перезапуск в transitionToLoading, и `start` уходит БЕЗ второго `load`.
    expect(harness.engine.ackOne()).toBe("stop")
    await waitFor(
      () => harness.engine.commands().length > 3,
      "перезапуск послал следующую команду",
    )
    // ДО ДЕЙСТВИЯ ожидаемое ЛОЖНО: четвёртой командой ушёл именно `start` (загрузки не было),
    // он не подтверждён, а транспорт — `loading`.
    expect(harness.engine.commands()).toEqual(["load", "start", "stop", "start"])
    expect(harness.published().at(-1)).toBe("loading")

    const publishedBeforeStop = harness.published().length
    harness.session.stop()
    await waitFor(() => harness.engine.commands().slice(4).includes("stop"), "stop ушёл в движок")
    harness.engine.openAckGate()
    await waitFor(
      () => harness.published().slice(publishedBeforeStop).includes("idle"),
      "ack на stop обработан",
    )
    await awaitStdinBarrier(harness)

    expect(harness.published().slice(publishedBeforeStop)).not.toContain("playing")
    expect(harness.published().at(-1)).toBe("idle")
  })

  test("НЕТ ЗАЛИПШЕГО stopping: ошибка start, отказ на stop и смерть движка выводят транспорт в idle", async () => {
    // Главный риск, названный при выборе починки: заплатка, которая ВЗВОДИТ состояние, обязана
    // гасить его на КАЖДОМ пути выхода, иначе транспорт залипает в `stopping` и интерфейс
    // замирает. Выбранный штамп поколения ничего не взводит — но проверяется это ЗАМЕРОМ, а не
    // обещанием: ниже три пути выхода, и после каждого транспорт обязан быть `idle`.

    // (1) ОШИБКА `start`. Входим в окно 2Б (там транспорт РЕАЛЬНО становится `stopping`), затем
    //     движок отказывает и на `start`, и на `stop`.
    const onStartError = makeHarness()
    await onStartError.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    expect(onStartError.engine.ackOne()).toBe("load")
    await waitFor(() => onStartError.engine.commands().includes("start"), "start ушёл в движок")
    onStartError.session.stop()
    await waitFor(() => onStartError.engine.commands().includes("stop"), "stop ушёл в движок")
    // ДО ДЕЙСТВИЯ ожидаемое ЛОЖНО: транспорт сейчас именно `stopping`, а не `idle`.
    expect(onStartError.published().at(-1)).toBe("stopping")
    onStartError.engine.failOne("Already running")
    onStartError.engine.failOne("Not running")
    await waitFor(() => onStartError.published().at(-1) === "idle", "после двух отказов транспорт idle")
    expect(onStartError.published().at(-1)).toBe("idle")
    onStartError.engine.restore()

    // (2) ДВИЖОК УМЕР, не ответив вовсе. Тот же вход в `stopping`, но ack не приходит никогда.
    const onDeath = makeHarness()
    await onDeath.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    expect(onDeath.engine.ackOne()).toBe("load")
    await waitFor(() => onDeath.engine.commands().includes("start"), "start ушёл в движок")
    onDeath.session.stop()
    await waitFor(() => onDeath.engine.commands().includes("stop"), "stop ушёл в движок")
    expect(onDeath.published().at(-1)).toBe("stopping")
    onDeath.engine.killProcess()
    await waitFor(() => onDeath.published().at(-1) === "idle", "после смерти движка транспорт idle")
    expect(onDeath.published().at(-1)).toBe("idle")
    onDeath.engine.restore()

    // (3) БЫСТРЫЙ СТАРТ (путь 4). После задачи 2 транспорт в этой ветке — `loading`, поэтому стоп
    //     ТЕПЕРЬ выставляет `stopping` (раньше не выставлял). Значит проверять надо не «не входит
    //     в stopping», а главное: из `stopping` он ОБЯЗАН выйти, а не залипнуть.
    const onFastPath = makeHarness()
    onFastPath.engine.openAckGate()
    await playThenStop(onFastPath)
    const publishedAfterFirstStop = onFastPath.published().length
    onFastPath.engine.closeAckGate()
    await onFastPath.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    onFastPath.session.stop()
    await waitFor(() => onFastPath.engine.commands().slice(3).includes("stop"), "stop ушёл в движок")
    onFastPath.engine.openAckGate()
    await waitFor(
      () => onFastPath.published().slice(publishedAfterFirstStop).includes("idle"),
      "ack на stop обработан",
    )
    await awaitStdinBarrier(onFastPath)
    // Прошли через `stopping` — и вышли из него.
    expect(onFastPath.published().slice(publishedAfterFirstStop)).toContain("stopping")
    expect(onFastPath.published().at(-1)).toBe("idle")
  })

  test("ПУТЬ 5 / D-2 КОНТРОЛЬ: БЕЗ токена стоп в окне ПЕРЕД start() запуск НЕ отменяет", async () => {
    // Это НЕ дефект сессии, а описание окна, которое живёт У ВЫЗЫВАЮЩЕГО: обработчики вебсокета
    // делают `await` ДО `audioSession.start()`, и стоп, попавший туда, поднимает поколение, а
    // снимок для ЭТОГО пуска берётся ПОЗЖЕ — уже увеличенным. Все сверки проходят, отменять нечего.
    // Тест закрепляет обратную совместимость (без токена — ровно как сегодня) и служит КОНТРОЛЕМ
    // для теста ниже: без него «движку ничего не ушло» могло бы оказаться правдой по любой другой
    // причине.
    const harness = makeHarness()
    harness.engine.openAckGate()

    // Вызывающий взял токен, но НЕ передал его — как сегодня.
    harness.session.beginStart()
    harness.session.stop()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => harness.published().includes("playing"), "запуск дошёл до playing")

    expect(harness.engine.commands()).toEqual(["load", "start"])
    expect(harness.published().at(-1)).toBe("playing")
  })

  test("ПУТЬ 5 / D-2 (контракт beginStart): стоп между beginStart() и start(token) отменяет запуск", async () => {
    // Окно закрывается ТОКЕНОМ: `beginStart()` снимает поколение СИНХРОННО, до любых await у
    // вызывающего, и `start(..., token)` бросает запуск целиком, если поколение с тех пор выросло.
    const harness = makeHarness()
    harness.engine.openAckGate()

    const startToken = harness.session.beginStart()
    // ДО ДЕЙСТВИЯ ожидаемое ЛОЖНО: сессия чиста, но КОНТРОЛЬ выше показывает, что ровно этот жест
    // без токена доводит движок до playing. Значит зелень ниже даётся токеном, а не тишиной.
    expect(harness.engine.commands()).toEqual([])

    // Здесь у настоящего вызывающего стоят await-ы (запись пресета, чтение конфига, stat по сети —
    // на недоступной сетевой букве это секунды). Стоп, попавший сюда, обязан отменить запуск.
    harness.session.stop()
    // Барьер БЕЗ паузы — сам промис start(): он разрешается только когда runStart отработал
    // целиком. Часовой `set_volume` здесь не годится: процесса нет, команде некуда уйти.
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT], startToken)

    // (а) ДЕЙСТВИТЕЛЬНОСТЬ: движку не ушло НИЧЕГО, процесс даже не поднимали.
    expect(harness.engine.commands()).toEqual([])
    expect(harness.engine.spawnCount()).toBe(0)
    // (б) ПУБЛИКАЦИЯ: транспорт остался там, где его оставил стоп — `idle`, и `playing` не было.
    expect(harness.published()).toEqual(["idle"])
  })

  test("ПУТЬ 5: токен отменяет ТОЛЬКО свой запуск — следующий Пуск после стопа работает", async () => {
    // Та же причина, по которой SSW-D2 требует поколения вместо флага: отмена обязана быть
    // адресной. Устаревший токен не должен глушить последующие запуски.
    const harness = makeHarness()
    harness.engine.openAckGate()

    const staleToken = harness.session.beginStart()
    harness.session.stop()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT], staleToken)
    expect(harness.engine.commands()).toEqual([])

    const freshToken = harness.session.beginStart()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT], freshToken)
    await waitFor(() => harness.published().includes("playing"), "следующий запуск дошёл до playing")
    expect(harness.engine.commands()).toEqual(["load", "start"])
  })

  test("ЩЕЛЬ ИЗ ЗАДАЧИ 3: Пуск ДРУГОГО файла поверх БЫСТРОГО старта не объявляет playing по брошенному", async () => {
    // Щель, замеченная чтением в третьем заходе: пока быстрая ветка оставляла транспорт в `idle`,
    // второй `start()` видел `idle`, шёл медленной веткой, а подтверждение ПЕРВОГО `start`
    // приходило с СОВПАДАЮЩИМ штампом (стопа не было, поколение не росло) и объявляло `playing`
    // по брошенному файлу. Публикация `loading` в быстрой ветке (задача 2) уводит второй `start()`
    // в ветку штатного перезапуска, и подтверждение брошенного старта гасит вторая линия охраны.
    const harness = makeHarness()
    harness.engine.openAckGate()
    await playThenStop(harness)

    const publishedAfterFirstStop = harness.published().length
    harness.engine.closeAckGate()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    // ДО ДЕЙСТВИЯ ожидаемое ЛОЖНО: быстрый `start` по A уже у движка и не подтверждён.
    expect(harness.engine.commands()).toEqual(["load", "start", "stop", "start"])

    // Пуск ДРУГОГО файла, пока быстрый старт A в полёте.
    await harness.session.start(FIXTURE_B, [EXAMPLES_ROOT])
    const publishedAfterSecondStart = harness.published().length
    // Подтверждается БРОШЕННЫЙ старт по A — вот он, опасный ack.
    expect(harness.engine.ackOne()).toBe("start")
    harness.engine.openAckGate()
    await waitFor(
      () => harness.published().slice(publishedAfterSecondStart).includes("playing"),
      "B заиграл",
    )
    await awaitStdinBarrier(harness)

    // Единственный playing — по B. Промежуточного «playing по A» не было.
    expect(harness.published().slice(publishedAfterSecondStart)).toEqual(["loading", "playing"])
    expect(harness.lastFilePath()).toBe(FIXTURE_B)
    void publishedAfterFirstStop
  })

  test("СЛУЧАЙ, КОТОРЫЙ ДЕРЖИТ ТОЛЬКО ШТАМП: playback_completed уводит транспорт из loading в idle", async () => {
    // Написан ПОСЛЕ мутации. Задача 2 (публикация `loading` в быстрой ветке) сделала так, что стоп
    // при летящем `start` почти всегда успевает выставить `stopping`, и охранник по `stopping`
    // стал перекрывать штамп поколения — тот оказался НЕУБИВАЕМЫМ, то есть недоказуемым.
    //
    // Вот случай, где `stopping` выставить НЕ ИЗ ЧЕГО: движок сам присылает `playback_completed`
    // (расписание предыдущего прогона доиграло), и обработчик уводит транспорт в `idle` (:890).
    // Окно настоящее: stdout читается асинхронно, поэтому событие от прошлого прогона может
    // лежать непрочитанным ровно тогда, когда мы уже отправили следующий `start`. Дальше stop()
    // видит `idle`, в `stopping` не переводит — и удержать подтверждение может ТОЛЬКО штамп.
    const harness = makeHarness()
    harness.engine.openAckGate()
    await playThenStop(harness)

    const publishedAfterFirstStop = harness.published().length
    harness.engine.closeAckGate()
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    expect(harness.engine.commands()).toEqual(["load", "start", "stop", "start"])
    expect(harness.published().at(-1)).toBe("loading")

    // Приходит запоздавшее «доиграло» от прошлого прогона.
    harness.engine.emitPlaybackCompleted()
    await waitFor(() => harness.published().at(-1) === "idle", "playback_completed увёл транспорт в idle")

    // ДО ДЕЙСТВИЯ ожидаемое ЛОЖНО, и вдобавок показано, что ВТОРОЙ механизм тут бессилен:
    // транспорт `idle`, значит stop() не сможет выставить `stopping`.
    harness.session.stop()
    await waitFor(() => harness.engine.commands().slice(4).includes("stop"), "stop ушёл в движок")
    expect(harness.published().slice(publishedAfterFirstStop)).not.toContain("stopping")

    harness.engine.openAckGate()
    await awaitStdinBarrier(harness)

    // (б) `playing` по отменённому запуску не объявляли.
    expect(harness.published().slice(publishedAfterFirstStop)).not.toContain("playing")
    expect(harness.published().at(-1)).toBe("idle")
    // (а) новых команд запуска после стопа не уходило.
    expect(harness.engine.commands().slice(4)).not.toContain("start")
  })

  test("SSW-D2 (почему поколение, а не флаг): СЛЕДУЮЩИЙ старт после отменённого работает", async () => {
    const harness = makeHarness()
    harness.engine.openAckGate()

    const cancelled = harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    harness.session.stop()
    await cancelled
    expect(harness.engine.commands()).toEqual([])

    // Булев «отменено» пережил бы ровно одну гонку и здесь бы залип: второй старт не пошёл бы.
    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => harness.published().includes("playing"), "второй старт дошёл до playing")

    expect(harness.engine.commands()).toEqual(["load", "start"])
  })

  test("SSW-D3 (ничего не сломано): штатный перезапуск через pendingRestartRequest работает как прежде", async () => {
    const harness = makeHarness()
    harness.engine.openAckGate()

    await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
    await waitFor(() => harness.published().includes("playing"), "первый файл заиграл")
    expect(harness.lastFilePath()).toBe(FIXTURE_A)

    // Старт ПОВЕРХ играющего — не stop(), а именно start(): `runStart` читает transportState ДО
    // await и на этом значении уходит в ветку перезапуска (stopping + pendingRestartRequest).
    const publishedBeforeRestart = harness.published().length
    await harness.session.start(FIXTURE_B, [EXAMPLES_ROOT])
    await waitFor(
      () => harness.published().slice(publishedBeforeRestart).includes("playing"),
      "второй файл заиграл после перезапуска",
    )

    // Полная последовательность перезапуска: остановить старое, загрузить новое, запустить.
    expect(harness.engine.commands()).toEqual(["load", "start", "stop", "load", "start"])
    expect(harness.published().slice(publishedBeforeRestart)).toEqual(["stopping", "loading", "playing"])
    expect(harness.lastFilePath()).toBe(FIXTURE_B)
  })
})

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
// НАСКОЛЬКО ЭТО ШИРОКО (замер ESC3.1, не рассуждение). Окно отмены оказалось много шире одной
// записи: движок смотрит в stdin РОВНО РАЗ В 100 мс. В `tryReadStdinLineWithTimeout`
// `WaitForSingleObject` на handle анонимной трубы возвращается сразу (файловый handle не
// сигнализирует о данных), `PeekNamedPipe` даёт 0 байт, и ветка «bytesAvail = 0» делает
// `Sleep(aTimeoutMs)` = 100 мс. Проверено предсказанием: при шаге посылки 137 / 250 / 170 мс
// задержка ответа предсказуемо равна 63 / 50 / 30 мс (измерено 62.7 / 47.7 / 31.6). Поэтому стоп,
// написанный в пределах ~100 мс после старта, приезжает движку ТЕМ ЖЕ чтением — и отменяется.
// Замерено: задержка 0..50 мс — отмена 100 % случаев (3/3 на каждой ступени), 100 мс — граница,
// 200 мс — отмены нет и остаток звука прежний.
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
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const FIXTURE = resolve(import.meta.dir, "../examples/circle/circle.gnaural")
const canRun = existsSync(gnauralExePath) && existsSync(FIXTURE)

/** Предохранитель ожидания: ждём УСЛОВИЯ, это лишь верхняя граница, а не барьер. */
const WAIT_MS = 20_000
/** Шаг опроса условия. */
const POLL_MS = 20
/** Фикстура обязана быть заведомо длиннее теста, иначе тишину объяснял бы конец расписания. */
const MIN_FIXTURE_SEC = 30

interface EngineLine {
  readonly atMs: number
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
  let exitCode: number | null = null
  child.on("exit", (aCode) => { exitCode = aCode ?? -1 })

  const attach = (aStream: NodeJS.ReadableStream, aName: "out" | "err"): void => {
    let buffered = ""
    aStream.on("data", (aChunk: Buffer) => {
      buffered += aChunk.toString("utf8")
      const parts = buffered.split("\n")
      buffered = parts.pop() ?? ""
      for (const part of parts) {
        const raw = part.trim()
        if (raw === "") continue
        lines.push({ atMs: Date.now() - started, stream: aName, raw, json: parseLine(raw) })
      }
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

describe.if(canRun)("ESC1.1: отменяющая команда в буфере stdin отменяет старт в самом движке", () => {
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

  // QA-I49 (2026-09-07): поведенческая половина замка на Sleep(100). Отмена ДВУМЯ записями — start,
  // пауза, stop — возможна только если обе строки попали в буфер одним чтением, а это случается
  // ровно тогда, когда движок спал между ними: WaitForSingleObject на анонимной трубе возвращается
  // сразу, PeekNamedPipe даёт 0, и ветка bytesAvail = 0 делает Sleep(100). Фаза сна случайна,
  // поэтому свойство — ДОЛЯ, а не «всегда»: измерено пробой server/probe-stdin-poll-band.ts на
  // холостом движке — промежуток 30 мс: 14/20 отменено, 50 мс: 14/20, 80 мс: 4/20; мутант с
  // Sleep(10): 0/20 при любом промежутке. Порог «≥ 4 из 20 при 40 мс» — ложный красный при доле 0,7
  // имеет вероятность ~1e-6, а Sleep(10) даёт ровно 0. Тест на «≈ 100 мс задержки» здесь нарочно
  // не пишется (класс F-0001); стережётся выбранный владельцем размен — полоса отмены.
  test("QA-I49: холостой движок, start и stop ДВУМЯ записями через 40 мс — отменяется не реже 4 раз из 20", async () => {
    const engine = startEngine()
    await awaitReady(engine)
    engine.send({ cmd: "load", file: FIXTURE })
    if (!(await engine.waitFor(() => engine.acks("load").length > 0))) {
      throw new Error(`нет ack на load:\n${engine.transcript()}`)
    }
    assertFixtureIsLongEnough(engine)
    await sleep(1500) // движок давно холост: пачка после load уже разобрана

    const TRIALS = 20
    const GAP_MS = 40
    const MIN_CANCELLED = 4
    let cancelled = 0
    let played = 0
    for (let i = 0; i < TRIALS; i += 1) {
      const startAcks0 = engine.acks("start").length
      const cancelled0 = engine.events("start_cancelled").length
      const stopAcks0 = engine.acks("stop").length
      // Случайный сдвиг относительно фазы сна движка — иначе ритм теста мог бы совпасть с ритмом опроса.
      await sleep(400 + Math.round(Math.random() * 100))
      engine.write(JSON.stringify({ cmd: "start" }) + "\n")
      await sleep(GAP_MS)
      engine.write(JSON.stringify({ cmd: "stop" }) + "\n")
      // Барьер по условию: ack на stop — пара разобрана целиком (FIFO, stop после start).
      if (!(await engine.waitFor(() => engine.acks("stop").length > stopAcks0))) {
        throw new Error(`пара ${i + 1}: нет ack на stop:\n${engine.transcript()}`)
      }
      const wasCancelled = engine.events("start_cancelled").length > cancelled0
      const wasPlayed = engine.acks("start").length > startAcks0
      // Ровно один из двух исходов — иначе среда неисправна и счёт ничего не значит.
      if (wasCancelled === wasPlayed) {
        throw new Error(`пара ${i + 1}: исход неоднозначен (cancelled=${wasCancelled}, played=${wasPlayed}):\n${engine.transcript()}`)
      }
      if (wasCancelled) cancelled += 1
      else played += 1
      await sleep(300) // устройству — закрыться, движку — успокоиться
    }
    console.log(`  · QA-I49: из ${TRIALS} пар через ${GAP_MS} мс отменено ${cancelled}, сыграло ${played}`)
    // ВНУТРЕННИЙ КОНТРОЛЬ: не все пары отменены — среда играет, тишина не от мёртвого устройства.
    // При доле ~0,7 «все 20 отменены» имеет вероятность ~8e-4; если это случилось, лучше перепрогон.
    expect(played, "ни одна пара не сыграла — устройство мертво либо отмена не одноразовая; счёт недоказуем").toBeGreaterThan(0)
    expect(cancelled, `отменено ${cancelled}/${TRIALS} при промежутке ${GAP_MS} мс — полоса отмены двумя записями исчезла (Sleep(100) в опросе stdin тронут? QA-I49)`).toBeGreaterThanOrEqual(MIN_CANCELLED)
  }, 120_000)
})

// КАНАРЕЙКА ТРАНСПОРТА (ESR-D10, план MindWaveCore/docs/engine-stdin-reader).
//
// ЧТО СТЕРЕЖЁТСЯ — вопрос владельца: «что произойдёт, если в новой версии bun изменится тип pipe?».
// Сегодня ответ был бы «никто не заметит». Продуктовый код поднимает движок РОВНО ОДНИМ способом —
// `Bun.spawn([exe, "--server"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })`
// (`gnaural-session.ts`, ensureProcess, ~строка 682), — а все замки на настоящем движке (T-70
// `gnaural-start-cancel.test.ts`, T-64 `gnaural-stdin-batch.test.ts`, проба
// `probe-stdin-poll-band.ts`) поднимают его через `node:child_process`, и ни один тест не проверяет
// ту трубу, по которой ходит приложение. Замки над сессией (T-68, T-72) идут по другому шву: там
// `Bun.spawn` ПОДМЕНЁН фальшивым движком (`gnaural-fake-engine.ts`) и настоящей трубы нет вовсе.
// То есть смена типа/семантики bun-трубы прошла бы мимо всего набора и вылезла бы только у
// пользователя — «Пуск ничего не делает».
//
// ПОЧЕМУ ЭТО НУЖНО ИМЕННО СЕЙЧАС. Переделка движка (ESR1.1: поток-читатель stdin вместо Sleep(100))
// меняет то, КАК движок читает свой конец этой трубы. Канарейка заводится ДО переделки, чтобы
// «красный» после неё нельзя было списать на bun, а «зелёный» — на удачу: она обязана быть зелёной
// и на `Gnaural.exe`, и на `Gnaural.baseline.exe` (переменная окружения `GNAURAL_EXE`).
//
// ЧТО ИМЕННО ПРОВЕРЯЕТСЯ, И ПОЧЕМУ ТАК УЗКО.
//   * запись в stdin делается ТОЧНО так же, как в продуктовом `sendCommand`: `TextEncoder` →
//     `child.stdin.write(bytes)`, БЕЗ `flush()`. Если bun когда-нибудь начнёт держать такую запись
//     в буфере до явного flush, приложение молча перестанет отвечать — и красной станет эта
//     канарейка, а не отчёт пользователя;
//   * чтение stdout делается тем же способом, что в `forwardStream`: `for await (const chunk of
//     stream)` над `ReadableStream`. Смена типа поля (скажем, на node-совместимый Readable) уронит
//     тест здесь;
//   * ответ движка берётся самый дешёвый из существующих — ack на НЕИЗВЕСТНУЮ команду
//     (`makeGnauralAck('unknown', False, 'Unknown or malformed command')`, `GnauralApp.pas` ~587).
//     Он не открывает звуковое устройство и ничего не загружает, поэтому тест безопасен для
//     параллельного запуска с чем угодно и укладывается примерно в секунду. Ни `load`, ни `start`
//     здесь нет намеренно: за поведение движка отвечают T-70/T-64, а здесь стережётся ТРУБА.
//
// ЧТО ДОБАВИЛ ESR1.1c (решение ESR-D5). Движок стал печатать в `server_ready` поле `stdin` — чем
// ОН САМ видит свой нулевой дескриптор: `GetFileType(GetStdHandle(STD_INPUT_HANDLE))` →
// "pipe" | "disk" | "char" | "unknown" (`GnauralApp.pas`, stdinKindName). До этого канарейка
// могла утверждать только «ответ пришёл»: подсунь bun движку файл или консольный handle вместо
// трубы, она осталась бы зелёной ровно до того дня, когда сломалось бы ещё и поведение — а
// сломалось бы оно у пользователя. Теперь утверждение прямое.
//
// ЭТО СМЕНА КОНТРАКТА ЗАМКА, И ОНА НАМЕРЕННАЯ. До ESR1.1c канарейка обязана была быть зелёной и
// на `Gnaural.exe`, и на `Gnaural.baseline.exe` — тогда она заводилась ДО переделки движка, и
// зелень на обоих была её смыслом. После ESR1.1c тест 1 на базовом exe КРАСНЫЙ (поля нет вовсе),
// и это не регресс, а доказательство: замок смотрит на движок, а не на удачу. Тест 2 (труба
// туда-обратно) по-прежнему зелёный на обоих.
//
// ЧТО ЭТО НЕ СТЕРЕЖЁТ. Канарейка не измеряет задержку ответа: 100-мс шаг опроса — размен владельца
// (QA-I49, F-0047), и проверка на «быстро» была бы тестом на фиксированную паузу (класс F-0001).
// Все сроки ниже — ГРАНИЦЫ ОТКАЗА, а не паузы: успех наступает раньше.
import { afterEach, describe, expect, test } from "bun:test"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-bun-stdin-transport.test.ts")

/** Верхняя граница ожидания — отказ, а не пауза (ESR-D10: «server_ready за разумный срок»). */
const WAIT_MS = 5000
/** Шаг опроса условия. */
const POLL_MS = 10

const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

interface TransportLine {
  readonly atMs: number
  readonly stream: "out" | "err"
  readonly raw: string
  readonly json: Record<string, unknown> | null
}

interface TransportEngine {
  /** Запись ровно как в продуктовом sendCommand: одна строка JSON, закодированная TextEncoder. */
  readonly send: (aCommand: Record<string, unknown>) => void
  readonly events: (aPredicate: (aJson: Record<string, unknown>) => boolean) => readonly Record<string, unknown>[]
  readonly waitFor: (aPredicate: () => boolean, aMs?: number) => Promise<boolean>
  readonly transcript: () => string
  readonly exited: Promise<number>
  readonly kill: () => void
}

const parseLine = (aRaw: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(aRaw)
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

let running: { kill: () => void } | null = null

// Ни одного процесса после себя (правило QA-контура). kill() идемпотентен: на уже вышедшем
// процессе он ничего не делает.
afterEach(() => {
  running?.kill()
  running = null
})

const startEngine = (): TransportEngine => {
  // ТОТ ЖЕ вызов, что в gnaural-session.ts (ensureProcess): в этом весь смысл канарейки.
  const child = Bun.spawn([gnauralExePath, "--server"], {
    cwd: gnauralCwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  running = child
  const startedAt = Date.now()
  const lines: TransportLine[] = []
  const encoder = new TextEncoder()

  // Чтение — как в forwardStream: асинхронная итерация по ReadableStream с досбором хвоста.
  const drain = async (aStream: ReadableStream<Uint8Array> | null, aName: "out" | "err"): Promise<void> => {
    if (aStream === null) return
    const decoder = new TextDecoder()
    let tail = ""
    for await (const chunk of aStream) {
      tail += decoder.decode(chunk, { stream: true })
      for (;;) {
        const endIndex = tail.indexOf("\n")
        if (endIndex < 0) break
        const raw = tail.slice(0, endIndex).replace(/\r$/, "").trim()
        tail = tail.slice(endIndex + 1)
        if (raw !== "") lines.push({ atMs: Date.now() - startedAt, stream: aName, raw, json: parseLine(raw) })
      }
    }
  }
  void drain(child.stdout, "out").catch(() => undefined)
  void drain(child.stderr, "err").catch(() => undefined)

  return {
    send: (aCommand) => {
      // БЕЗ flush() — ровно как sendCommand. См. шапку: это и есть проверяемое свойство трубы.
      child.stdin.write(encoder.encode(JSON.stringify(aCommand) + "\n"))
    },
    events: (aPredicate) =>
      lines.flatMap((aLine) => (aLine.json !== null && aPredicate(aLine.json) ? [aLine.json] : [])),
    waitFor: async (aPredicate, aMs = WAIT_MS) => {
      const deadline = Date.now() + aMs
      for (;;) {
        if (aPredicate()) return true
        if (Date.now() >= deadline) return false
        await sleep(POLL_MS)
      }
    },
    transcript: () =>
      lines
        .map((aLine) => {
          const shown = aLine.raw.length > 140 ? `${aLine.raw.slice(0, 140)}… (${aLine.raw.length} байт)` : aLine.raw
          return `  +${aLine.atMs}ms ${aLine.stream}: ${shown}`
        })
        .join("\n"),
    exited: child.exited,
    kill: () => child.kill(),
  }
}

describe.if(canRun)("ESR-D10: труба Bun.spawn до движка и обратно жива", () => {
  test("движок, поднятый Bun.spawn со stdin/stdout=pipe, объявляет server_ready и видит stdin трубой", async () => {
    const engine = startEngine()

    const ready = await engine.waitFor(() => engine.events((aJson) => aJson.event === "server_ready").length > 0)
    if (!ready) {
      throw new Error(
        `движок не объявил server_ready за ${WAIT_MS} мс через трубу Bun.spawn. ` +
          "Либо сменился тип/семантика pipe у bun, либо exe не тот.\n" +
          `exe: ${gnauralExePath}\ncwd: ${gnauralCwd}\n${engine.transcript()}`,
      )
    }

    const readyEvent = engine.events((aJson) => aJson.event === "server_ready")[0]
    expect(readyEvent?.event).toBe("server_ready")

    // ЧТО ЗНАЧИТ КРАСНЫЙ ЗДЕСЬ — два разных случая, и путать их нельзя.
    //   * поля НЕТ вовсе (`undefined`) — движок СТАРЕЕ ESR1.1c: до него server_ready печатался как
    //     `{"event":"server_ready"}` целиком. Либо пересоберите движок (`cli/build_x64.bat`), либо
    //     это намеренный прогон по `GNAURAL_EXE=…\Gnaural.baseline.exe` — и тогда красный ожидаем
    //     (см. «ЭТО СМЕНА КОНТРАКТА ЗАМКА» в шапке).
    //   * поле есть, но не "pipe" — движок читает stdin НЕ как трубу, хотя поднят ровно тем же
    //     `Bun.spawn(…, { stdin: "pipe" })`, что и в продуктовом `ensureProcess`. Это и есть тот
    //     случай, ради которого канарейка заведена: bun сменил транспорт, и весь путь ввода движка
    //     (поток-читатель на блокирующем ReadLn) рассчитан теперь не на то, что ему дали.
    // Род stdin движок называет только под Windows, иначе — "unknown" (Bun там отдаёт сокет, и чтению всё равно).
    const expected = process.platform === "win32" ? "pipe" : "unknown"
    if (readyEvent?.stdin !== expected) {
      throw new Error(
        `движок объявил stdin=${JSON.stringify(readyEvent?.stdin)}, а не ${JSON.stringify(expected)}. ` +
          "undefined = exe старее ESR1.1c (или это базовый exe — тогда красный ожидаем); " +
          "иное значение = bun отдал движку не трубу.\n" +
          `exe: ${gnauralExePath}\ncwd: ${gnauralCwd}\n${engine.transcript()}`,
      )
    }
    expect(readyEvent?.stdin).toBe(expected)
  }, 20_000)

  test("неизвестная команда, записанная в stdin через Bun.spawn, получает ack, и quit закрывает движок", async () => {
    const engine = startEngine()
    if (!(await engine.waitFor(() => engine.events((aJson) => aJson.event === "server_ready").length > 0))) {
      throw new Error(`нет server_ready — писать команду ещё некому:\n${engine.transcript()}`)
    }

    const acks = (): readonly Record<string, unknown>[] =>
      engine.events((aJson) => aJson.event === "stdio_ack" && aJson.cmd === "unknown")
    // ДО действия ожидаемое состояние ЛОЖНО — иначе зелень ничего не значила бы.
    expect(acks().length).toBe(0)

    engine.send({ cmd: "nope" })
    if (!(await engine.waitFor(() => acks().length > 0))) {
      throw new Error(
        `движок не ответил на команду, записанную в stdin через Bun.spawn, за ${WAIT_MS} мс — ` +
          "запись в трубу не дошла (буферизация без flush?) или ответ не прочитан.\n" +
          `${engine.transcript()}`,
      )
    }

    const ack = acks()[0]
    expect(ack?.ok).toBe(false)
    expect(ack?.error).toBe("Unknown or malformed command")

    // Выход штатной командой, а не убийством: это тоже часть трубы (запись доходит и тогда, когда
    // движок вслед за ней закрывается). kill() в afterEach остаётся страховкой.
    engine.send({ cmd: "quit" })
    const exitCode = await Promise.race([
      engine.exited,
      sleep(WAIT_MS).then(() => "таймаут" as const),
    ])
    if (exitCode === "таймаут") {
      throw new Error(`движок не вышел по quit за ${WAIT_MS} мс:\n${engine.transcript()}`)
    }
    expect(typeof exitCode).toBe("number")
  }, 20_000)
})

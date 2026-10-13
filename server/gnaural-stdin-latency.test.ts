// ЗАМОК (ESR2.1, решение ESR-D7(3) плана MindWaveCore/docs/engine-stdin-reader):
// ДВИЖОК ОТВЕЧАЕТ НА КОМАНДУ СРАЗУ, А НЕ КОГДА ПРОСНЁТСЯ. p90 ЗАДЕРЖКИ ack ≤ 25 мс.
//
// ЧТО СТЕРЕЖЁТСЯ. До ESR1.1a командный цикл движка опрашивал трубу сам: WaitForSingleObject на
// handle анонимной трубы возвращался сразу (файловый handle не сигнализирует о данных),
// PeekNamedPipe давал 0 байт, и ветка «bytesAvail = 0» делала Sleep(100) — иначе цикл горел бы на
// 100 % ядра. Значит любая команда, пришедшая в трубу, ждала конца текущего сна: задержка
// РАВНОМЕРНАЯ на [0, 100] мс, в среднем 50, в худшем 100. Владелец принял этот размен сознательно
// (F-0047, 2026-08-29: широкая полоса отмены запуска ценой задержки ответа), и он был заперт
// замком T-104 на текст источника. ESR1.1a убрал сон вовсе: stdin читает отдельный поток
// (TStdinReader), он блокируется на ReadLn и будит главный цикл событием. Задержка стала временем
// пробуждения потока — доли миллисекунды. Здесь заперт именно этот выигрыш: НЕ «нет Sleep(100) в
// исходнике» (это была буква решения, T-104, и предмет её исчез), а измеримое поведение.
//
// ПОЧЕМУ ЭТО НЕ ТЕСТ НА ФИКСИРОВАННУЮ ПАУЗУ (класс F-0001). F-0001 запрещает ждать событие по
// часам вместо условия. Здесь часы — не барьер, а ПРЕДМЕТ измерения: барьером служит условие
// «пришёл ack», а измеряется расстояние между записью и этим условием. Каждая пауза в тесте —
// либо промежуток, который сам же и меряется, либо развод соседних замеров (см. ниже).
//
// ПОЧЕМУ ПО ОДНОЙ КОМАНДЕ, КАЖДАЯ ПОСЛЕ ack ПРЕДЫДУЩЕЙ. Пачка, написанная вплотную, уходит движку
// ОДНИМ чтением (ReadLn в FPC читает блоками до TextRecBufSize = 256 байт), и тогда задержку
// платит только первая строка пачки, а остальные подтверждаются мгновенно — на ЛЮБОМ движке.
// Замер по пачке зеленел бы и на базовом exe, то есть не стерёг бы ничего.
//
// ПОЧЕМУ ПАУЗА МЕЖДУ ЗАМЕРАМИ СЛУЧАЙНОЙ ДЛИНЫ (400–500 мс). У базового exe есть ФАЗА: сон опроса
// на 100 мс. Постоянный шаг посылки залипает по этой фазе — ровно это и измерено на ESC3.1: при
// шаге 137 / 250 / 170 мс задержка предсказуемо равна 63 / 50 / 30 мс (измерено 62.7 / 47.7 /
// 31.6). Постоянный шаг, кратный 100 мс, дал бы на базовом exe МАЛУЮ и стабильную задержку —
// зелёный замок на неисправленном движке. Случайная пауза делает момент записи равномерным
// относительно фазы сна, и распределение задержки на базе становится тем самым U[0, 100].
//
// ПОЧЕМУ p90, А НЕ МЕДИАНА. Медиана базового exe ≈ 50 мс, нового ≈ 0.2 мс — различает и она, но
// порог пришлось бы ставить между ними, и одна тяжёлая минута стенда сдвинула бы медиану нового
// exe в сторону порога. p90 базы ≈ 90–110 мс (хвост распределения U[0,100] — это его собственная
// правая граница, а не шум), p90 нового exe ≈ 1.5–1.8 мс. Порог 25 мс стоит на порядок ниже базы и
// на порядок выше нового: перегруженный стенд обязан испортить ДЕВЯТЬ замеров из десяти в
// пятнадцать раз, чтобы дать ложный красный, а починка обязана отыграть назад на порядок, чтобы
// дать ложный зелёный. Пол инструмента — около 0.2 мс (метка времени ставится в обработчике
// data, а не в опросе), так что порог измеряет движок, а не оснастку.
//
// ПОЧЕМУ КОМАНДА `nope`, А НЕ НАСТОЯЩАЯ. Неизвестная команда — единственная, чей ответ не зависит
// ни от состояния движка, ни от расписания: разбор не удался, ack печатается сразу. Измеряется
// чистый круг «запись → ответ», без работы внутри. Устройство при этом не открывается ни разу,
// поэтому замок идёт на машине БЕЗ звукового устройства (в отличие от T-70) и безопасен для
// параллельного прогона.
//
// ПОЧЕМУ ЗАМОК НЕ МОЖЕТ ПОЗЕЛЕНЕТЬ ПО ПОСТОРОННЕЙ ПРИЧИНЕ. «Задержка мала» бывает истинным и на
// пустом месте — например, если ответов не было вовсе, а мы посчитали ноль замеров. Поэтому:
//   * положительное условие живости: `load` настоящей фикстуры отвечает ok:true ДО замеров;
//   * ДО цикла подтверждений `unknown` ровно ноль — ожидаемое состояние ложно до действия;
//   * каждый замер ждёт СВОЙ ответ (по индексу строки, не по счётчику), проверяет его форму
//     (cmd:"unknown", ok:false) и падает, если ответа нет за WAIT_MS — «быстро» не может
//     получиться из «никогда»;
//   * после цикла подтверждений ровно TRIALS — ни одного лишнего, ни одного потерянного (FIFO);
//   * устройство не открывалось: ни ack на start, ни playback_progress, ни start_cancelled.
//
// КРАСНЫЙ ДО ПОЧИНКИ — база: p90 ≈ 90–110 мс при пороге 25. Проверяется прогоном на базовой копии
// exe, лежащей РЯДОМ С DLL (иначе краснота была бы артефактом cwd, а не поведения):
//   GNAURAL_EXE=…/cli/build/x64/Gnaural.baseline.exe bun test ./server/gnaural-stdin-latency.test.ts
// Числа прогона сессии: см. tests.json, T-106.
//
// ЦЕНА: 50 замеров × пауза 400–500 мс ≈ 25 с (costSec). Дешевле не выйдет: пауза здесь — не
// перестраховка, а условие честности замера на базовом exe (см. выше).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { resolve } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { gnauralExeLocksEnabled, requireTrackedFixture } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const FIXTURE = requireTrackedFixture(resolve(import.meta.dir, "../examples/circle/circle.gnaural"))
const canRun = gnauralExeLocksEnabled("gnaural-stdin-latency.test.ts")

/** Сколько замеров. 50 — чтобы у p90 было пять значений в хвосте, а не одно. */
const TRIALS = 50
/** Порог: см. «ПОЧЕМУ p90» в шапке. */
const P90_LIMIT_MS = 25
/** Пауза между замерами: случайная в [400, 500) — развод с фазой сна базового exe. */
const PAUSE_BASE_MS = 400
const PAUSE_SPREAD_MS = 100
/** Предохранитель ожидания ответа: верхняя граница отказа, а не барьер. */
const WAIT_MS = 20_000

interface EngineLine {
  /** Метка времени прихода строки — performance.now() в обработчике data, а не в опросе. */
  readonly atPerf: number
  readonly stream: "out" | "err"
  readonly raw: string
  readonly json: Record<string, unknown> | null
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

interface Engine {
  /** Индекс, ПОСЛЕ которого ждать ответ: снимается ДО записи. */
  readonly mark: () => number
  readonly write: (aText: string) => void
  /**
   * Ждать первую строку начиная с индекса aFrom, подходящую под предикат. Пробуждение — по приходу
   * строки, а не по опросу: иначе шаг опроса стал бы полом измеряемой величины.
   */
  readonly waitForLine: (aFrom: number, aPredicate: (aLine: EngineLine) => boolean) => Promise<EngineLine | null>
  readonly count: (aPredicate: (aJson: Record<string, unknown>) => boolean) => number
  readonly transcript: () => string
  readonly kill: () => void
}

const startEngine = (): Engine => {
  const child = spawn(gnauralExePath, ["--server"], { cwd: gnauralCwd, stdio: ["pipe", "pipe", "pipe"] })
  running = child
  const lines: EngineLine[] = []
  const listeners = new Set<() => void>()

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
        lines.push({ atPerf, stream: aName, raw, json: parseLine(raw) })
      }
      for (const listener of [...listeners]) listener()
    })
  }
  attach(child.stdout, "out")
  attach(child.stderr, "err")

  return {
    mark: () => lines.length,
    write: (aText) => { child.stdin.write(aText) },
    waitForLine: (aFrom, aPredicate) =>
      new Promise<EngineLine | null>((aResolve) => {
        // Порядок объявлений важен: check ссылается на timer и finish, поэтому оба заведены до
        // первого вызова check (TDZ проявился бы только в проде — см. «Setup-order TDZ»).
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
        timer = setTimeout(() => { finish(null) }, WAIT_MS)
        listeners.add(check)
        check()
      }),
    count: (aPredicate) => lines.filter((aLine) => aLine.json !== null && aPredicate(aLine.json)).length,
    transcript: () =>
      lines
        .map((aLine) => {
          const shown = aLine.raw.length > 140 ? `${aLine.raw.slice(0, 140)}… (${aLine.raw.length} байт)` : aLine.raw
          return `  ${aLine.stream}: ${shown}`
        })
        .join("\n"),
    kill: () => child.kill(),
  }
}

const isUnknownAck = (aLine: EngineLine): boolean =>
  aLine.json?.event === "stdio_ack" && aLine.json?.cmd === "unknown"

/** Ранговый квантиль: значение, ниже которого лежит доля aQ выборки. Одна формула на p50 и p90. */
const quantile = (aSorted: readonly number[], aQ: number): number => {
  const rank = Math.max(1, Math.ceil(aQ * aSorted.length))
  return aSorted[rank - 1] ?? Number.NaN
}

describe.if(canRun)("ESR-D7(3): движок отвечает на команду сразу, а не когда проснётся", () => {
  test(`p90 задержки ack на ${TRIALS} одиночных команд ≤ ${P90_LIMIT_MS} мс`, async () => {
    const engine = startEngine()

    const ready = await engine.waitForLine(0, (aLine) => aLine.json?.event === "server_ready")
    if (ready === null) throw new Error(`движок не объявил server_ready:\n${engine.transcript()}`)

    // Положительное условие живости: движок принимает настоящую работу, а не просто дышит.
    const loadMark = engine.mark()
    engine.write(JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n")
    const loaded = await engine.waitForLine(
      loadMark,
      (aLine) => aLine.json?.event === "stdio_ack" && aLine.json?.cmd === "load",
    )
    if (loaded === null) throw new Error(`нет ack на load:\n${engine.transcript()}`)
    expect(loaded.json?.ok, `ack на load = ${loaded.raw}`).toBe(true)

    // ДО действия ожидаемое состояние ЛОЖНО: ни одного ответа «unknown» ещё не было.
    expect(engine.count((aJson) => aJson.event === "stdio_ack" && aJson.cmd === "unknown")).toBe(0)

    const latencies: number[] = []
    for (let i = 0; i < TRIALS; i += 1) {
      // Развод с фазой сна базового exe (см. шапку). Не барьер: барьер — приход ack ниже.
      // eslint-disable-next-line no-await-in-loop -- по одной команде, в этом и смысл замера
      await sleep(PAUSE_BASE_MS + Math.random() * PAUSE_SPREAD_MS)

      const mark = engine.mark()
      const wroteAt = performance.now()
      engine.write(JSON.stringify({ cmd: "nope" }) + "\n")
      // eslint-disable-next-line no-await-in-loop -- каждая команда ждёт СВОЙ ответ (ESR-D7(3))
      const ack = await engine.waitForLine(mark, isUnknownAck)
      if (ack === null) {
        throw new Error(
          `замер ${i + 1}: ответа на команду нет за ${WAIT_MS} мс — «быстро» не может получиться ` +
            `из «никогда»:\n${engine.transcript()}`,
        )
      }
      if (ack.json?.ok !== false) {
        throw new Error(`замер ${i + 1}: ответ не той формы: ${ack.raw}`)
      }
      latencies.push(ack.atPerf - wroteAt)
    }

    // FIFO: ровно столько ответов, сколько команд — ни лишних, ни потерянных.
    expect(engine.count((aJson) => aJson.event === "stdio_ack" && aJson.cmd === "unknown")).toBe(TRIALS)
    // Устройство не открывалось ни разу: замок идёт без звука, и это его свойство, а не удача.
    expect(engine.count((aJson) => aJson.event === "stdio_ack" && aJson.cmd === "start")).toBe(0)
    expect(engine.count((aJson) => aJson.event === "playback_progress")).toBe(0)
    expect(engine.count((aJson) => aJson.event === "start_cancelled")).toBe(0)

    const sorted = [...latencies].sort((aLeft, aRight) => aLeft - aRight)
    const p50 = quantile(sorted, 0.5)
    const p90 = quantile(sorted, 0.9)
    const min = sorted[0] ?? Number.NaN
    const max = sorted[sorted.length - 1] ?? Number.NaN
    const worst = sorted.slice(-5).map((aValue) => aValue.toFixed(1)).join(", ")
    console.log(
      `  · ESR-D7(3): задержка ack, ${TRIALS} замеров: p50 ${p50.toFixed(1)} / p90 ${p90.toFixed(1)} / ` +
        `min ${min.toFixed(1)} / max ${max.toFixed(1)} мс; пять худших: ${worst}`,
    )

    // Пол инструмента: отрицательная задержка означала бы, что метки времени сняты не там.
    expect(min).toBeGreaterThanOrEqual(0)
    expect(
      p90,
      `p90 задержки ответа = ${p90.toFixed(1)} мс при пороге ${P90_LIMIT_MS}: движок снова ждёт, ` +
        "а не слушает (вернулся опрос stdin со сном? поток-читатель не поднялся? ESR-D1/ESR-D2). " +
        `p50 = ${p50.toFixed(1)}, max = ${max.toFixed(1)}.`,
    ).toBeLessThanOrEqual(P90_LIMIT_MS)
  }, 180_000)
})

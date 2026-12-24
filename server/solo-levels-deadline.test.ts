// ЗАМОК score-levels-wait SLW1.5 (F-0144; SLW-D6, D10): опрос уровней отвечает в срок P и тогда, когда диск занят.
//
// Пробник A2 (два 4-часовых набора и микс — по 2,5 ГБ рендера каждый) мерил ответы опроса до 13 с: ключ работы
// (чтение расписания, `peekRenderInput`) и проверки файла ждали диск. Клиент с обычным повтором 3 с (SLW-D10) терял
// такие ответы восемь раз подряд и клал запись в отказ — кривые не приходили. Правило: опрос пары «путь + набор»,
// чей файл уже проверен и чья работа идёт, отвечается не позже P + запас ИЗ ПАМЯТИ службы (`pendingNow`), а
// вычисление ключа работы одно на пару, сколько бы опросов ни ждало его.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SOLO_LEVELS_POLL_MS } from "./protocol"
import { SOLO_LEVELS_DEADLINE_SLACK_MS } from "./routes/audio"
import { createGnauralApiHandler } from "./server-routes"
import { createSoloLevelsService, type SoloLevelsAcquire } from "./solo-levels"

const dir = mkdtempSync(join(tmpdir(), "slw15-deadline-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const file = join(dir, "a.gnaural")
writeFileSync(file, "<gnaural/>")

/** Рендер, который идёт и не кончается, пока тест его не отпустит. */
const neverEnding: SoloLevelsAcquire = () => new Promise(() => undefined)

/** Ключ работы с ручкой задержки: `slow` — следующее вычисление ждёт, пока тест не отпустит. */
const controllableKey = () => {
  let calls = 0
  let gate: Promise<void> | null = null
  let release: () => void = () => undefined
  return {
    workKey: async (): Promise<string> => {
      calls += 1
      if (gate !== null) await gate
      return "hash-1"
    },
    slow: (): void => {
      gate = new Promise<void>((aResolve) => {
        release = aResolve
      })
    },
    release: (): void => {
      gate = null
      release()
    },
    calls: () => calls,
  }
}

describe("SLW-D6: ответ из памяти", () => {
  test("pendingNow: нет идущей работы — null; идёт — «ещё считается» с ходом", async () => {
    const service = createSoloLevelsService({ acquire: neverEnding, pollMs: 20 })
    expect(service.pendingNow?.(file, [1])).toBeNull()
    expect((await service.get(file, [2, 1])).pending).toBe(true)
    expect(service.pendingNow?.(file, [1, 2])).toEqual({
      ok: true, pending: true, filePath: file, solo: [1, 2],
      progress: { phase: "rendering", done: null, total: null, serial: null, attempt: 1, stall: null },
    })
    expect(service.pendingNow?.(file, [1])).toBeNull() // другой набор — своя пара
  })

  test("опросы, пришедшие во время медленного ключа, ждут ОДНО его вычисление", async () => {
    const key = controllableKey()
    const service = createSoloLevelsService({ acquire: neverEnding, pollMs: 20, workKey: key.workKey })
    await service.get(file, [1])
    expect(key.calls()).toBe(1)
    key.slow()
    const polls = [service.get(file, [1]), service.get(file, [1]), service.get(file, [1])]
    await new Promise((aResolve) => setTimeout(aResolve, 30))
    expect(key.calls()).toBe(2) // одно вычисление на три опроса
    key.release()
    for (const answer of await Promise.all(polls)) expect(answer.pending).toBe(true)
  })
})

describe("SLW-D6/D10: ручка отвечает в срок P + запас", () => {
  const handlerFor = (aKey: ReturnType<typeof controllableKey>) =>
    createGnauralApiHandler({
      getAudioAccessRoots: async () => [dir],
      soloLevels: createSoloLevelsService({ acquire: neverEnding, workKey: aKey.workKey }),
    } as never)
  const url = `http://127.0.0.1/api/audio/solo-levels?path=${encodeURIComponent(file)}&solo=1`

  test("ключ работы ждёт диск дольше P — ответ «ещё считается» из памяти не позже P + запас; первый запрос ждёт полный путь", async () => {
    const key = controllableKey()
    const handler = handlerFor(key)
    // Первый запрос пары: работы ещё нет — отвечать из памяти нечем, полный путь (здесь быстрый).
    const first = (await handler(new Request(url)))!
    expect(((await first.json()) as { pending?: boolean }).pending).toBe(true)
    // Диск занят: ключ не вычисляется, пока тест не отпустит.
    key.slow()
    const t0 = Date.now()
    const second = (await handler(new Request(url)))!
    const ms = Date.now() - t0
    expect(second.status).toBe(200)
    expect(await second.json()).toMatchObject({ ok: true, pending: true, solo: [1], progress: { phase: "rendering", attempt: 1 } })
    expect(ms).toBeGreaterThanOrEqual(SOLO_LEVELS_POLL_MS)
    expect(ms).toBeLessThan(SOLO_LEVELS_POLL_MS + SOLO_LEVELS_DEADLINE_SLACK_MS + 200)
    key.release()
  })

  test("здоровый диск — срок не срабатывает: ответ полного пути (удержание P), без ответа из памяти", async () => {
    const key = controllableKey()
    const handler = handlerFor(key)
    await handler(new Request(url))
    const t0 = Date.now()
    const answer = (await handler(new Request(url)))!
    const ms = Date.now() - t0
    expect(((await answer.json()) as { pending?: boolean }).pending).toBe(true)
    expect(ms).toBeGreaterThanOrEqual(SOLO_LEVELS_POLL_MS - 5)
    expect(ms).toBeLessThan(SOLO_LEVELS_POLL_MS + SOLO_LEVELS_DEADLINE_SLACK_MS)
    expect(key.calls()).toBe(2)
  })
})

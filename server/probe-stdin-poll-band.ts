// Проба QA-I49 (2026-09-07): ЧТО именно даёт Sleep(100) в опросе stdin движка — измерить, а не
// выводить. Два вопроса: (1) «холостой» движок (после load давно тихо): start и stop двумя записями
// с промежутком g мс — как часто стоп попадает в тот же буфер и отменяет старт? (2) путь 2Б из
// ESC3.1 (start сразу по ack на load, stop через g): то же. Сравниваем базовый exe и мутант с
// Sleep(10). Запуск: bun server/probe-stdin-poll-band.ts <exe> [--idle=30,50,80] [--load=150,200,250] [--n=20]
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { dirname, resolve } from "node:path"

const exe = process.argv[2]
if (exe === undefined) throw new Error("usage: bun probe-stdin-poll-band.ts <Gnaural.exe> [--idle=…] [--load=…] [--n=…]")
const arg = (aName: string): string | undefined => process.argv.find((a) => a.startsWith(`--${aName}=`))?.split("=")[1]
const idleGaps = (arg("idle") ?? "30,50,80").split(",").map(Number)
const loadGaps = (arg("load") ?? "150,200,250").split(",").map(Number)
const N = Number(arg("n") ?? "20")
const FIXTURE = resolve(import.meta.dir, "../examples/circle/circle.gnaural")

const sleep = (aMs: number): Promise<void> => new Promise((r) => setTimeout(r, aMs))

interface Engine {
  write: (t: string) => void
  count: (aPred: (j: Record<string, unknown>) => boolean) => number
  waitFor: (aPred: () => boolean, aMs?: number) => Promise<boolean>
  kill: () => void
}

function startEngine(): Engine {
  const child: ChildProcessWithoutNullStreams = spawn(exe!, ["--server"], { cwd: dirname(exe!), stdio: ["pipe", "pipe", "pipe"] })
  const lines: Record<string, unknown>[] = []
  let buf = ""
  child.stdout.on("data", (c: Buffer) => {
    buf += c.toString("utf8")
    const parts = buf.split("\n")
    buf = parts.pop() ?? ""
    for (const p of parts) {
      try { const j = JSON.parse(p); if (j && typeof j === "object") lines.push(j) } catch { /* not json */ }
    }
  })
  child.stderr.on("data", () => undefined)
  return {
    write: (t) => { child.stdin.write(t) },
    count: (pred) => lines.filter(pred).length,
    waitFor: async (pred, ms = 10_000) => {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) { if (pred()) return true; await sleep(10) }
      return pred()
    },
    kill: () => { child.kill() },
  }
}

const isAck = (cmd: string) => (j: Record<string, unknown>) => j.event === "stdio_ack" && j.cmd === cmd
const isEvent = (ev: string) => (j: Record<string, unknown>) => j.event === ev

/** Одна пара start/stop; возвращает true, если старт был отменён (устройство не открылось). */
async function trial(aEngine: Engine, aGapMs: number, aIdleBeforeMs: number): Promise<boolean> {
  const starts0 = aEngine.count(isAck("start"))
  const cancelled0 = aEngine.count(isEvent("start_cancelled"))
  const stops0 = aEngine.count(isAck("stop"))
  if (aIdleBeforeMs > 0) await sleep(aIdleBeforeMs)
  aEngine.write(JSON.stringify({ cmd: "start" }) + "\n")
  await sleep(aGapMs)
  aEngine.write(JSON.stringify({ cmd: "stop" }) + "\n")
  if (!(await aEngine.waitFor(() => aEngine.count(isAck("stop")) > stops0))) throw new Error("нет ack на stop")
  const cancelled = aEngine.count(isEvent("start_cancelled")) > cancelled0
  const started = aEngine.count(isAck("start")) > starts0
  if (cancelled === started) throw new Error(`странный исход: cancelled=${cancelled} started=${started}`)
  // дать устройству закрыться и движку успокоиться перед следующей парой
  await sleep(300)
  return cancelled
}

async function measureIdle(aGap: number): Promise<number> {
  const e = startEngine()
  try {
    await e.waitFor(() => e.count(isEvent("server_ready")) > 0)
    e.write(JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n")
    await e.waitFor(() => e.count(isAck("load")) > 0)
    await sleep(1500) // движок давно холост
    let cancelled = 0
    for (let i = 0; i < N; i += 1) if (await trial(e, aGap, 400 + Math.round(Math.random() * 100))) cancelled += 1
    return cancelled
  } finally { e.kill() }
}

async function measureLoadPath(aGap: number): Promise<number> {
  let cancelled = 0
  for (let i = 0; i < Math.max(3, Math.round(N / 4)); i += 1) {
    const e = startEngine()
    try {
      await e.waitFor(() => e.count(isEvent("server_ready")) > 0)
      e.write(JSON.stringify({ cmd: "load", file: FIXTURE }) + "\n")
      await e.waitFor(() => e.count(isAck("load")) > 0)
      // путь 2Б: start сразу по ack на load, stop через g
      if (await trial(e, aGap, 0)) cancelled += 1
    } finally { e.kill() }
  }
  return cancelled
}

console.log(`exe: ${exe}`)
for (const g of idleGaps) {
  const c = await measureIdle(g)
  console.log(`idle  gap ${String(g).padStart(3)} мс: отменено ${c}/${N}`)
}
for (const g of loadGaps) {
  const n = Math.max(3, Math.round(N / 4))
  const c = await measureLoadPath(g)
  console.log(`load  gap ${String(g).padStart(3)} мс: отменено ${c}/${n}`)
}

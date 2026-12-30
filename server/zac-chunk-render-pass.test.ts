// ЗАМОК zero-anchor-chunks ZAC2.1 (F-0133, ZAC-D7): рендер КУСКА графика идёт через тот же единый пропуск, что и
// полный рендер.
//
// До ZAC2.1 заплатка IR8.2 и прогрев IR8.3 звали `renderRangeToWav` → прямой запуск Gnaural.exe: без пропуска,
// без спроса, без приоритета и потолка. В T-05 2026-11-23 16 кусков «весь файл» шли разом по 38–58 с. Теперь:
//   * кусок при АКТИВНОЙ вкладке — живой спрос: обычный приоритет, потолком не ограничен;
//   * вкладка ушла в фон — куски понижаются до idle и доходят до конца (не обрываются);
//   * вкладку закрыли — куски брошенные: idle и под потолком в два, старейшие обрываются (дерево процесса по PID),
//     их ждущие получают RenderAbortedError;
//   * рендер куска сообщает пропуску свой PID (приоритет и обрыв целятся в процесс куска);
//   * общий кусок (тот же путь куска, ключ пропуска) — один рендер, сколько бы ни ждало;
//   * в следе пропуска у куска — своя метка («кусок … solo=…»), и каждый рендер виден строкой «начат».
// Движок подменён управляемой заглушкой: где кусок «процесс», решает сам тест.
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { projectIdentityKey } from "./project-store"
import { createRenderPass, RenderAbortedError } from "./render-pass"
import { SpectrogramAudioSource, type GnauralRangeRenderFn } from "./spectrogram-audio-source"

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

/** Четыре голоса — 15 непустых наборов соло + «микс» = 16 разных кусков одного интервала, как в T-05. */
const SCHEDULE =
  "<gnaural><title>chunks</title><loops>1</loops>" +
  "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
  [0, 1, 2, 3]
    .map(
      (id) =>
        `<voice><id>${id}</id><type>0</type><description>v${id}</description><voice_mute>0</voice_mute><voice_mono>0</voice_mono>` +
        `<entries><entry duration="10" basefreq="${200 + id * 10}" beatfreq="5" volume_left="0.5" volume_right="0.5"/></entries></voice>`,
    )
    .join("") +
  "</gnaural>"

const SOLO_SETS: number[][] = [[]]
for (let mask = 1; mask < 16; mask += 1) SOLO_SETS.push([0, 1, 2, 3].filter((v) => (mask & (1 << v)) !== 0))

interface Rig {
  readonly source: SpectrogramAudioSource
  readonly pass: ReturnType<typeof createRenderPass>
  readonly fileKey: string
  readonly file: string
  readonly dir: string
  readonly priorities: Array<{ pid: number; level: string }>
  readonly killed: number[]
  readonly lines: string[]
  readonly engineCalls: () => number
  /** Сколько «процессов» куска сейчас живо (запущено и не завершено/не убито). */
  readonly spawnedPids: () => number[]
  /** PID «процесса» куска с данным путём вывода (порядок запуска процессов ≠ порядку вызовов: каждый кусок
   *  сначала асинхронно читает файл; пропуск же считает старшинство по моменту вызова). */
  readonly pidOf: (aOut: string) => number
  readonly finish: (aPid: number) => void
  readonly waitSpawned: (aCount: number) => Promise<void>
}

const makeRig = async (): Promise<Rig> => {
  const dir = await mkdtemp(join(tmpdir(), "zac21-"))
  dirs.push(dir)
  const file = join(dir, "plan.gnaural")
  await writeFile(file, SCHEDULE)
  const priorities: Array<{ pid: number; level: string }> = []
  const killed: number[] = []
  const lines: string[] = []
  const gates = new Map<number, { finish: () => void; die: () => void }>()
  const spawned: number[] = []
  const pidByOut = new Map<string, number>()
  let calls = 0
  let nextPid = 500
  let clock = 1000
  const pass = createRenderPass({
    lowerDelayMs: 0,
    setPriority: (aPid, aLevel) => { priorities.push({ pid: aPid, level: aLevel }) },
    killTree: async (aPid) => {
      killed.push(aPid)
      gates.get(aPid)?.die()
    },
    diag: (aLine) => lines.push(aLine),
    now: () => (clock += 10),
  })
  // Заглушка движка: «процесс» с PID живёт, пока тест его не завершит (finish) или пропуск не убьёт (killTree).
  const renderGnauralRange: GnauralRangeRenderFn = async (_aInput, aOut, aStart, aEnd, _aExtra, aHooks) => {
    calls += 1
    const pid = (nextPid += 1)
    const gate = new Promise<void>((aResolve, aReject) => {
      gates.set(pid, { finish: aResolve, die: () => aReject(new Error("process killed")) })
    })
    gate.catch(() => undefined)
    spawned.push(pid)
    pidByOut.set(aOut, pid)
    aHooks?.onSpawn?.(pid)
    await gate
    await writeFile(aOut, "chunk")
    return { firstFrame: Math.round(aStart * 44100), frameCount: Math.round((aEnd - aStart) * 44100) }
  }
  const source = new SpectrogramAudioSource({
    renderGnauralRange,
    renderPass: pass,
    renderDemand: { control: pass.control, owner: "socket-1" },
  } as ConstructorParameters<typeof SpectrogramAudioSource>[0])
  const waitSpawned = async (aCount: number): Promise<void> => {
    for (let i = 0; i < 400 && spawned.length < aCount; i += 1) await new Promise((r) => setTimeout(r, 5))
  }
  return {
    source, pass, file, dir, priorities, killed, lines,
    fileKey: projectIdentityKey(file),
    engineCalls: () => calls,
    spawnedPids: () => [...spawned],
    pidOf: (aOut) => pidByOut.get(aOut)!,
    finish: (aPid) => gates.get(aPid)?.finish(),
    waitSpawned,
  }
}

const startAll = (aRig: Rig) =>
  SOLO_SETS.map((solo, i) => {
    const p = aRig.source.renderRangeToWav(aRig.file, solo, 0, 10, join(aRig.dir, `chunk-${i}.wav`))
    p.catch(() => undefined)
    return p
  })

describe("ZAC-D7: кусок графика — через единый пропуск", () => {
  test("16 кусков: активная вкладка — живые; фон — idle, не обрываются; закрыта — брошенные, ≤ 2, старейшие оборваны", async () => {
    const rig = await makeRig()
    rig.pass.control.setFileState("socket-1", rig.fileKey, "active")
    const results = startAll(rig)
    await rig.waitSpawned(16)
    const pids = SOLO_SETS.map((_, i) => rig.pidOf(join(rig.dir, `chunk-${i}.wav`))) // в порядке вызовов

    // Живой спрос: обычный приоритет, потолка нет.
    expect(pids.length).toBe(16)
    expect(rig.priorities).toEqual([])
    expect(rig.pass.stats()).toEqual({ inFlight: 16, abandoned: 0 })

    // Вкладка в фоне: все 16 — idle, никто не оборван.
    rig.pass.control.setFileState("socket-1", rig.fileKey, "background")
    expect(rig.priorities.filter((p) => p.level === "idle").map((p) => p.pid).sort()).toEqual([...pids].sort())
    expect(rig.killed).toEqual([])
    expect(rig.pass.stats()).toEqual({ inFlight: 16, abandoned: 0 })

    // Вкладку закрыли: брошенные, потолок 2 — 14 старейших оборваны по PID, их ждущие получают RenderAbortedError.
    rig.pass.control.setFileState("socket-1", rig.fileKey, "closed")
    await new Promise((r) => setTimeout(r, 20))
    expect(rig.killed.sort()).toEqual(pids.slice(0, 14).sort())
    expect(rig.pass.stats()).toEqual({ inFlight: 2, abandoned: 2 })
    for (const r of results.slice(0, 14)) await expect(r).rejects.toBeInstanceOf(RenderAbortedError)

    // Два уцелевших (новейших) доходят до конца и отдают своё окно.
    rig.finish(pids[14]!)
    rig.finish(pids[15]!)
    expect(await results[14]).toEqual({ firstFrame: 0, frameCount: 441000 })
    expect(await results[15]).toEqual({ firstFrame: 0, frameCount: 441000 })

    // След пропуска: у куска своя метка, каждый рендер виден строкой «начат».
    const chunkLines = rig.lines.filter((l) => l.includes("кусок"))
    expect(chunkLines.filter((l) => l.includes("начат")).length).toBe(16)
    expect(chunkLines.some((l) => /понижен до idle \(фон\)/.test(l))).toBe(true)
    expect(chunkLines.some((l) => /ОБОРВАН брошенный/.test(l))).toBe(true)
    expect(chunkLines.some((l) => /solo=0,1/.test(l))).toBe(true)
  })

  test("кусок закрытой вкладки рождается брошенным — сразу idle и под потолком", async () => {
    const rig = await makeRig()
    const results = startAll(rig) // спрос вкладки на файл не активирован: брошенный с рождения
    await rig.waitSpawned(16)
    await new Promise((r) => setTimeout(r, 20))
    expect(rig.pass.stats()).toEqual({ inFlight: 2, abandoned: 2 })
    expect(rig.killed.length).toBe(14)
    const survivors = [14, 15].map((i) => rig.pidOf(join(rig.dir, `chunk-${i}.wav`)))
    expect(rig.killed.sort()).toEqual(SOLO_SETS.slice(0, 14).map((_, i) => rig.pidOf(join(rig.dir, `chunk-${i}.wav`))).sort())
    for (const pid of survivors) expect(rig.priorities).toContainEqual({ pid, level: "idle" })
    for (const pid of survivors) rig.finish(pid)
    await Promise.allSettled(results)
  })

  test("общий кусок (тот же путь) — один рендер движка, оба ждущих получают окно", async () => {
    const rig = await makeRig()
    rig.pass.control.setFileState("socket-1", rig.fileKey, "active")
    const out = join(rig.dir, "shared.wav")
    const a = rig.source.renderRangeToWav(rig.file, [1], 0, 10, out)
    const b = rig.source.renderRangeToWav(rig.file, [1], 0, 10, out)
    await rig.waitSpawned(1)
    await new Promise((r) => setTimeout(r, 20))
    expect(rig.engineCalls()).toBe(1)
    expect(rig.pass.waiterCount()).toBe(2)
    rig.finish(rig.spawnedPids()[0]!)
    expect(await a).toEqual({ firstFrame: 0, frameCount: 441000 })
    expect(await b).toEqual({ firstFrame: 0, frameCount: 441000 })
  })
})

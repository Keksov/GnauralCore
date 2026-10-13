// incremental-resynth IR9.1: the shared noise generator must be advanceable by N draws in one step,
// bit-identically to drawing N times.
//
// This is the gate that decides whether a schedule containing a pink-noise voice can be rendered by
// RANGE at all. Such a voice reads a single global generator twice per sample, so starting mid-file
// means starting mid-stream: either the generator can be positioned exactly, or the whole file has
// to be replayed and the ranged path is pointless.
//
// The check lives inside the exe (`--selftest-rand-jump`) and is driven from here, because the
// generator is Pascal. Re-deriving it in TypeScript would only ever test the re-derivation — the
// same reason the byte-identical range harness spawns the real renderer instead of modelling it.

import { describe, expect, test } from "bun:test"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-rand-jump.test.ts")

describe.skipIf(!canRun)("bbRandJump equals stepping the generator (IR9.1)", () => {
  test("exact for 0, 1, small n, and a whole file's worth of draws", async () => {
    const child = Bun.spawn([gnauralExePath, "--selftest-rand-jump"], {
      cwd: gnauralCwd,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const report = `${stdout}${stderr}`
    expect(report).toContain("rand-jump: all cases match")
    expect(`exit=${exitCode} ${stderr.trim()}`).toBe("exit=0 ")
    // The largest case is 1500 s of stereo pink noise (2 draws per sample) — the position a ranged
    // render of a long file actually has to reach.
    expect(report).toContain(`rand-jump n=${1500 * 44100 * 2} OK`)
  }, 60_000)
})

// QF3 (F-0071): the sandbox write fence's own decisions — containment of a write target and the
// user-data root that Settings may switch to. The handles that ask it (copy, rename, mkdir) are locked
// in project-store.test.ts / fs-browser-*.test.ts; the wiring in server.ts by T-07 (sandbox-check.ts).

import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { isInsideWriteFence, userDataRootFenceProblem } from "./write-fence"

const roots: string[] = []
const makeDir = async (aPrefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), aPrefix))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((aRoot) => rm(aRoot, { recursive: true, force: true }).catch(() => undefined)))
})

describe("isInsideWriteFence (QF3 / F-0071)", () => {
  test("no fence (empty root) allows everything — normal operation", () => {
    expect(isInsideWriteFence("", "C:\\anywhere\\x.gnaural")).toBe(true)
    expect(isInsideWriteFence("   ", "/anywhere/x")).toBe(true)
  })

  test("inside — also through folders that do not exist yet; outside — refused", async () => {
    const fence = await makeDir("qf3-wf-fence-")
    const outside = await makeDir("qf3-wf-outside-")
    expect(isInsideWriteFence(fence, join(fence, "new", "deeper", "x.gnaural"))).toBe(true)
    expect(isInsideWriteFence(fence, fence)).toBe(true)
    expect(isInsideWriteFence(fence, join(outside, "x.gnaural"))).toBe(false)
    expect(isInsideWriteFence(fence, join(fence, "..", "x.gnaural"))).toBe(false)
  })

  // Critic's remark 6: a folder whose name STARTS with two dots is inside the fence (isPathInsideBase).
  test("a folder named «..x» inside the fence is inside", async () => {
    const fence = await makeDir("qf3-wf-fence-")
    await mkdir(join(fence, "..x"))
    expect(isInsideWriteFence(fence, join(fence, "..x", "y.gnaural"))).toBe(true)
    expect(isInsideWriteFence(fence, join(fence, "..z"))).toBe(true)
  })

  test.if(process.platform === "win32")("a junction inside the fence that leads out of it is outside", async () => {
    const fence = await makeDir("qf3-wf-fence-")
    const outside = await makeDir("qf3-wf-outside-")
    await symlink(outside, join(fence, "link"), "junction")
    expect(isInsideWriteFence(fence, join(fence, "link", "x.gnaural"))).toBe(false)
    expect(isInsideWriteFence(fence, join(fence, "link", "new", "x.gnaural"))).toBe(false)
  })
})

describe("userDataRootFenceProblem — PATCH /api/project-settings under the fence (QF3, critic's remark 2)", () => {
  test("with a fence: a root outside it is refused with a reason; inside it and the default («») pass", async () => {
    const fence = await makeDir("qf3-wf-fence-")
    const outside = await makeDir("qf3-wf-outside-")
    const inside = join(fence, "userdata")
    await mkdir(inside)

    expect(userDataRootFenceProblem(fence, outside)).toMatch(/outside the sandbox write fence/)
    expect(userDataRootFenceProblem(fence, "C:\\")).not.toBeNull()
    expect(userDataRootFenceProblem(fence, inside)).toBeNull()
    expect(userDataRootFenceProblem(fence, "")).toBeNull()
    expect(userDataRootFenceProblem(fence, "  ")).toBeNull()
  })

  test("without a fence nothing is refused — the setting behaves as before QF3", async () => {
    const somewhere = await makeDir("qf3-wf-somewhere-")
    expect(userDataRootFenceProblem("", somewhere)).toBeNull()
    expect(userDataRootFenceProblem("", "C:\\")).toBeNull()
  })
})

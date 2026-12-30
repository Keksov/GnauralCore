// VL1.1 (plan docs/undo-versioned-log): unit conformance for the spec invariants S1–S5, S7,
// S10, S12 + segment rotation and chain reads. The byte-sweep crash harness (S6) is VL1.2 and
// the fuzz/oracle suite (S1–S9, S11) is VL1.3 — this file covers the directly-constructible
// cases one by one, in the project-store.test.ts fixture idiom.
import { closeSync, openSync } from "node:fs"
import { mkdtemp, readFile, readdir, rename, rm, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import {
  VERSION_LOG_REFS_FILE_NAME,
  createVersionLogStore,
  isVersionLogError,
  type VersionLogCommit,
  type VersionLogCommitInput,
  type VersionLogStore,
} from "./version-log-store"

const fixtureRoots: string[] = []
const makeLogDir = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "version-log-"))
  fixtureRoots.push(root)
  return join(root, "undo-log")
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises")
  await Promise.all(fixtureRoots.splice(0).map((aRoot) => rm(aRoot, { recursive: true, force: true }).catch(() => undefined)))
})

let atMsCounter = 1_000
const delta = (aCid: string, aParent: string | null, aPayload?: unknown): VersionLogCommitInput => {
  atMsCounter += 1
  return { cid: aCid, parent: aParent, type: "delta", atMs: atMsCounter, payload: aPayload ?? { v: aCid } }
}

const snapshot = (aCid: string, aParent: string | null): VersionLogCommitInput => {
  atMsCounter += 1
  return { cid: aCid, parent: aParent, type: "snapshot", atMs: atMsCounter, payload: { full: aCid } }
}

const expectLogError = async (aPromise: Promise<unknown>, aStatus: number): Promise<void> => {
  let caught: unknown = null
  try {
    await aPromise
  } catch (error) {
    caught = error
  }
  expect(isVersionLogError(caught)).toBe(true)
  expect(isVersionLogError(caught) ? caught.status : 0).toBe(aStatus)
}

/** Seed a fresh log with root -> a -> b (advanceMain). */
const seedThree = async (aStore: VersionLogStore, aDir: string): Promise<void> => {
  const result = await aStore.append(aDir, [delta("root", null), delta("a", "root"), delta("b", "a")], { advanceMain: true })
  expect(result.appended).toBe(3)
  expect(result.rejectedFrom).toBeNull()
}

describe("append + read back (S1, S4)", () => {
  test("commits round-trip with server-assigned increasing seq and survive a reopen", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    const chain = await store.readChain(dir, { from: "main" })
    expect(chain.commits.map((aCommit) => aCommit.cid)).toEqual(["b", "a", "root"])
    expect(chain.hasMore).toBe(false)

    const all = await store.listCommits(dir)
    expect(all.map((aCommit) => aCommit.seq)).toEqual([1, 2, 3])
    expect(all.map((aCommit) => aCommit.cid)).toEqual(["root", "a", "b"])

    store.forget(dir)
    const reloaded = await store.listCommits(dir)
    expect(reloaded).toEqual(all)
    expect((await store.getRefs(dir)).main).toBe("b")
  })

  test("seq keeps increasing across a reopen (S4)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    store.forget(dir)
    const result = await store.append(dir, [delta("c", "b")], { advanceMain: true })
    expect(result.appended).toBe(1)
    const all = await store.listCommits(dir)
    expect(all[all.length - 1]).toMatchObject({ cid: "c", seq: 4 })
  })

  test("appending never mutates earlier commits (S1)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)
    const before = structuredClone([...(await store.listCommits(dir))])

    await store.append(dir, [delta("c", "b")], { advanceMain: true })
    const after = await store.listCommits(dir)
    expect(after.slice(0, 3)).toEqual(before)
  })

  test("payload defaults to null and unicode payloads round-trip", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await store.append(dir, [{ cid: "r", parent: null, type: "meta", atMs: 1, payload: undefined }], {})
    await store.append(dir, [delta("u", "r", { text: "метка → 🎵 \"quoted\"" })], {})

    store.forget(dir)
    const all = await store.listCommits(dir)
    expect(all[0]?.payload).toBeNull()
    expect(all[1]?.payload).toEqual({ text: "метка → 🎵 \"quoted\"" })
  })
})

describe("idempotency (S2)", () => {
  test("re-appending the same batch is a no-op with identical final state", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    const batch = [delta("root", null), delta("a", "root"), delta("b", "a")]

    await store.append(dir, batch, { advanceMain: true })
    const firstState = { commits: await store.listCommits(dir), refs: await store.getRefs(dir) }

    const retry = await store.append(dir, batch, { advanceMain: true })
    expect(retry.appended).toBe(0)
    expect(retry.skipped).toBe(3)
    expect({ commits: await store.listCommits(dir), refs: await store.getRefs(dir) }).toEqual(firstState)
  })

  test("a mixed batch skips known commits and appends new ones", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    const result = await store.append(dir, [delta("b", "a"), delta("c", "b")], { advanceMain: true })
    expect(result.skipped).toBe(1)
    expect(result.appended).toBe(1)
    expect(result.refs.main).toBe("c")
  })
})

describe("chain integrity (S3)", () => {
  test("an unknown parent cuts the batch to the accepted prefix", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()

    const result = await store.append(dir, [delta("root", null), delta("x", "nope"), delta("y", "x")], { advanceMain: true })
    expect(result.appended).toBe(1)
    expect(result.rejectedFrom).toBe("x")
    expect(result.rejectedReason).toBe("unknown-parent")
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["root"])
    expect(result.refs.main).toBe("root")
  })

  test("a second root is rejected once the log is non-empty", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    const result = await store.append(dir, [delta("root2", null)], {})
    expect(result.appended).toBe(0)
    expect(result.rejectedFrom).toBe("root2")
  })

  test("parents may be satisfied by earlier commits of the same batch", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    const result = await store.append(dir, [delta("r", null), delta("m", "r"), delta("n", "m")], {})
    expect(result.appended).toBe(3)
    expect(result.rejectedFrom).toBeNull()
  })
})

describe("refs (S5)", () => {
  test("head moves independently of main; tags set/delete and survive a reopen", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    await store.putRefs(dir, { head: "a", tags: { До_эксперимента: "a", wip: "b" } })
    await store.putRefs(dir, { tags: { wip: null } })

    store.forget(dir)
    const refs = await store.getRefs(dir)
    expect(refs).toEqual({ main: "b", head: "a", tags: { До_эксперимента: "a" } })
  })

  test("unknown cids are rejected with 404 and nothing is applied", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    await expectLogError(store.putRefs(dir, { main: "ghost" }), 404)
    await expectLogError(store.putRefs(dir, { tags: { pin: "ghost" } }), 404)
    expect((await store.getRefs(dir)).main).toBe("b")
  })

  test("an invalid tag name rejects the whole patch atomically (400)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    await expectLogError(store.putRefs(dir, { head: "a", tags: { "bad name": "b" } }), 400)
    await expectLogError(store.putRefs(dir, { tags: { "": "b" } }), 400)
    await expectLogError(store.putRefs(dir, { tags: { [`${"x".repeat(65)}`]: "b" } }), 400)
    expect((await store.getRefs(dir)).head).toBeNull()
  })

  test("main can be cleared with null; advanceMain touches neither head nor tags", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)
    await store.putRefs(dir, { head: "a", tags: { pin: "root" } })

    await store.append(dir, [delta("c", "b")], { advanceMain: true })
    let refs = await store.getRefs(dir)
    expect(refs.main).toBe("c")
    expect(refs.head).toBe("a")
    expect(refs.tags).toEqual({ pin: "root" })

    refs = await store.putRefs(dir, { main: null })
    expect(refs.main).toBeNull()
  })

  test("advanceMain lands on the last batch cid even when the batch was fully skipped (retry)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    const batch = [delta("root", null), delta("a", "root")]
    await store.append(dir, batch, {})
    expect((await store.getRefs(dir)).main).toBeNull()

    const retry = await store.append(dir, batch, { advanceMain: true })
    expect(retry.appended).toBe(0)
    expect(retry.refs.main).toBe("a")
  })
})

describe("tolerant read (S7)", () => {
  test("a corrupt middle line cuts the log, preserves the remainder, and repoints refs", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await store.append(dir, [delta("r", null), delta("a", "r"), delta("b", "a"), delta("c", "b")], { advanceMain: true })

    const segments = (await readdir(dir)).filter((aName) => aName.endsWith(".jsonl"))
    expect(segments).toEqual(["seg-00000001.jsonl"])
    const filePath = join(dir, segments[0]!)
    const lines = (await readFile(filePath, "utf8")).split("\n")
    lines[2] = "{ this is not json"
    await writeFile(filePath, lines.join("\n"), "utf8")

    store.forget(dir)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["r", "a"])
    const refs = await store.getRefs(dir)
    expect(refs.main).toBe("a")

    const brokenFiles = (await readdir(dir)).filter((aName) => aName.includes(".broken-"))
    expect(brokenFiles.length).toBe(1)

    const appended = await store.append(dir, [delta("d", "a")], { advanceMain: true })
    expect(appended.appended).toBe(1)
    store.forget(dir)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["r", "a", "d"])
  })

  test("corruption in an early segment moves every later segment aside", async () => {
    const store = createVersionLogStore({ segmentMaxBytes: 1 })
    const dir = await makeLogDir()
    await store.append(dir, [delta("r", null), delta("a", "r"), delta("b", "a")], { advanceMain: true })
    expect((await readdir(dir)).filter((aName) => aName.endsWith(".jsonl")).length).toBe(3)

    await writeFile(join(dir, "seg-00000002.jsonl"), "garbage\n", "utf8")
    store.forget(dir)

    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["r"])
    const names = (await readdir(dir)).sort()
    expect(names.filter((aName) => aName.endsWith(".jsonl"))).toEqual(["seg-00000001.jsonl", "seg-00000002.jsonl"])
    expect(names.filter((aName) => aName.startsWith("seg-00000003.jsonl.broken-")).length).toBe(1)
    expect((await store.getRefs(dir)).main).toBe("r")
  })

  test("a corrupt first line yields an empty, usable log", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await store.append(dir, [delta("r", null)], { advanceMain: true })
    await writeFile(join(dir, "seg-00000001.jsonl"), "nonsense\n", "utf8")

    store.forget(dir)
    expect(await store.listCommits(dir)).toEqual([])
    expect((await store.getRefs(dir)).main).toBeNull()

    const result = await store.append(dir, [delta("fresh", null)], { advanceMain: true })
    expect(result.appended).toBe(1)
  })
})

describe("torn tail (S6 smoke — full byte sweep lives in VL1.2)", () => {
  test("a half-written last line is dropped and the next append continues cleanly", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    const filePath = join(dir, "seg-00000001.jsonl")
    const size = (await readFile(filePath)).length
    await truncate(filePath, size - 5)

    store.forget(dir)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["root", "a"])

    await store.append(dir, [delta("b2", "a")], { advanceMain: true })
    store.forget(dir)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["root", "a", "b2"])
  })

  test("a complete last line missing only its newline keeps the commit and repairs on append", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    const filePath = join(dir, "seg-00000001.jsonl")
    const size = (await readFile(filePath)).length
    await truncate(filePath, size - 1)

    store.forget(dir)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["root", "a", "b"])

    await store.append(dir, [delta("c", "b")], {})
    store.forget(dir)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["root", "a", "b", "c"])
  })
})

describe("segment rotation (VL-D3)", () => {
  test("tiny segments rotate per commit with monotonic names and read back correctly", async () => {
    const store = createVersionLogStore({ segmentMaxBytes: 1 })
    const dir = await makeLogDir()
    await store.append(dir, [delta("r", null), delta("a", "r")], { advanceMain: true })
    await store.append(dir, [delta("b", "a")], { advanceMain: true })

    const stats = await store.stats(dir)
    expect(stats.segments).toBe(3)
    expect(stats.commits).toBe(3)

    store.forget(dir)
    const chain = await store.readChain(dir, { from: "main" })
    expect(chain.commits.map((aCommit) => aCommit.cid)).toEqual(["b", "a", "r"])

    await store.append(dir, [delta("c", "b")], {})
    const names = (await readdir(dir)).filter((aName) => aName.endsWith(".jsonl")).sort()
    expect(names[names.length - 1]).toBe("seg-00000004.jsonl")
  })
})

describe("clear (S12)", () => {
  test("clear empties the log and a new root becomes appendable", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)
    await store.putRefs(dir, { tags: { pin: "a" } })

    await store.clear(dir)
    expect(await store.listCommits(dir)).toEqual([])
    expect(await store.getRefs(dir)).toEqual({ main: null, head: null, tags: {} })
    expect((await store.stats(dir)).bytes).toBe(0)

    const result = await store.append(dir, [delta("fresh", null)], { advanceMain: true })
    expect(result.appended).toBe(1)
  })

  test("clear on a never-created log is a no-op", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await store.clear(dir)
    expect(await store.listCommits(dir)).toEqual([])
  })
})

describe("per-commit sanity limit (S10)", () => {
  test("an oversized commit rejects the whole call atomically with 413", async () => {
    const store = createVersionLogStore({ commitMaxBytes: 200 })
    const dir = await makeLogDir()

    const batch = [delta("r", null), delta("big", "r", { blob: "x".repeat(500) })]
    await expectLogError(store.append(dir, batch, { advanceMain: true }), 413)
    expect(await store.listCommits(dir)).toEqual([])
    expect((await store.getRefs(dir)).main).toBeNull()
  })
})

describe("readChain options", () => {
  test("limit pages the chain and untilType stops at the first snapshot inclusively", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await store.append(
      dir,
      [snapshot("s0", null), delta("a", "s0"), snapshot("s1", "a"), delta("b", "s1"), delta("c", "b")],
      { advanceMain: true },
    )

    const page = await store.readChain(dir, { from: "main", limit: 2 })
    expect(page.commits.map((aCommit) => aCommit.cid)).toEqual(["c", "b"])
    expect(page.hasMore).toBe(true)

    const rest = await store.readChain(dir, { from: page.commits[page.commits.length - 1]!.parent!, limit: 10 })
    expect(rest.commits.map((aCommit) => aCommit.cid)).toEqual(["s1", "a", "s0"])
    expect(rest.hasMore).toBe(false)

    const adoption = await store.readChain(dir, { from: "main", untilType: "snapshot" })
    expect(adoption.commits.map((aCommit) => aCommit.cid)).toEqual(["c", "b", "s1"])
    expect(adoption.hasMore).toBe(true)
  })

  test("a null ref reads as an empty chain; an unknown cid is 404", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    const byHead = await store.readChain(dir, { from: "head" })
    expect(byHead.commits).toEqual([])
    expect(byHead.hasMore).toBe(false)

    await expectLogError(store.readChain(dir, { from: "ghost" }), 404)
  })
})

describe("input validation (400)", () => {
  test("malformed commit shapes are rejected before touching the log", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()

    const bad: unknown[] = [
      { cid: "", parent: null, type: "delta", atMs: 1, payload: null },
      { cid: "x".repeat(201), parent: null, type: "delta", atMs: 1, payload: null },
      { cid: "ok", parent: "", type: "delta", atMs: 1, payload: null },
      { cid: "ok", parent: null, type: "branch", atMs: 1, payload: null },
      { cid: "ok", parent: null, type: "delta", atMs: Number.NaN, payload: null },
    ]
    for (const input of bad) {
      await expectLogError(store.append(dir, [input as VersionLogCommitInput], {}), 400)
    }
    expect(await store.listCommits(dir)).toEqual([])
  })
})

describe("serialization smoke (S11 — the full check is the VL1.3 fuzz)", () => {
  test("two concurrent dependent appends serialize in call order", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()

    const [first, second] = await Promise.all([
      store.append(dir, [delta("r", null)], { advanceMain: true }),
      store.append(dir, [delta("a", "r")], { advanceMain: true }),
    ])
    expect(first.appended).toBe(1)
    expect(second.appended).toBe(1)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.seq)).toEqual([1, 2])
  })
})

describe("importLog (S15)", () => {
  test("a gc'd log (graft root, orphan, tags) round-trips byte-for-byte and stays appendable", async () => {
    const store = createVersionLogStore()
    const dirA = await makeLogDir()
    await store.append(
      dirA,
      [snapshot("s0", null), delta("a", "s0"), snapshot("s1", "a"), delta("b", "s1")],
      { advanceMain: true },
    )
    await store.append(dirA, [delta("orphan", "s1")], {})
    await store.putRefs(dirA, { head: "b", tags: { pin: "b" } })
    await store.gc(dirA, { maxCommits: 3 }) // removes the unprotected orphan, cuts s0/a, grafts s1
    const commits = await store.listCommits(dirA)
    const refs = await store.getRefs(dirA)
    expect(commits[0]).toMatchObject({ cid: "s1", parent: null }) // the graft root is in the bundle

    const dirB = await makeLogDir()
    await store.importLog(dirB, [...commits], refs)
    expect(await store.listCommits(dirB)).toEqual(commits)
    expect(await store.getRefs(dirB)).toEqual(refs)

    store.forget(dirB)
    const next = await store.append(dirB, [delta("c", "b")], { advanceMain: true })
    expect(next.appended).toBe(1)
    const all = await store.listCommits(dirB)
    expect(all[all.length - 1]!.seq).toBeGreaterThan(commits[commits.length - 1]!.seq)
  })

  test("an empty bundle restores the pristine state; junk is rejected with 400", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    await store.importLog(dir, [], { main: null, head: null, tags: {} })
    expect(await store.listCommits(dir)).toEqual([])
    expect(await store.getRefs(dir)).toEqual({ main: null, head: null, tags: {} })

    const good = { cid: "r", parent: null, type: "delta", atMs: 1, payload: null, seq: 1 } as const
    await expectLogError(store.importLog(dir, [good, { ...good, cid: "x", seq: 1 }], { main: null, head: null, tags: {} }), 400)
    await expectLogError(store.importLog(dir, [{ ...good, parent: "ghost" }], { main: null, head: null, tags: {} }), 400)
    await expectLogError(store.importLog(dir, [good], { main: "ghost", head: null, tags: {} }), 400)
  })
})

describe("foreign refs.json content", () => {
  test("an unreadable refs.json falls back to the newest commit", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)
    await writeFile(join(dir, VERSION_LOG_REFS_FILE_NAME), "not json at all", "utf8")

    store.forget(dir)
    const refs = await store.getRefs(dir)
    expect(refs.main).toBe("b")
    expect(refs.head).toBe("b")
    expect(refs.tags).toEqual({})
  })
})

describe("listBranches (undo-orphan-branches B1–B4)", () => {
  test("a linear log has no branches; an edit-after-undo fork lists the abandoned tail (B1)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir) // root -> a -> b, main=b
    expect(await store.listBranches(dir)).toEqual([])

    // Undo to `a`, edit anew: c forks off a, main moves — b becomes an abandoned tip.
    await store.append(dir, [delta("c", "a")], { advanceMain: true })
    const branches = await store.listBranches(dir)
    expect(branches.length).toBe(1)
    expect(branches[0]).toMatchObject({ tip: "b", forkParent: "a", commits: 1, exclusiveCommits: 1, snapshots: 0, tags: [] })

    // B1 partition + OB-D5: the branch view IS the existing chain read from its tip.
    const branchChain = await store.readChain(dir, { from: "b", limit: branches[0]!.commits })
    expect(branchChain.commits.map((aCommit) => aCommit.cid)).toEqual(["b"])
    expect((await store.listCommits(dir)).length).toBe(4) // line (3) + branch (1)
  })

  test("sub-branches of a shared prefix: flat tips each carry the prefix, exclusivity stops at the fork (B2, OB-D1)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir) // root -> a -> b (main=b)
    // Abandoned subtree off `a`: shared prefix c, then two sub-tips d and e (the wakeup Б3 shape).
    await store.append(dir, [delta("c", "a"), delta("d", "c")])
    await store.append(dir, [delta("e", "c")])

    const branches = await store.listBranches(dir)
    expect(branches.map((aBranch) => aBranch.tip)).toEqual(["e", "d"]) // newest tip first
    const byTip = new Map(branches.map((aBranch) => [aBranch.tip, aBranch]))
    expect(byTip.get("d")).toMatchObject({ forkParent: "a", commits: 2, exclusiveCommits: 1 })
    expect(byTip.get("e")).toMatchObject({ forkParent: "a", commits: 2, exclusiveCommits: 1 })
  })

  test("time range, snapshot count and tag badges summarize the chain; a tagged branch stays listed (B4, OB-D4)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir) // main=b
    await store.append(dir, [snapshot("s1", "b"), delta("x", "s1")]) // abandoned continuation of b
    await store.putRefs(dir, { tags: { keep: "s1" } })

    const branches = await store.listBranches(dir)
    expect(branches.length).toBe(1)
    expect(branches[0]).toMatchObject({ tip: "x", forkParent: "b", commits: 2, exclusiveCommits: 2, snapshots: 1, tags: ["keep"] })

    const all = await store.listCommits(dir)
    const s1 = all.find((aCommit) => aCommit.cid === "s1")!
    const x = all.find((aCommit) => aCommit.cid === "x")!
    expect(branches[0]!.fromMs).toBe(s1.atMs)
    expect(branches[0]!.toMs).toBe(x.atMs)
  })

  test("a graft-rooted orphan chain forks from null (B3)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    const stored = (aCid: string, aParent: string | null, aSeq: number): VersionLogCommit => {
      return { cid: aCid, parent: aParent, type: "delta", atMs: aSeq * 10, payload: { v: aCid }, seq: aSeq }
    }
    await store.importLog(
      dir,
      [stored("A", null, 1), stored("B", "A", 2), stored("C", null, 3), stored("D", "C", 4)],
      { main: "B", head: null, tags: {} },
    )

    const branches = await store.listBranches(dir)
    expect(branches.length).toBe(1)
    expect(branches[0]).toMatchObject({ tip: "D", forkParent: null, commits: 2, exclusiveCommits: 2 })
  })

  test("a side snapshot reachable via head belongs to the line, not to a branch (OB-D4)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir) // main=b
    await store.append(dir, [snapshot("side", "a")]) // mid-history save snapshot off the line
    await store.putRefs(dir, { head: "side" })
    expect(await store.listBranches(dir)).toEqual([])
  })
})

describe("deleteBranch (undo-orphan-branches B5–B7)", () => {
  /** root -> a -> b (main=b) + abandoned subtree off `a`: shared prefix c with sub-tips d, e. */
  const seedForked = async (aStore: VersionLogStore, aDir: string): Promise<void> => {
    await seedThree(aStore, aDir)
    await aStore.append(aDir, [delta("c", "a"), delta("d", "c")])
    await aStore.append(aDir, [delta("e", "c")])
  }

  test("deletes exactly the exclusive suffix; the shared prefix goes to the last sub-branch (B5)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedForked(store, dir)
    const seqBefore = new Map((await store.listCommits(dir)).map((aCommit) => [aCommit.cid, aCommit.seq]))

    // d shares c with e — only d itself goes.
    expect(await store.deleteBranch(dir, "d")).toBe(1)
    const afterD = await store.listBranches(dir)
    expect(afterD.map((aBranch) => aBranch.tip)).toEqual(["e"])
    expect(afterD[0]).toMatchObject({ forkParent: "a", commits: 2, exclusiveCommits: 2 })

    // The line and the surviving branch are untouched, seqs preserved byte-for-byte.
    const chain = await store.readChain(dir, { from: "main" })
    expect(chain.commits.map((aCommit) => aCommit.cid)).toEqual(["b", "a", "root"])
    for (const commit of await store.listCommits(dir)) {
      expect(commit.seq).toBe(seqBefore.get(commit.cid)!)
    }

    // e is now the only child of c — deleting it takes the prefix along.
    expect(await store.deleteBranch(dir, "e")).toBe(2)
    expect(await store.listBranches(dir)).toEqual([])
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["root", "a", "b"])
  })

  test("404 for an unknown cid, 409 for a line commit or a mid-branch commit (B5)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedForked(store, dir)

    await expectLogError(store.deleteBranch(dir, "ghost"), 404)
    await expectLogError(store.deleteBranch(dir, "b"), 409) // line tip
    await expectLogError(store.deleteBranch(dir, "c"), 409) // has children — not a tip
    expect((await store.listCommits(dir)).length).toBe(6)
  })

  test("a tag inside the exclusive suffix refuses the deletion; a tag on the shared prefix does not (B6)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedForked(store, dir)
    await store.putRefs(dir, { tags: { pin: "c" } })

    // c is SHARED between d and e — it is not in d's exclusive suffix, so d deletes fine.
    expect(await store.deleteBranch(dir, "d")).toBe(1)

    // Now c is exclusive to e and tagged: the whole deletion is refused, nothing changes.
    const before = (await store.listCommits(dir)).map((aCommit) => aCommit.cid)
    await expectLogError(store.deleteBranch(dir, "e"), 409)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(before)
    expect((await store.listBranches(dir)).map((aBranch) => aBranch.tip)).toEqual(["e"])

    // Untag — the deletion goes through and takes the prefix.
    await store.putRefs(dir, { tags: { pin: null } })
    expect(await store.deleteBranch(dir, "e")).toBe(2)
    expect(await store.listBranches(dir)).toEqual([])
  })

  test("the deletion survives a reopen and can empty a refs-less log entirely (B7)", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedForked(store, dir)
    expect(await store.deleteBranch(dir, "d")).toBe(1)

    store.forget(dir)
    expect((await store.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["root", "a", "b", "c", "e"])
    expect((await store.listBranches(dir)).map((aBranch) => aBranch.tip)).toEqual(["e"])
    const refs = await store.getRefs(dir)
    expect(refs.main).toBe("b")

    // A detached pair with no refs at all deletes down to an empty log that accepts a new root.
    const dir2 = await makeLogDir()
    const stored = (aCid: string, aParent: string | null, aSeq: number): VersionLogCommit => {
      return { cid: aCid, parent: aParent, type: "delta", atMs: aSeq * 10, payload: { v: aCid }, seq: aSeq }
    }
    await store.importLog(dir2, [stored("C", null, 1), stored("D", "C", 2)], { main: null, head: null, tags: {} })
    expect(await store.deleteBranch(dir2, "D")).toBe(2)
    expect(await store.listCommits(dir2)).toEqual([])
    const reborn = await store.append(dir2, [delta("fresh", null)], { advanceMain: true })
    expect(reborn.appended).toBe(1)
    expect(reborn.rejectedFrom).toBeNull()
  })
})

// F-0013 (владелец, 2026-08-10): «через меню настройки удалить проект и кеш … подвинуть точку и
// быстро выйти … открыть файл — точка передвинута правильно, но журнал пуст».
//
// Механизм с его машины: каталог лога исчез с диска, пока бэкенд был ЖИВ (Mode=dev, bun --watch
// живёт сутками), состояние осталось в памяти — и следующий append проверил родителя ПО ПАМЯТИ,
// принял коммит и создал файл заново из ОДНОЙ осиротевшей строки (parent от прошлой сессии,
// seq=20). При следующем открытии загрузчик отрезал такой сегмент по байту 0 — журнал стал пуст.
//
// Замок держит ДВЕ стороны: (1) состояние не имеет права переживать исчезновение лога с диска;
// (2) обычная работа при этом не должна дешеветь — кэш продолжает работать, пока файлы на месте.
describe("состояние не переживает исчезновение лога с диска (F-0013)", () => {
  test("после удаления каталога лога append НЕ пишет осиротевший коммит", async () => {
    const { rm } = await import("node:fs/promises")
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)

    // Каталог проекта удалён снаружи (у владельца — пунктом меню «Удалить проект»).
    await rm(dir, { recursive: true, force: true })

    // Следующая правка: родитель есть только в памяти.
    const result = await store.append(dir, [delta("c", "b")], { advanceMain: true })
    expect(result.rejectedFrom).toBe("c") // отвергнут: на диске такого родителя нет

    // Файл, если и создан, не должен начинаться с осиротевшего коммита: свежее хранилище
    // (перезапуск программы) обязано прочитать журнал без карантина.
    const fresh = createVersionLogStore()
    const chain = await fresh.readChain(dir, { from: "main", limit: 100 })
    expect(chain.commits.length).toBe(0)
    const files = await readdir(dir).catch(() => [] as string[])
    expect(files.filter((aName) => aName.includes(".broken"))).toEqual([])
  })

  test("после удаления лога клиент может начать заново — новая база принимается", async () => {
    const { rm } = await import("node:fs/promises")
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)
    await rm(dir, { recursive: true, force: true })

    // Клиент, получив отказ, переотправляет базовый снимок (parent = null) и дельты поверх него.
    const rebuilt = await store.append(dir, [snapshot("base2", null), delta("c", "base2")], { advanceMain: true })
    expect(rebuilt.rejectedFrom).toBeNull()
    expect(rebuilt.appended).toBe(2)

    const fresh = createVersionLogStore()
    const chain = await fresh.readChain(dir, { from: "main", limit: 100 })
    expect(chain.commits.map((aCommit) => aCommit.cid).sort()).toEqual(["base2", "c"])
  })

  test("НЕГАТИВНЫЙ: пока файлы на месте, кэш состояния работает как раньше", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)
    // Ничего не удаляем: продолжение цепочки по памяти обязано проходить без перечитывания.
    const result = await store.append(dir, [delta("c", "b")], { advanceMain: true })
    expect(result.rejectedFrom).toBeNull()
    expect(result.appended).toBe(1)
    expect((await store.stats(dir)).commits).toBe(4)
  })
})

// --- new-project NP2.3 (NP-D5): дренаж очереди перед переездом каталога -----------------------
//
// Папку проекта переименовывают снаружи (`fs.rename`), а записи журнала асинхронны. Поставленный
// ранее append доедет до диска уже посреди переименования и воссоздаст СТАРЫЙ каталог — с ним
// вернётся и F-0013 (журнал, которого нет, продолжается по памяти). `quiesce` — единственный
// способ узнать, что очередь этого каталога пуста, не ставя в неё новой работы и не поднимая
// состояние с диска.
describe("quiesce — дренаж очереди каталога (NP2.3 / NP-D5)", () => {
  test("два append БЕЗ await: после quiesce оба уже на диске", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()

    // Намеренно без await — ровно так их ставит сервер: ручка отвечает, запись доезжает позже.
    const first = store.append(dir, [snapshot("base", null)], { advanceMain: true })
    const second = store.append(dir, [delta("step", "base")], { advanceMain: true })

    await store.quiesce(dir)

    // Свежее хранилище читает ТОЛЬКО диск: кэш того стора, чью очередь мы ждали, тут не подскажет.
    const fresh = createVersionLogStore()
    expect((await fresh.listCommits(dir)).map((aCommit) => aCommit.cid)).toEqual(["base", "step"])
    expect((await fresh.getRefs(dir)).main).toBe("step")

    await Promise.all([first, second])
  })

  test("каталога журнала ещё нет — quiesce просто возвращается и ничего не создаёт", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()

    // Переименовать можно и проект без единой правки: пустая очередь не имеет права ни повиснуть,
    // ни завести каталог журнала по дороге.
    await store.quiesce(dir)
    expect(await readdir(dir).catch(() => null)).toBeNull()
  })
})

// --- long-file-journal LFJ1.2 (F-0152, LFJ-D5): файл журнала занят другой программой ----------
//
// Владелец 2026-12-24: «Сервер сам повторяет запись, как уже делает для файла проекта». На Windows `rename` поверх файла
// отказывает EPERM, пока цель открыта кем угодно, хоть на чтение (антивирус, резервное копирование); до правки append
// отвечал 500 с первой же попытки, хотя коммит уже лежал в сегменте. Держатель — настоящий хэндл на чтение, как в QF8
// (project-store.test.ts). Только Windows: на POSIX `rename` поверх открытого файла проходит всегда, и замок прошёл бы сам.
describe("LFJ1.2 (F-0152): запись журнала, пока его файл держат на чтение", () => {
  /** Держать aTarget открытым на чтение. Предпосылка проверяется на месте, а не по памяти: пока держат, голый `rename`
   *  поверх цели отказывает — без неё зелёное ниже ничего бы не значило. `release` повторно — ничего. */
  const hold = async (aDir: string, aTarget: string): Promise<{ released: () => boolean; release: () => void }> => {
    const handle = openSync(aTarget, "r")
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      closeSync(handle)
    }
    const probe = join(aDir, "lfj-probe.tmp")
    await writeFile(probe, "{}")
    const code = await rename(probe, aTarget).then(() => "renamed", (aError: { code?: string }) => aError.code ?? "?")
    await rm(probe, { force: true })
    if (code !== "EPERM") release()
    expect(code).toBe("EPERM")
    return { released: () => released, release }
  }

  const rejectionOf = async (aPromise: Promise<unknown>): Promise<{ message: string; elapsedMs: number }> => {
    const startedAt = Date.now()
    const message = await aPromise.then(() => "resolved", (aError: unknown) => aError instanceof Error ? aError.message : String(aError))
    return { message, elapsedMs: Date.now() - startedAt }
  }

  const tempLeftovers = async (aDir: string): Promise<string[]> =>
    (await readdir(aDir)).filter((aName) => aName.startsWith("."))

  const mainOnDisk = async (aDir: string): Promise<unknown> =>
    (JSON.parse(await readFile(join(aDir, VERSION_LOG_REFS_FILE_NAME), "utf8")) as { main: unknown }).main

  const cidsOnDisk = async (aDir: string): Promise<string[]> =>
    (await createVersionLogStore().listCommits(aDir)).map((aCommit) => aCommit.cid)

  test.if(process.platform === "win32")("refs.json отпустили через 60 мс — append повторяет и проходит, указатель обновлён", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)
    const refs = join(dir, VERSION_LOG_REFS_FILE_NAME)
    const holder = await hold(dir, refs)
    setTimeout(holder.release, 60)
    try {
      const result = await store.append(dir, [delta("c", "b")], { advanceMain: true })
      // Прошёл ПОСЛЕ ухода держателя, а не в обход него.
      expect(holder.released()).toBe(true)
      expect(result).toMatchObject({ appended: 1, skipped: 0, rejectedFrom: null })
    } finally {
      holder.release()
    }
    expect(await mainOnDisk(dir)).toBe("c")
    expect(await cidsOnDisk(dir)).toEqual(["root", "a", "b", "c"])
    expect(await tempLeftovers(dir)).toEqual([])
  })

  test.if(process.platform === "win32")("refs.json не отпускают — отказ с кодом за ограниченный срок, коммит на диске; повтор с тем же cid двигает указатель", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    await seedThree(store, dir)
    const refs = join(dir, VERSION_LOG_REFS_FILE_NAME)
    const step = delta("c", "b")
    const holder = await hold(dir, refs)
    try {
      const refusal = await rejectionOf(store.append(dir, [step], { advanceMain: true }))
      expect(refusal.message).toMatch(/\bEPERM\b/)
      expect({ retried: refusal.elapsedMs >= 600, bounded: refusal.elapsedMs < 5_000 }).toEqual({ retried: true, bounded: true })
      expect(await tempLeftovers(dir)).toEqual([])
    } finally {
      holder.release()
    }
    expect(await mainOnDisk(dir)).toBe("b")
    expect(await cidsOnDisk(dir)).toEqual(["root", "a", "b", "c"])

    // Так повторяет клиент: коммит уже есть, дописывается только указатель.
    expect(await store.append(dir, [step], { advanceMain: true })).toMatchObject({ appended: 0, skipped: 1, rejectedFrom: null })
    expect(await mainOnDisk(dir)).toBe("c")
    // Очередь журнала отказом не заклинило.
    await store.append(dir, [delta("d", "c")], { advanceMain: true })
    expect(await mainOnDisk(dir)).toBe("d")
    expect(await cidsOnDisk(dir)).toEqual(["root", "a", "b", "c", "d"])
  })

  /** root -> s1 -> d1 и лишняя ветка x: сборка с maxCommits 2 оставляет s1, d1. */
  const seedForGc = async (aStore: VersionLogStore, aDir: string): Promise<string> => {
    await aStore.append(aDir, [snapshot("root", null), snapshot("s1", "root"), delta("d1", "s1")], { advanceMain: true })
    await aStore.append(aDir, [delta("x", "root")], {})
    return join(aDir, "seg-00000001.jsonl")
  }

  test.if(process.platform === "win32")("сборка журнала: сегмент отпустили через 60 мс — повторяет и проходит", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    const segment = await seedForGc(store, dir)
    const holder = await hold(dir, segment)
    setTimeout(holder.release, 60)
    try {
      expect(await store.gc(dir, { maxCommits: 2 })).toMatchObject({ commits: 2, orphans: 0 })
      expect(holder.released()).toBe(true)
    } finally {
      holder.release()
    }
    expect(await cidsOnDisk(dir)).toEqual(["s1", "d1"])
    expect(await tempLeftovers(dir)).toEqual([])
  })

  test.if(process.platform === "win32")("сборка журнала: сегмент не отпускают — отказ с кодом, журнал прежний, копии рядом нет; потом сборка проходит", async () => {
    const store = createVersionLogStore()
    const dir = await makeLogDir()
    const segment = await seedForGc(store, dir)
    const before = await readFile(segment, "utf8")
    const holder = await hold(dir, segment)
    try {
      const refusal = await rejectionOf(store.gc(dir, { maxCommits: 2 }))
      expect(refusal.message).toMatch(/\bEPERM\b/)
      expect({ retried: refusal.elapsedMs >= 600, bounded: refusal.elapsedMs < 5_000 }).toEqual({ retried: true, bounded: true })
      expect(await readFile(segment, "utf8")).toBe(before)
      expect(await tempLeftovers(dir)).toEqual([])
    } finally {
      holder.release()
    }
    await store.append(dir, [delta("d2", "d1")], { advanceMain: true })
    expect(await store.gc(dir, { maxCommits: 3 })).toMatchObject({ commits: 3, orphans: 0 })
    expect(await cidsOnDisk(dir)).toEqual(["s1", "d1", "d2"])
  })
})

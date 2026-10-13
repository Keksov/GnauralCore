// FB1.5 (file-browser plan): LocalFsProvider coverage — temp-tree listing, parent boundaries, the
// hidden-file filter, stat on files/dirs/absent paths, and OS-aware roots (a Windows drive letter
// when on win32).

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, mkdir, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { platform, tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"

import { createLocalFsProvider } from "./fs-browser-local"
import { localFolderNameProblem } from "./local-name-rule"
import { FsCreateDirError, type FsCreateDirFailure } from "./fs-browser-provider"
import { configureDiagnosticsDir } from "./diagnostics-dir"

// GCY3.5 (gnauralcity, GCY-D26): the provider's fs-browser.log goes to the diagnostics directory the
// HOST configures (diagnostics-dir.ts) — unset, a write throws. This suite gets its own temp one;
// before the move the log sat at import.meta.dir/var, so this suite appended to the owner's live
// MindWaveCore/server/var/fs-browser.log.
let diagDir = ""
beforeAll(async () => {
  diagDir = await mkdtemp(join(tmpdir(), "fs-browser-diag-"))
  configureDiagnosticsDir(diagDir)
})
afterAll(async () => {
  await rm(diagDir, { recursive: true, force: true }).catch(() => undefined)
})

const roots: string[] = []

const makeTree = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "fs-browser-"))
  roots.push(root)
  await mkdir(join(root, "sub"), { recursive: true })
  await writeFile(join(root, "song.wav"), Buffer.alloc(120, 1))
  await writeFile(join(root, "notes.TXT"), Buffer.alloc(30, 1))
  await writeFile(join(root, ".hidden"), Buffer.alloc(10, 1))
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }).catch(() => undefined)))
})

describe("LocalFsProvider (FB1.2)", () => {
  test("listDir returns dirs and files with kind/size/ext; hides dotfiles by default", async () => {
    const root = await makeTree()
    const provider = createLocalFsProvider()

    const result = await provider.listDir(root)
    const byName = new Map(result.entries.map((e) => [e.name, e]))

    expect(byName.has(".hidden")).toBe(false)
    expect(byName.get("sub")?.isDir).toBe(true)
    expect(byName.get("sub")?.kind).toBe("dir")
    expect(byName.get("sub")?.size).toBe(0)

    const wav = byName.get("song.wav")
    expect(wav?.isDir).toBe(false)
    expect(wav?.kind).toBe("file")
    expect(wav?.size).toBe(120)
    expect(wav?.ext).toBe("wav")

    // Extension is lowercased regardless of the on-disk casing.
    expect(byName.get("notes.TXT")?.ext).toBe("txt")
  })

  test("listDir includes dotfiles when showHidden is set", async () => {
    const root = await makeTree()
    const provider = createLocalFsProvider()

    const result = await provider.listDir(root, { showHidden: true })
    expect(result.entries.some((e) => e.name === ".hidden")).toBe(true)
  })

  test("listDir reports the parent dir, and null at a root boundary", async () => {
    const root = await makeTree()
    const provider = createLocalFsProvider()

    const sub = await provider.listDir(join(root, "sub"))
    expect(sub.parent).toBe(root)

    const roots = await provider.listRoots()
    expect(roots.length).toBeGreaterThan(0)
    const anchor = roots[0]!
    const atRoot = await provider.listDir(anchor.path)
    // A drive root / '/' has no parent to climb to.
    if (anchor.kind === "drive" || anchor.kind === "root") {
      expect(atRoot.parent).toBeNull()
    }
  })

  test("stat classifies a file, a dir, and an absent path", async () => {
    const root = await makeTree()
    const provider = createLocalFsProvider()

    const fileStat = await provider.stat(join(root, "song.wav"))
    expect(fileStat.exists).toBe(true)
    expect(fileStat.isFile).toBe(true)
    expect(fileStat.size).toBe(120)

    const dirStat = await provider.stat(join(root, "sub"))
    expect(dirStat.isDir).toBe(true)

    const missing = await provider.stat(join(root, "nope.xyz"))
    expect(missing.exists).toBe(false)
  })

  test("listRoots is OS-aware", async () => {
    const provider = createLocalFsProvider()
    const rootList = await provider.listRoots()
    expect(rootList.length).toBeGreaterThan(0)

    if (platform() === "win32") {
      const drive = rootList.find((r) => r.kind === "drive")
      expect(drive).toBeDefined()
      expect(drive!.path).toMatch(/^[A-Z]:\\$/)
    } else {
      expect(rootList.some((r) => r.kind === "root" && r.path === "/")).toBe(true)
    }
  })
})

// NP7.16 (NP-D47): «Создать папку» — the browser's only write. One folder, in an existing parent,
// with the provider's own reason on every refusal and NOTHING left on disk by a refusal.

/** The refusal's reason, or "created" when the call did not refuse. */
const createOutcome = async (aParent: string, aName: string): Promise<FsCreateDirFailure | "created"> => {
  try {
    await createLocalFsProvider().createDir(aParent, aName)
    return "created"
  } catch (error) {
    if (error instanceof FsCreateDirError) return error.reason
    throw error
  }
}

/** A drive letter this machine does not have (Windows), or null. */
const missingDriveLetter = (): string | null => {
  for (const letter of "QRSTUVWXYZ") {
    if (!existsSync(`${letter}:\\`)) return letter
  }
  return null
}

describe("LocalFsProvider.createDir (NP7.16, NP-D47)", () => {
  test("creates ONE folder in the existing parent and describes it like a listing would", async () => {
    const root = await makeTree()
    const entry = await createLocalFsProvider().createDir(root, "Новая папка")

    expect(entry.name).toBe("Новая папка")
    expect(entry.path).toBe(join(root, "Новая папка"))
    expect(entry.isDir).toBe(true)
    expect(entry.kind).toBe("dir")
    expect(entry.ext).toBe("")
    expect((await stat(join(root, "Новая папка"))).isDirectory()).toBe(true)
    // The listing now shows it — the very thing the dialog re-lists after creating.
    const listed = await createLocalFsProvider().listDir(root)
    expect(listed.entries.some((e) => e.name === "Новая папка" && e.isDir)).toBe(true)
  })

  test("a name that is taken — by a folder OR a file — is refused as «exists»", async () => {
    const root = await makeTree()
    expect(await createOutcome(root, "sub")).toBe("exists")
    expect(await createOutcome(root, "song.wav")).toBe("exists")
    // Windows names are case-insensitive: «SUB» is the same folder.
    if (platform() === "win32") expect(await createOutcome(root, "SUB")).toBe("exists")
  })

  test("a parent that is gone (or is a file) is refused — and NOT re-created along the way", async () => {
    const root = await makeTree()
    expect(await createOutcome(join(root, "gone"), "x")).toBe("parent-missing")
    expect(existsSync(join(root, "gone"))).toBe(false)
    expect(await createOutcome(join(root, "song.wav"), "x")).toBe("parent-missing")
  })

  test("a relative parent is refused — it would resolve against the server's own cwd", async () => {
    expect(await createOutcome("relative\\dir", "x")).toBe("invalid-path")
    expect(existsSync(join(process.cwd(), "relative"))).toBe(false)
  })

  test("a drive that is not there is «unavailable», not «parent missing»", async () => {
    if (platform() !== "win32") return
    const letter = missingDriveLetter()
    if (letter === null) {
      console.warn("· createDir: no free drive letter Q..Z — the «unavailable» branch is not measured here")
      return
    }
    // Measured (Bun 1.3.13): mkdir on a missing drive answers ENOENT, exactly like a missing parent.
    expect(await createOutcome(`${letter}:\\`, "x")).toBe("unavailable")
    expect(await createOutcome(`${letter}:\\deep\\er`, "x")).toBe("unavailable")
  })

  test("a parent that may not be written to is «access»", async () => {
    if (platform() !== "win32") return
    const root = await makeTree()
    const locked = join(root, "locked")
    await mkdir(locked)
    // Deny «create folder / append» (AD) and «create file» (WD) only — the full W would also deny
    // listing the folder (measured on NP7.3's probe). The same icacls move as scenario-np34.
    const denied = spawnSync("icacls", [locked, "/deny", "*S-1-1-0:(WD,AD)"], { stdio: "ignore" }).status === 0
    try {
      if (!denied) {
        console.warn("· createDir: icacls did not set the deny — the «access» branch is not measured here")
        return
      }
      expect(await createOutcome(locked, "x")).toBe("access")
      expect(await readdir(locked)).toEqual([])
    } finally {
      if (denied) spawnSync("icacls", [locked, "/remove:d", "*S-1-1-0"], { stdio: "ignore" })
    }
  })
})

describe("LocalFsProvider.createDir — the folder NAME is judged by the provider (NP7.16)", () => {
  // THE TEETH OF THIS BLOCK, measured before it was written: Bun's mkdir CREATES «CON» and «td.»
  // literally (long-path prefix, no Win32 normalization), so without the provider's own rule these
  // names would end up on disk as folders no ordinary program can open or delete.
  const WINDOWS_BAD: readonly string[] = [
    "", ".", "..",
    "CON", "con", "Nul.txt", "COM1", "lpt9.tar.gz",
    "td.", "trailing ", "a?b", "a*b", "a<b", "a>b", "a|b", 'a"b', "a:b",
    "a/b", "a\\b", `ctl${String.fromCharCode(1)}`,
    "x".repeat(256),
  ]
  const GOOD: readonly string[] = ["Новая папка", ".hidden-dir", " leading space", "a.b.c", "x".repeat(255), "CONSOLE", "COM10"]

  test("every bad name is refused as «invalid-name» and leaves NOTHING on disk", async () => {
    if (platform() !== "win32") return
    const root = await makeTree()
    const before = (await readdir(root)).sort()
    const refused: string[] = []
    for (const name of WINDOWS_BAD) {
      if ((await createOutcome(root, name)) !== "invalid-name") refused.push(JSON.stringify(name))
    }
    expect(refused).toEqual([])
    expect((await readdir(root)).sort()).toEqual(before)
  })

  test("legal names pass the rule (a leading dot or space is legal for a FOLDER on Windows)", () => {
    expect(GOOD.filter((name) => localFolderNameProblem(name) !== null)).toEqual([])
  })

  test("the rule names a reason for every bad name (the log carries it, the UI never shows it)", () => {
    if (platform() !== "win32") return
    expect(WINDOWS_BAD.filter((name) => localFolderNameProblem(name) === null)).toEqual([])
  })
})

// QF3 (F-0071): the uitest sandbox's write fence (MW_WRITE_FENCE) holds «Создать папку» too. Before
// QF3 NP7.2 measured 201 for a folder outside the fence while reading that very folder answered 403.

/** Like createOutcome, through a provider built with the given fence. */
const fencedOutcome = async (aFence: string | undefined, aParent: string, aName: string): Promise<FsCreateDirFailure | "created"> => {
  try {
    await createLocalFsProvider({ writeFenceRoot: aFence }).createDir(aParent, aName)
    return "created"
  } catch (error) {
    if (error instanceof FsCreateDirError) return error.reason
    throw error
  }
}

describe("LocalFsProvider.createDir — the sandbox write fence (QF3 / F-0071)", () => {
  test("outside the fence: «access», and nothing on disk; inside it (also one level down): created", async () => {
    const fence = await makeTree()
    const outside = await makeTree()
    const outsideBefore = (await readdir(outside)).sort()

    expect(await fencedOutcome(fence, outside, "mkdir-outside-fence")).toBe("access")
    expect((await readdir(outside)).sort()).toEqual(outsideBefore)

    // Teeth: the same fenced provider creates where it may.
    expect(await fencedOutcome(fence, fence, "inside")).toBe("created")
    expect(await fencedOutcome(fence, join(fence, "sub"), "deeper")).toBe("created")
    expect(existsSync(join(fence, "sub", "deeper"))).toBe(true)
  })

  test("a junction inside the fence that leads out of it is outside", async () => {
    if (platform() !== "win32") return
    const fence = await makeTree()
    const outside = await makeTree()
    const outsideBefore = (await readdir(outside)).sort()
    await symlink(outside, join(fence, "link"), "junction")

    expect(await fencedOutcome(fence, join(fence, "link"), "through-the-link")).toBe("access")
    expect((await readdir(outside)).sort()).toEqual(outsideBefore)
  })

  test("no fence (unset or empty) — created anywhere, exactly as before QF3", async () => {
    const somewhere = await makeTree()
    expect(await fencedOutcome(undefined, somewhere, "no-fence")).toBe("created")
    expect(await fencedOutcome("", somewhere, "empty-fence")).toBe("created")
    expect(await createOutcome(somewhere, "default-provider")).toBe("created")
  })
})

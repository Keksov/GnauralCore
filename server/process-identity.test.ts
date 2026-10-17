// loopback-guard-patch-temp LGT2.2 (F-0104, QA-I81, LGT-D7): МЕТКА ПРОЦЕССА И ПОДБОР КАТАЛОГОВ МЁРТВЫХ.
//
// Смерть сервера по `taskkill /F` (дев-наблюдатель, сбой) не перехватить — его временные куски убирает
// следующий старт. Ошибка признака «процесс мёртв» в одну сторону оставляет мусор навсегда, в другую —
// сносит куски ЖИВОГО соседа на общем корне данных. Поэтому признак — pid И момент создания, и случаи здесь
// настоящие: живой и завершившийся процессы — дочерние процессы теста, не подделки.

import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { currentProcessTag, isProcessTagLive, liveProcessStartStamp, parseProcessTag, reapDeadProcessDirs } from "./process-identity"

const root = mkdtempSync(join(tmpdir(), "lgt22-identity-"))
const children: Bun.Subprocess[] = []
afterAll(() => {
  for (const child of children) child.kill()
  rmSync(root, { recursive: true, force: true })
})

/** Дочерний процесс, живущий, пока у него открыт stdin, — и его метка, снятая, пока он жив. */
const spawnChild = (): { readonly child: Bun.Subprocess<"pipe">; readonly tag: string } => {
  const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
  children.push(child)
  const stamp = liveProcessStartStamp(child.pid)
  if (stamp === null) throw new Error(`дочерний процесс ${child.pid} не виден живым`)
  return { child, tag: `${child.pid}-${stamp}` }
}

const deadTag = async (): Promise<string> => {
  const { child, tag } = spawnChild()
  child.stdin.end()
  await child.exited
  return tag
}

describe("LGT2.2: метка процесса (LGT-D5)", () => {
  test("своя метка — pid и момент создания от ОС; она жива и разбирается обратно", () => {
    const tag = currentProcessTag()
    expect(tag).toMatch(new RegExp(`^${process.pid}-\\d+$`, "u"))
    expect(currentProcessTag()).toBe(tag) // считается один раз
    const parsed = parseProcessTag(tag)
    expect(parsed).not.toBeNull()
    expect(isProcessTagLive(parsed!)).toBe(true)
  })

  test("живой посторонний процесс жив; завершившийся — нет; тот же pid с другим моментом создания — нет", async () => {
    const { child, tag } = spawnChild()
    expect(isProcessTagLive(parseProcessTag(tag)!)).toBe(true)
    expect(isProcessTagLive({ pid: child.pid, stamp: "1" })).toBe(false)
    child.stdin.end()
    await child.exited
    expect(liveProcessStartStamp(child.pid)).toBeNull()
    expect(isProcessTagLive(parseProcessTag(tag)!)).toBe(false)
  })

  test("не метка — не разбирается (чужое имя в каталоге не наше)", () => {
    for (const name of ["notes", "123", "123-", "-5", "12-3x", "ir82-patch-AbCd"]) {
      expect(`${name} → ${JSON.stringify(parseProcessTag(name))}`).toBe(`${name} → null`)
    }
  })
})

describe("LGT2.2: подбор каталогов мёртвых процессов (LGT-D7)", () => {
  test("удаляются мёртвый и «pid жив, старт другой»; свой, живой сосед, не-метки и файлы — целы", async () => {
    const tempRoot = join(root, "spectrogram-chunk-temp")
    const own = currentProcessTag()
    const { tag: neighbour } = spawnChild()
    const dead = await deadTag()
    const reusedPid = `${process.pid}-1` // pid жив (это мы), но процесс с таким моментом создания — другой
    const dirs = [own, neighbour, dead, reusedPid, "notes"]
    for (const name of dirs) {
      mkdirSync(join(tempRoot, name, "ir82-patch-x"), { recursive: true })
      writeFileSync(join(tempRoot, name, "ir82-patch-x", "chunk-0.wav"), "x")
    }
    writeFileSync(join(tempRoot, "123-456"), "a file named like a tag") // файл, не каталог

    const result = await reapDeadProcessDirs(tempRoot, own)
    expect([...result.removed].sort()).toEqual([dead, reusedPid].sort())
    expect(result.failed).toEqual([])
    expect(readdirSync(tempRoot).sort()).toEqual([own, neighbour, "notes", "123-456"].sort())
    expect(existsSync(join(tempRoot, neighbour, "ir82-patch-x", "chunk-0.wav"))).toBe(true)
  })

  test("нет корня — нечего убирать", async () => {
    expect(await reapDeadProcessDirs(join(root, "absent"), currentProcessTag())).toEqual({ removed: [], failed: [] })
  })
})

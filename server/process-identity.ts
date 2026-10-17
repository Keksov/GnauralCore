// loopback-guard-patch-temp LGT-D5/LGT-D7 (F-0104, QA-I81): КТО ИМЕННО этот процесс — для каталога, в
// котором сервер держит свои временные файлы, и для подбора каталогов, оставленных процессами, которых уже
// нет (смерть по `taskkill /F` от дев-наблюдателя или сбой не перехватить — убирает следующий старт).
//
// Метка процесса — `<pid>-<момент создания>`. Одного pid мало: Windows переиспользует номера, и живой
// посторонний процесс с тем же pid выглядел бы хозяином чужого брошенного каталога. Момент создания —
// FILETIME от ОС (`GetProcessTimes`, сотни наносекунд), а не `Date.now() - process.uptime()`: свою метку и
// чужую считает ОДНА функция из ОДНОГО источника, поэтому они сравниваются на точное равенство, без допуска.
//
// Только Windows (сервер живёт под AppCore). На другой ОС момент создания неизвестен: метка `<pid>-0`,
// а живость — по `process.kill(pid, 0)`.

import { dlopen, FFIType } from "bun:ffi"
import type { Dirent } from "node:fs"
import { readdir, rm } from "node:fs/promises"
import { join } from "node:path"

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

type Kernel32 = ReturnType<typeof openKernel32>

const openKernel32 = () =>
  dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    GetProcessTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  })

let kernel32: Kernel32 | null = null

/**
 * Момент создания ЖИВОГО процесса `aPid` — десятичная строка FILETIME; `null` — такого живого процесса нет.
 *
 * «Нет» — это и свободный pid, и завершившийся процесс (его объект ещё держит чей-то дескриптор: время
 * выхода уже не ноль), и процесс, который нам не открыть (система, чужой пользователь). Последнее нашим
 * сервером быть не может: свой процесс того же пользователя с правом `QUERY_LIMITED` открывается всегда,
 * в том числе поднятый от администратора.
 */
export const liveProcessStartStamp = (aPid: number): string | null => {
  if (!Number.isInteger(aPid) || aPid <= 0) return null
  if (process.platform !== "win32") {
    try {
      process.kill(aPid, 0)
      return "0"
    } catch {
      // EPERM — процесс есть, но не наш: так же, как недоступный на Windows, хозяином быть не может.
      return null
    }
  }
  kernel32 ??= openKernel32()
  const { OpenProcess, GetProcessTimes, CloseHandle } = kernel32.symbols
  const handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, aPid)
  if (!handle) return null
  try {
    const created = new BigUint64Array(1)
    const exited = new BigUint64Array(1)
    const kernelTime = new BigUint64Array(1)
    const userTime = new BigUint64Array(1)
    if (GetProcessTimes(handle, created, exited, kernelTime, userTime) === 0) return null
    if (exited[0] !== 0n) return null
    return created[0]!.toString()
  } finally {
    CloseHandle(handle)
  }
}

let currentTag: string | null = null

/** Метка ЭТОГО процесса: `<pid>-<момент создания>`. Считается один раз. */
export const currentProcessTag = (): string => {
  if (currentTag === null) {
    const stamp = liveProcessStartStamp(process.pid)
    if (stamp === null) throw new Error(`process identity: cannot read the start time of this process (pid ${process.pid})`)
    currentTag = `${process.pid}-${stamp}`
  }
  return currentTag
}

/** Разбор метки; `null` — имя не метка процесса (чужой файл в каталоге — не наш, его не трогаем). */
export const parseProcessTag = (aName: string): { readonly pid: number; readonly stamp: string } | null => {
  const match = /^(\d+)-(\d+)$/u.exec(aName)
  if (match === null) return null
  return { pid: Number(match[1]), stamp: match[2]! }
}

/** Жив ли процесс, оставивший метку: тот же pid И тот же момент создания. */
export const isProcessTagLive = (aTag: { readonly pid: number; readonly stamp: string }): boolean =>
  liveProcessStartStamp(aTag.pid) === aTag.stamp

/**
 * LGT-D7: удалить в `aRoot` каталоги процессов, которых больше нет, — pid не жив или жив, но это уже другой
 * процесс (другой момент создания). Свой каталог (`aSelfTag`), каталоги живых соседей на общем корне и
 * всё, что не названо меткой процесса, не трогаются. Нет корня — нечего убирать. Возвращает имена
 * удалённых; каталог, который не удалось снести (файл держит осиротевший рендер), — в `failed`, его
 * подберёт следующий старт.
 */
export const reapDeadProcessDirs = async (
  aRoot: string,
  aSelfTag: string,
): Promise<{ readonly removed: readonly string[]; readonly failed: readonly string[] }> => {
  let entries: Dirent[]
  try {
    entries = await readdir(aRoot, { withFileTypes: true })
  } catch {
    return { removed: [], failed: [] }
  }
  const removed: string[] = []
  const failed: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === aSelfTag) continue
    const tag = parseProcessTag(entry.name)
    if (tag === null || isProcessTagLive(tag)) continue
    try {
      await rm(join(aRoot, entry.name), { recursive: true, force: true })
      removed.push(entry.name)
    } catch {
      failed.push(entry.name)
    }
  }
  return { removed, failed }
}

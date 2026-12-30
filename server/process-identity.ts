// loopback-guard-patch-temp LGT-D5/LGT-D7 (F-0104, QA-I81): КТО ИМЕННО этот процесс — для каталога, в
// котором сервер держит свои временные файлы, и для подбора каталогов, оставленных процессами, которых уже
// нет (смерть по `taskkill /F` от дев-наблюдателя или сбой не перехватить — убирает следующий старт).
//
// Метка процесса — `<pid>-<момент создания>`. Одного pid мало: Windows переиспользует номера, и живой
// посторонний процесс с тем же pid выглядел бы хозяином чужого брошенного каталога. Момент создания —
// FILETIME от ОС (`GetProcessTimes`, сотни наносекунд), а не `Date.now() - process.uptime()`: свою метку и
// чужую считает ОДНА функция из ОДНОГО источника, поэтому они сравниваются на точное равенство, без допуска.
//
// Linux (план linux-macos, LMX7.1): тики от загрузки машины из /proc/<pid>/stat — их, в отличие от времени по часам, не
// сдвигает перевод часов. macOS: микросекунды от proc_pidinfo — ядро записало их при рождении.

import { dlopen, FFIType } from "bun:ffi"
import { readFileSync, type Dirent } from "node:fs"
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

/** /proc/<pid>/stat: имя в скобках может содержать пробелы и скобки, поля считаются после последней «)». */
const linuxStartTicks = (aPid: number): string | null => {
  try {
    const text = readFileSync(`/proc/${aPid}/stat`, "utf8")
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
    return fields[0] === "Z" || fields[0] === "X" ? null : fields[19] ?? null
  } catch {
    return null
  }
}

const PROC_PIDTBSDINFO = 3
const PROC_BSDINFO_SIZE = 136
const openLibproc = () =>
  dlopen("/usr/lib/libproc.dylib", {
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  })
let libproc: ReturnType<typeof openLibproc> | null = null

/** struct proc_bsdinfo: pbi_status (4) — 5 у зомби; pbi_start_tvsec (120), pbi_start_tvusec (128). */
const macStartMicros = (aPid: number): string | null => {
  libproc ??= openLibproc()
  const info = new DataView(new ArrayBuffer(PROC_BSDINFO_SIZE))
  const read = libproc.symbols.proc_pidinfo(aPid, PROC_PIDTBSDINFO, 0, new Uint8Array(info.buffer), PROC_BSDINFO_SIZE)
  if (read !== PROC_BSDINFO_SIZE || info.getUint32(4, true) === 5) return null
  return (info.getBigUint64(120, true) * 1_000_000n + info.getBigUint64(128, true)).toString()
}

/**
 * Момент создания ЖИВОГО процесса `aPid` — десятичная строка в единицах системы (см. шапку); `null` — такого живого процесса нет.
 *
 * «Нет» — это и свободный pid, и завершившийся процесс (его объект ещё держит чей-то дескриптор: время
 * выхода уже не ноль), и процесс, который нам не открыть (система, чужой пользователь). Последнее нашим
 * сервером быть не может: свой процесс того же пользователя с правом `QUERY_LIMITED` открывается всегда,
 * в том числе поднятый от администратора.
 */
export const liveProcessStartStamp = (aPid: number): string | null => {
  if (!Number.isInteger(aPid) || aPid <= 0) return null
  if (process.platform === "darwin") return macStartMicros(aPid)
  if (process.platform !== "win32") return linuxStartTicks(aPid)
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

/** FILETIME (сотни нс от 1601 года) начала Unix-эпохи, мс. */
const FILETIME_EPOCH_MS = 11_644_473_600_000
/** USER_HZ: на x86_64 и arm64 всегда 100. */
const LINUX_TICK_MS = 10

/** Когда родился живой процесс, мс от Unix-эпохи; `null` — такого живого процесса нет. */
export const liveProcessBornAtMs = (aPid: number): number | null => {
  const stamp = liveProcessStartStamp(aPid)
  if (stamp === null) return null
  if (process.platform === "win32") return Number(stamp) / 10_000 - FILETIME_EPOCH_MS
  if (process.platform === "darwin") return Number(stamp) / 1000
  return Date.now() - Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000 + Number(stamp) * LINUX_TICK_MS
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

// file-browser (FB2.x): the dialog's brain. Manages provider discovery, navigation, the entry
// listing, persisted view/sort/filter/favorites preferences, the Ctrl-S-style regexp filter, and
// the supported-type filter. Setup-style Pinia store (matches stores/audio.ts); prefs persist to
// localStorage per field (matches BodyMonitorCore preferences.ts).
import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import type { AudioFileKind, FsEntry, FsEntryKind, FsInfoResponse, FsRoot, ListDirResult } from '../protocol'
import { classifyCreateFolderFailure, fsBrowserApi, type FsCreateFolderFailure } from '../fs-browser-api'
import { viewKey } from '../view-keys'
import { startPatientTimer } from '../../../HostKitCore/ui/app/patient-timer'

export type FsViewMode = 'table' | 'list' | 'icons' | 'tree'
export type FsIconSize = 'sm' | 'md' | 'lg'
export type FsSortKey = 'name' | 'ext' | 'size' | 'mtime'
export type FsSortDir = 'asc' | 'desc'
export type FsTypeFilter = 'supported' | 'all'
// PW1.2: the window model (mode/floatRect/dockSize/open, FB4.2/FB4.3/FB5.2) moved out of this
// store into the universal panel state — see stores/file-open-panel.ts (@panel, PW-D3).

// FB4-refine 1: persisted table column widths (name/ext/size are resizable; date flex-fills).
export interface FsTableColWidths {
  name: number
  ext: number
  size: number
}

export interface FsFavorite {
  readonly providerId: string
  readonly path: string
  readonly label: string
  readonly kind: FsEntryKind
}

// Editor-supported extensions (FB-D9). Mirrors the server's getAudioFileKind
// (GnauralCore/server/audio-file-utils.ts) — keep in sync.
const SUPPORTED_EXTS = new Map<string, AudioFileKind>([
  ['gnaural', 'gnaural'],
  ['wav', 'wav'],
  ['flac', 'flac'],
])

export const audioFileKindForExt = (ext: string): AudioFileKind | null => {
  return SUPPORTED_EXTS.get(ext.toLowerCase()) ?? null
}

const DEFAULT_PROVIDER = 'local'
// GCY4.3: the names are the host's — `<prefix>fs-browser-<field>` (MindWave 'mindwave-fs-browser-…', the
// owner's saved preferences stay in place); built on use, in the store's setup (view-keys.ts).
const KEY_VIEW = (): string => viewKey('fs-browser-view')
const KEY_ICON = (): string => viewKey('fs-browser-icon-size')
const KEY_SORT_KEY = (): string => viewKey('fs-browser-sort-key')
const KEY_SORT_DIR = (): string => viewKey('fs-browser-sort-dir')
const KEY_HIDDEN = (): string => viewKey('fs-browser-show-hidden')
const KEY_TYPE = (): string => viewKey('fs-browser-type-filter')
const KEY_FAVORITES = (): string => viewKey('fs-browser-favorites')
const KEY_COLS = (): string => viewKey('fs-browser-cols')
// FB5.3 (owner req. 19): the last-visited folder — restored on init so a page refresh reopens the
// dialog in the same directory it was in.
const KEY_LAST_DIR = (): string => viewKey('fs-browser-last-dir')

const DEFAULT_COLS: FsTableColWidths = { name: 260, ext: 60, size: 92 }

const readString = <T extends string>(key: () => string, allowed: readonly T[], fallback: T): T => {
  try {
    const raw = localStorage.getItem(key())
    return raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback
  } catch {
    return fallback
  }
}

const readBool = (key: () => string, fallback: boolean): boolean => {
  try {
    const raw = localStorage.getItem(key())
    return raw === null ? fallback : raw === '1' || raw === 'true'
  } catch {
    return fallback
  }
}

const readCols = (): FsTableColWidths => {
  try {
    const raw = localStorage.getItem(KEY_COLS())
    if (raw === null) {
      return { ...DEFAULT_COLS }
    }
    const parsed = JSON.parse(raw) as Partial<FsTableColWidths>
    return {
      name: typeof parsed.name === 'number' ? parsed.name : DEFAULT_COLS.name,
      ext: typeof parsed.ext === 'number' ? parsed.ext : DEFAULT_COLS.ext,
      size: typeof parsed.size === 'number' ? parsed.size : DEFAULT_COLS.size,
    }
  } catch {
    return { ...DEFAULT_COLS }
  }
}

const readFavorites = (): FsFavorite[] => {
  try {
    const raw = localStorage.getItem(KEY_FAVORITES())
    if (raw === null) {
      return []
    }
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed.flatMap((item): FsFavorite[] => {
      if (
        typeof item === 'object' && item !== null &&
        typeof (item as FsFavorite).path === 'string' &&
        typeof (item as FsFavorite).label === 'string' &&
        ((item as FsFavorite).kind === 'dir' || (item as FsFavorite).kind === 'file')
      ) {
        const fav = item as FsFavorite
        return [{
          providerId: typeof fav.providerId === 'string' ? fav.providerId : DEFAULT_PROVIDER,
          path: fav.path,
          label: fav.label,
          kind: fav.kind,
        }]
      }
      return []
    })
  } catch {
    return []
  }
}

const persist = (key: () => string, value: string): void => {
  try {
    localStorage.setItem(key(), value)
  } catch {
    // Ignore quota / privacy-mode failures — persistence is best-effort.
  }
}

// Build a name matcher for the Ctrl-S quick filter (FB-D5): regexp (case-insensitive) by default;
// an invalid pattern falls back to a literal case-insensitive substring match. Empty = match all.
const buildMatcher = (pattern: string): ((name: string) => boolean) => {
  const trimmed = pattern.trim()
  if (trimmed === '') {
    return () => true
  }
  try {
    const re = new RegExp(trimmed, 'i')
    return (name: string) => re.test(name)
  } catch {
    const needle = trimmed.toLowerCase()
    return (name: string) => name.toLowerCase().includes(needle)
  }
}

// FB5.1 (FB-D18): the tree view's q-tree :filter-method reuses the same regexp-then-substring
// semantics as the flat list's quick filter.
export const fsNameMatches = (name: string, pattern: string): boolean => buildMatcher(pattern)(name)

// FB-diag (2026-07-22): client-side trail for the "opening a folder sticks on the hourglass" bug.
// Logs to the JS console AND, when a listing is slow, beacons the loopback fs server so the line lands
// in server/var/fs-browser.log next to the server's own — one correlated timeline the next time it
// hangs. Pure instrumentation; best-effort; never throws into the UI.
const FS_DIAG_SLOW_MS = 4000

const fsClientLog = (message: string): void => {
  // The workspace has no ESLint and the owner already watches this panel's JS console — plain console
  // is the intended channel.
  console.log(`[fs-browser] ${message}`)
}

const fsClientBeacon = (baseUrl: string | null, message: string): void => {
  if (baseUrl === null) {
    return
  }
  try {
    const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
    void fetch(`${base}/fs/clientlog?msg=${encodeURIComponent(message)}`, {
      method: 'GET',
      cache: 'no-store',
      keepalive: true,
    }).catch(() => undefined)
  } catch {
    // best-effort — a beacon must never affect the UI.
  }
}

// FB-diag fix (2026-07-22): bound every folder-listing round-trip so a transport stall can't hang the
// hourglass. The stall is a reused DEAD keep-alive socket (see idleTimeout in fs-browser-server.ts):
// the request never reaches the server and the fetch pends forever. We abort per attempt and retry on a
// FRESH connection (a new AbortController = a new socket — what «Обновить» does by hand), which clears
// it almost instantly; both attempts exhausted -> a clear error, never an endless spinner.
//
// Attempt 1 is short: a healthy local listing returns in ~20ms, so the only thing a 2.5s cap ever
// aborts is a STALLED request that would never respond — the retry then succeeds almost immediately.
// Attempt 2 is generous in case that retry hits a genuinely slow (but working) path.
//
// load-aware-deadlines LAD2.5 (LAD-D1): the timers are patient — time when the machine had no free processor does not
// count, so a listing that is merely waiting for its turn is not called dead.
const FS_ATTEMPT_TIMEOUTS_MS = [2500, 12000] as const

const listDirWithTimeout = async (
  base: string,
  provider: string,
  path: string,
  showHidden: boolean,
): Promise<ListDirResult> => {
  let lastError: unknown
  for (let attempt = 1; attempt <= FS_ATTEMPT_TIMEOUTS_MS.length; attempt += 1) {
    const timeoutMs = FS_ATTEMPT_TIMEOUTS_MS[attempt - 1] ?? 12000
    const controller = new AbortController()
    let timedOut = false
    const cancelTimer = startPatientTimer(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    try {
      return await fsBrowserApi.listDir(base, provider, path, { showHidden }, controller.signal)
    } catch (err) {
      lastError = err
      if (timedOut) {
        fsClientLog(`listDir attempt ${attempt} TIMEOUT (${timeoutMs}ms) path=${JSON.stringify(path)}`)
        fsClientBeacon(base, `listDir attempt ${attempt} TIMEOUT path=${JSON.stringify(path)}`)
        if (attempt < FS_ATTEMPT_TIMEOUTS_MS.length) {
          continue // retry on a fresh connection — clears a stale-socket stall almost instantly
        }
        throw new Error('Folder listing timed out — press Refresh to retry')
      }
      throw err
    } finally {
      cancelTimer()
    }
  }
  // Unreachable — the loop always returns, continues, or throws — but satisfies the return type.
  throw lastError
}

/**
 * NP7.16 (NP-D47): «Создать папку» gets ONE attempt with the generous budget of the listing's second
 * attempt — and no retry: a POST is not idempotent, and a lost answer to a mkdir that did happen
 * would come back from the retry as «exists».
 */
const FS_CREATE_TIMEOUT_MS = FS_ATTEMPT_TIMEOUTS_MS[1]

/**
 * NP7.16 (NP-D46): the same folder? Windows paths (a drive letter or a UNC share) compare without
 * case — `C:\Music` and `c:\music` are one folder; a trailing separator never counts. The «Back»
 * history uses it so that a re-listing of the folder on screen is not a step back.
 */
export const sameFsPath = (aLeft: string, aRight: string): boolean => {
  const strip = (aPath: string): string => aPath.replace(/[\\/]+$/, '')
  const windows = /^([A-Za-z]:|[\\/]{2})/.test(aLeft) || /^([A-Za-z]:|[\\/]{2})/.test(aRight)
  return windows ? strip(aLeft).toLowerCase() === strip(aRight).toLowerCase() : strip(aLeft) === strip(aRight)
}

/** NP7.16 (NP-D46): where «Back» took the browser, and which history folders it found gone. */
export interface FsBackOutcome {
  /** The folder now on screen; null when Back did not move (nothing living left, or overtaken). */
  readonly landed: string | null
  /** History folders that could not be listed any more (removed, unplugged), most recent first —
   *  dropped from the history, so the next Back does not stumble on them again. */
  readonly dropped: readonly string[]
}

/** NP7.16 (NP-D47): the outcome of «Создать папку». The failure is a CAUSE, never the server's text. */
export type FsCreateFolderResult =
  | { readonly ok: true; readonly entry: FsEntry }
  | { readonly ok: false; readonly failure: FsCreateFolderFailure }

export const useFsBrowserStore = defineStore('fs-browser', () => {
  const info = ref<FsInfoResponse | null>(null)
  const providerId = ref<string>(DEFAULT_PROVIDER)
  const roots = ref<FsRoot[]>([])
  const currentPath = ref<string | null>(null)
  const parentPath = ref<string | null>(null)
  const entries = ref<FsEntry[]>([])
  const loading = ref<boolean>(false)
  const error = ref<string | null>(null)
  const filterText = ref<string>('')
  // FB4-refine 3: the filter is hidden until summoned by the funnel icon / Ctrl-S (session state).
  const filterVisible = ref<boolean>(false)
  // FB5.1: an explicit "reveal this folder in the tree" request. The nonce makes the object change
  // on every call so the tree's watcher fires even when the same path is requested twice.
  // NP7.16: `refresh` names a folder whose children the tree has cached and must load ANEW on the
  // way down — the parent of a folder just created, which the cached child list does not have yet.
  const revealSignal = ref<{ readonly path: string; readonly nonce: number; readonly refresh: string | null } | null>(null)
  let revealNonce = 0
  // NP7.16 (NP-D46): the «Back» history — the folders left behind, most recent LAST. Per store, i.e.
  // per window: a detached browser keeps its own, exactly as it keeps its own current folder.
  const backStack = ref<string[]>([])

  // Persisted preferences.
  const viewMode = ref<FsViewMode>(readString(KEY_VIEW, ['table', 'list', 'icons', 'tree'], 'table'))
  const iconSize = ref<FsIconSize>(readString(KEY_ICON, ['sm', 'md', 'lg'], 'md'))
  const sortKey = ref<FsSortKey>(readString(KEY_SORT_KEY, ['name', 'ext', 'size', 'mtime'], 'name'))
  const sortDir = ref<FsSortDir>(readString(KEY_SORT_DIR, ['asc', 'desc'], 'asc'))
  const showHidden = ref<boolean>(readBool(KEY_HIDDEN, false))
  const typeFilter = ref<FsTypeFilter>(readString(KEY_TYPE, ['supported', 'all'], 'supported'))
  const favorites = ref<FsFavorite[]>(readFavorites())

  const tableColWidths = ref<FsTableColWidths>(readCols())

  watch(viewMode, (v) => persist(KEY_VIEW, v))
  watch(iconSize, (v) => persist(KEY_ICON, v))
  watch(sortKey, (v) => persist(KEY_SORT_KEY, v))
  watch(sortDir, (v) => persist(KEY_SORT_DIR, v))
  watch(showHidden, (v) => persist(KEY_HIDDEN, v ? '1' : '0'))
  watch(typeFilter, (v) => persist(KEY_TYPE, v))
  watch(favorites, (v) => persist(KEY_FAVORITES, JSON.stringify(v)), { deep: true })
  watch(tableColWidths, (v) => persist(KEY_COLS, JSON.stringify(v)), { deep: true })
  // Re-list when hidden-file visibility flips (server-side filter).
  watch(showHidden, () => {
    if (currentPath.value !== null) {
      void openDir(currentPath.value)
    }
  })

  const available = computed<boolean>(() => info.value?.available === true)
  const baseUrl = computed<string | null>(() => info.value?.url ?? null)
  const providers = computed<readonly string[]>(() => info.value?.providers ?? [])
  const canGoBack = computed<boolean>(() => backStack.value.length > 0)

  const supported = (entry: FsEntry): boolean => entry.isDir || audioFileKindForExt(entry.ext) !== null

  const compareEntries = (a: FsEntry, b: FsEntry): number => {
    if (a.isDir !== b.isDir) {
      return a.isDir ? -1 : 1 // dirs first, regardless of sort direction
    }
    const dir = sortDir.value === 'asc' ? 1 : -1
    let cmp = 0
    switch (sortKey.value) {
      case 'size':
        cmp = a.size - b.size
        break
      case 'mtime':
        cmp = a.mtimeMs - b.mtimeMs
        break
      case 'ext':
        cmp = a.ext.localeCompare(b.ext, undefined, { sensitivity: 'base' })
        break
      case 'name':
        cmp = 0
        break
    }
    if (cmp === 0) {
      cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    }
    return cmp * dir
  }

  // Directories are always shown for navigation; the type filter only ever hides files (FB-D9).
  const visibleEntries = computed<FsEntry[]>(() => {
    const matcher = buildMatcher(filterText.value)
    const typeAllowsFiles = typeFilter.value === 'all'
    return entries.value
      .filter((entry) => {
        if (!matcher(entry.name)) {
          return false
        }
        if (entry.isDir) {
          return true
        }
        return typeAllowsFiles || supported(entry)
      })
      .slice()
      .sort(compareEntries)
  })

  interface Breadcrumb {
    readonly label: string
    readonly path: string
  }

  // Split an absolute path into cumulative-path crumbs (root -> ... -> leaf). Works for both
  // C:\a\b and /a/b. Reused by the breadcrumbs bar and by the tree view's reveal-a-folder logic
  // (FB5.1) to build the ancestor chain it must expand.
  const pathCrumbs = (path: string): Breadcrumb[] => {
    const isWindows = /^[A-Za-z]:[\\/]/.test(path)
    const sep = isWindows ? '\\' : '/'
    const normalized = path.replace(/[\\/]+$/, '')
    const parts = normalized.split(/[\\/]+/).filter((p) => p !== '')
    const crumbs: Breadcrumb[] = []
    if (isWindows) {
      const drive = parts.shift() ?? ''
      crumbs.push({ label: `${drive}\\`, path: `${drive}\\` })
      let acc = `${drive}\\`
      for (const part of parts) {
        acc = acc.endsWith('\\') ? `${acc}${part}` : `${acc}${sep}${part}`
        crumbs.push({ label: part, path: acc })
      }
    } else {
      crumbs.push({ label: '/', path: '/' })
      let acc = ''
      for (const part of parts) {
        acc = `${acc}/${part}`
        crumbs.push({ label: part, path: acc })
      }
    }
    return crumbs
  }

  const breadcrumbs = computed<Breadcrumb[]>(() =>
    currentPath.value === null ? [] : pathCrumbs(currentPath.value),
  )

  let openToken = 0

  /**
   * NP7.16 (NP-D46): what a SUCCESSFUL listing does to the «Back» history.
   *  * `push`  — an ordinary move (folder, Up, crumb, location, favorite): the folder left behind
   *              goes on the history, unless it is the very same folder (Refresh, «show hidden»);
   *  * `start` — the dialog begins (init's start folder, the folder picker's start folder): a fresh
   *              history, exactly as every showing of a dialog starts with Back greyed out;
   *  * `back`  — a step of goBack itself: nothing is pushed, and a FAILED attempt leaves the folder
   *              on screen untouched (no error banner, no emptied list) — goBack moves on.
   */
  type FsHistoryMove = 'push' | 'start' | 'back'

  const recordHistory = (aFrom: string | null, aTo: string, aMove: FsHistoryMove): void => {
    if (aMove === 'start') {
      backStack.value = []
      return
    }
    if (aMove === 'back' || aFrom === null || sameFsPath(aFrom, aTo)) return
    backStack.value = [...backStack.value, aFrom]
  }

  // Returns true when the directory listed successfully (used by init's start-dir fallback chain).
  // NP7.16: `history` — see FsHistoryMove; omitted = an ordinary move ('push').
  async function openDir(path: string, options?: { readonly history?: 'push' | 'start' }): Promise<boolean> {
    return (await listInto(path, options?.history ?? 'push')) === 'ok'
  }

  async function listInto(path: string, move: FsHistoryMove): Promise<'ok' | 'failed' | 'superseded'> {
    const base = baseUrl.value
    if (base === null) {
      fsClientLog(`openDir SKIP (no base url) path=${JSON.stringify(path)}`)
      return 'failed'
    }
    const token = ++openToken
    loading.value = true
    if (move !== 'back') {
      error.value = null
    }
    const startedAt = Date.now()
    fsClientLog(`openDir START token=${token} path=${JSON.stringify(path)}`)
    // The whole point: if this listing is still outstanding after a few seconds, say so in the console
    // AND beacon the server, so the hang is captured on BOTH sides of the wire. The hourglass shows for
    // exactly as long as store.loading stays true — i.e. exactly while this fetch has not settled.
    const slow = setTimeout(() => {
      const waited = Date.now() - startedAt
      fsClientLog(`openDir STILL PENDING token=${token} path=${JSON.stringify(path)} after ${waited}ms`)
      fsClientBeacon(base, `openDir STILL PENDING token=${token} path=${JSON.stringify(path)} after ${waited}ms`)
    }, FS_DIAG_SLOW_MS)
    try {
      const result = await listDirWithTimeout(base, providerId.value, path, showHidden.value)
      if (token !== openToken) {
        fsClientLog(`openDir SUPERSEDED token=${token} current=${openToken} path=${JSON.stringify(path)} ms=${Date.now() - startedAt}`)
        return 'superseded'
      }
      const previous = currentPath.value
      currentPath.value = result.path
      parentPath.value = result.parent
      entries.value = [...result.entries]
      error.value = null
      recordHistory(previous, result.path, move)
      rememberDir(result.path) // FB5.3: the current folder is restored after a page refresh.
      fsClientLog(`openDir OK token=${token} path=${JSON.stringify(result.path)} entries=${result.entries.length} ms=${Date.now() - startedAt}`)
      return 'ok'
    } catch (err) {
      if (token !== openToken) {
        fsClientLog(`openDir SUPERSEDED (after error) token=${token} current=${openToken} path=${JSON.stringify(path)}`)
        return 'superseded'
      }
      const message = err instanceof Error ? err.message : 'Failed to list directory'
      if (move === 'back') {
        // NP7.16: the history folder is gone — the folder on screen stays exactly as it was.
        fsClientLog(`goBack SKIP token=${token} path=${JSON.stringify(path)} error=${JSON.stringify(message)} ms=${Date.now() - startedAt}`)
        return 'failed'
      }
      error.value = message
      entries.value = []
      fsClientLog(`openDir ERROR token=${token} path=${JSON.stringify(path)} error=${JSON.stringify(error.value)} ms=${Date.now() - startedAt}`)
      return 'failed'
    } finally {
      clearTimeout(slow)
      if (token === openToken) {
        loading.value = false
      }
    }
  }

  // FB5.1 (FB-D18): list a directory's entries WITHOUT touching currentPath — the tree view's
  // lazy-load calls this to materialize a node's children. Errors surface as an empty child set.
  async function listChildren(path: string): Promise<FsEntry[]> {
    const base = baseUrl.value
    if (base === null) {
      return []
    }
    // Tree-mode lazy-load / reveal: there is no store.loading spinner here, but a stuck stat() hangs
    // the tree node just the same — so give it the same slow watchdog + server beacon.
    const startedAt = Date.now()
    const slow = setTimeout(() => {
      const waited = Date.now() - startedAt
      fsClientLog(`listChildren STILL PENDING path=${JSON.stringify(path)} after ${waited}ms`)
      fsClientBeacon(base, `listChildren STILL PENDING path=${JSON.stringify(path)} after ${waited}ms`)
    }, FS_DIAG_SLOW_MS)
    try {
      const result = await listDirWithTimeout(base, providerId.value, path, showHidden.value)
      const took = Date.now() - startedAt
      if (took >= FS_DIAG_SLOW_MS) {
        fsClientLog(`listChildren SLOW path=${JSON.stringify(path)} entries=${result.entries.length} ms=${took}`)
      }
      return [...result.entries]
    } finally {
      clearTimeout(slow)
    }
  }

  // FB5.3: persist the last-visited folder (best-effort). Called on every successful openDir and on
  // every tree reveal/browse, so init can restore it across a refresh.
  const rememberDir = (path: string): void => {
    persist(KEY_LAST_DIR, path)
  }

  const readLastDir = (): string | null => {
    try {
      const raw = localStorage.getItem(KEY_LAST_DIR())
      return raw !== null && raw !== '' ? raw : null
    } catch {
      return null
    }
  }

  // FB5.1: ask the tree view (FsEntryList) to reveal + select a folder. Used by favorites/roots in
  // tree mode, where a flat openDir has no visible effect. The nonce forces a fresh signal object.
  const requestReveal = (path: string, refresh: string | null = null): void => {
    rememberDir(path) // FB5.3: tree navigation (favorites/roots/reveal) also updates the remembered folder.
    revealNonce += 1
    revealSignal.value = { path, nonce: revealNonce, refresh }
  }

  async function loadRoots(): Promise<void> {
    const base = baseUrl.value
    if (base === null) {
      return
    }
    try {
      const result = await fsBrowserApi.listRoots(base, providerId.value)
      roots.value = [...result.roots]
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to list roots'
      roots.value = []
    }
  }

  // Discover the loopback server, load roots, and open an initial directory (a favorite dir, else
  // the first root). Safe to call every time the dialog opens.
  async function init(initialPath?: string): Promise<void> {
    loading.value = true
    error.value = null
    // NP7.16 (NP-D46): every showing of the dialog starts with an empty «Back» history — even when
    // no start folder lists, the previous showing's history must not leak into this one.
    backStack.value = []
    try {
      info.value = await fsBrowserApi.fetchInfo()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to reach the file service'
      info.value = null
    }
    if (!available.value) {
      loading.value = false
      return
    }
    if (providers.value.length > 0 && !providers.value.includes(providerId.value)) {
      providerId.value = providers.value[0] ?? DEFAULT_PROVIDER
    }
    await loadRoots()
    // FB5.3 (FB-D20): start-dir priority — the remembered last folder wins (a refresh must reopen
    // where the user was), then the caller's initialPath (presetsRoot default seed), then the first
    // favorite dir, then the first root. Each is tried in order; a stale/removed folder that fails to
    // list falls through to the next candidate so the dialog never opens onto an error.
    const candidates: string[] = []
    const pushCandidate = (path: string | undefined | null): void => {
      if (typeof path === 'string' && path !== '' && !candidates.includes(path)) {
        candidates.push(path)
      }
    }
    pushCandidate(readLastDir())
    pushCandidate(initialPath)
    pushCandidate(favorites.value.find((f) => f.kind === 'dir' && f.providerId === providerId.value)?.path)
    pushCandidate(roots.value[0]?.path)

    let opened = false
    for (const dir of candidates) {
      if (await openDir(dir, { history: 'start' })) {
        opened = true
        break
      }
    }
    if (!opened) {
      loading.value = false
    }
  }

  const goUp = async (): Promise<void> => {
    if (parentPath.value !== null) {
      await openDir(parentPath.value)
    }
  }

  /**
   * NP7.16 (NP-D46): «Back» — to the folder the browser was in before, by the history of moves (not
   * «Up»: after Locations → D:\Music, Back returns wherever the owner came from, not to D:\).
   *
   * A history folder may have vanished meanwhile (deleted in Explorer, drive unplugged). Then it is
   * dropped and Back goes on to the one before it — the owner asked to go back, and the nearest
   * living place behind him is the honest answer; the dropped ones are returned so the panel can say
   * which. When nothing living is left, the browser stays where it is: same folder, same list, Back
   * greyed out. A failed attempt never blanks the list (see listInto's 'back').
   */
  async function goBack(): Promise<FsBackOutcome> {
    const dropped: string[] = []
    for (;;) {
      const target = backStack.value.at(-1)
      if (target === undefined) break
      // Taken off BEFORE the attempt: two quick presses are two steps back, not the same step twice.
      backStack.value = backStack.value.slice(0, -1)
      const outcome = await listInto(target, 'back')
      if (outcome === 'ok') return { landed: currentPath.value, dropped }
      // Another move overtook this one — it decides where the browser is; stop here.
      if (outcome === 'superseded') break
      dropped.push(target)
    }

    return { landed: null, dropped }
  }

  /**
   * NP7.16 (NP-D47): «Создать папку» — ONE folder `aName` inside the existing folder `aParent`, on
   * the disk at once. The failure is classified into a cause (classifyCreateFolderFailure); the
   * server's own text goes to the console only.
   */
  async function createFolder(aParent: string, aName: string): Promise<FsCreateFolderResult> {
    const base = baseUrl.value
    if (base === null) {
      return { ok: false, failure: 'network' }
    }
    const controller = new AbortController()
    let timedOut = false
    const cancelTimer = startPatientTimer(() => {
      timedOut = true
      controller.abort()
    }, FS_CREATE_TIMEOUT_MS)
    try {
      const entry = await fsBrowserApi.createDir(base, providerId.value, aParent, aName, controller.signal)
      fsClientLog(`createFolder OK path=${JSON.stringify(entry.path)}`)
      return { ok: true, entry }
    } catch (err) {
      const failure: FsCreateFolderFailure = timedOut ? 'network' : classifyCreateFolderFailure(err)
      const message = err instanceof Error ? err.message : String(err)
      fsClientLog(`createFolder FAILED failure=${failure} parent=${JSON.stringify(aParent)} name=${JSON.stringify(aName)} error=${JSON.stringify(message)}`)
      return { ok: false, failure }
    } finally {
      cancelTimer()
    }
  }

  const refresh = async (): Promise<void> => {
    if (currentPath.value !== null) {
      await openDir(currentPath.value)
    }
  }

  const setSort = (key: FsSortKey): void => {
    if (sortKey.value === key) {
      sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
    } else {
      sortKey.value = key
      sortDir.value = 'asc'
    }
  }

  const isFavorite = (path: string): boolean => {
    return favorites.value.some((f) => f.providerId === providerId.value && f.path === path)
  }

  const addFavorite = (fav: Omit<FsFavorite, 'providerId'> & { providerId?: string }): void => {
    const providerKey = fav.providerId ?? providerId.value
    if (favorites.value.some((f) => f.providerId === providerKey && f.path === fav.path)) {
      return
    }
    favorites.value = [...favorites.value, { providerId: providerKey, path: fav.path, label: fav.label, kind: fav.kind }]
  }

  const removeFavorite = (path: string, provider?: string): void => {
    const providerKey = provider ?? providerId.value
    favorites.value = favorites.value.filter((f) => !(f.providerId === providerKey && f.path === path))
  }

  const setFilterVisible = (visible: boolean): void => {
    filterVisible.value = visible
    if (!visible) {
      filterText.value = ''
    }
  }

  const toggleFilter = (): void => {
    setFilterVisible(!filterVisible.value)
  }

  const setTableColWidth = (key: keyof FsTableColWidths, px: number): void => {
    tableColWidths.value = { ...tableColWidths.value, [key]: Math.max(40, Math.min(px, 800)) }
  }

  return {
    // state
    info,
    providerId,
    roots,
    currentPath,
    parentPath,
    entries,
    loading,
    error,
    filterText,
    filterVisible,
    revealSignal,
    tableColWidths,
    viewMode,
    iconSize,
    sortKey,
    sortDir,
    showHidden,
    typeFilter,
    favorites,
    backStack,
    // getters
    available,
    baseUrl,
    providers,
    visibleEntries,
    breadcrumbs,
    canGoBack,
    // actions
    pathCrumbs,
    init,
    openDir,
    listChildren,
    rememberDir,
    requestReveal,
    loadRoots,
    goUp,
    goBack,
    createFolder,
    refresh,
    setSort,
    isFavorite,
    addFavorite,
    removeFavorite,
    setFilterVisible,
    toggleFilter,
    setTableColWidth,
  }
})

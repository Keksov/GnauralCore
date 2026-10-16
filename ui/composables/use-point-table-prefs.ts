// track-editor TE3.4 (TE-D8/TE-D9): the two pieces of app-level state the point table's Excel
// operations need — the internal clipboard and the remembered tail mode.
//
// Both are module-level singletons on purpose:
//   * the clipboard is INTERNAL to the app (owner, quiz 1) and must survive moving between surfaces —
//     copy in the per-track editor, paste in the group table;
//   * the tail mode is an editor SETTING (localStorage), so «Больше не спрашивать» sticks across
//     sessions and the gear can put the question back (TE-D8).
//
// gnauralcity GCY4.3 (GCY-D22): the tail-mode keys are named by the host (`<prefix>point-table-tail-*`,
// MindWave 'mindwave-point-table-tail-*' byte for byte), and a name is unknown before the plugin is
// installed — this module may be imported earlier (Quasar evaluates every boot file's graph first), so
// the tail prefs are read on FIRST USE, not on import. The clipboard has no key: before GCY4.3 a
// 'mindwave-point-table-clipboard-source' constant sat here behind `void` — declared in TE3.4 and never
// read or written (the clipboard is deliberately not persisted, see below); it went with this step.
import { ref, type Ref } from 'vue'
import type { ClipboardPoint, TailMode } from './point-table-ops'
import { viewKey } from '../view-keys'

const TAIL_MODE_KEY = (): string => viewKey('point-table-tail-mode')
const TAIL_ASK_KEY = (): string => viewKey('point-table-tail-ask')

// ---- clipboard ---------------------------------------------------------------------------------
// Not persisted: a copied block is a within-session gesture, and a stale block from a previous run of
// the app pointing at another file would be worse than an empty buffer.
const clipboard = ref<readonly ClipboardPoint[]>([])
const clipboardSource = ref<string>('')

export function usePointTableClipboard(): {
  readonly block: Ref<readonly ClipboardPoint[]>
  /** Human-readable origin of the block, for the paste tooltip. */
  readonly source: Ref<string>
  readonly copy: (block: readonly ClipboardPoint[], source: string) => void
} {
  return {
    block: clipboard,
    source: clipboardSource,
    copy: (block, source) => {
      clipboard.value = block.map((p) => ({ ...p }))
      clipboardSource.value = source
    },
  }
}

// ---- tail mode ---------------------------------------------------------------------------------
const readStored = <T>(key: () => string, parse: (raw: string) => T | null, fallback: T): T => {
  try {
    const raw = window.localStorage.getItem(key())
    if (raw === null) return fallback
    return parse(raw) ?? fallback
  } catch {
    return fallback
  }
}
const write = (key: () => string, value: string): void => {
  try {
    window.localStorage.setItem(key(), value)
  } catch {
    // Private mode / quota — the setting simply does not stick.
  }
}

// Module-level singletons as before, raised on the first `usePointTableTailPrefs()` (GCY4.3).
let tailMode: Ref<TailMode> | null = null
/** «Больше не спрашивать» is stored inverted (ask = true by default). */
let tailAsk: Ref<boolean> | null = null

export interface PointTableTailPrefs {
  readonly mode: Ref<TailMode>
  readonly ask: Ref<boolean>
  readonly setMode: (mode: TailMode) => void
  readonly setAsk: (ask: boolean) => void
}

export function usePointTableTailPrefs(): PointTableTailPrefs {
  const mode = (tailMode ??= ref<TailMode>(readStored<TailMode>(
    TAIL_MODE_KEY,
    (raw) => (raw === 'in-place' || raw === 'ripple' ? raw : null),
    'in-place',
  )))
  const ask = (tailAsk ??= ref<boolean>(readStored<boolean>(TAIL_ASK_KEY, (raw) => raw !== '0', true)))
  return {
    mode,
    ask,
    setMode: (aMode) => {
      mode.value = aMode
      write(TAIL_MODE_KEY, aMode)
    },
    setAsk: (aAsk) => {
      ask.value = aAsk
      write(TAIL_ASK_KEY, aAsk ? '1' : '0')
    },
  }
}

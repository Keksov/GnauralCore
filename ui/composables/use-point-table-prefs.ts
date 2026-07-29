// track-editor TE3.4 (TE-D8/TE-D9): the two pieces of app-level state the point table's Excel
// operations need — the internal clipboard and the remembered tail mode.
//
// Both are module-level singletons on purpose:
//   * the clipboard is INTERNAL to the app (owner, quiz 1) and must survive moving between surfaces —
//     copy in the per-track editor, paste in the group table;
//   * the tail mode is an editor SETTING (localStorage), so «Больше не спрашивать» sticks across
//     sessions and the gear can put the question back (TE-D8).
import { ref, type Ref } from 'vue'
import type { ClipboardPoint, TailMode } from './point-table-ops'

const CLIPBOARD_SOURCE_KEY = 'mindwave-point-table-clipboard-source'
const TAIL_MODE_KEY = 'mindwave-point-table-tail-mode'
const TAIL_ASK_KEY = 'mindwave-point-table-tail-ask'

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
  void CLIPBOARD_SOURCE_KEY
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
const readStored = <T>(key: string, parse: (raw: string) => T | null, fallback: T): T => {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return fallback
    return parse(raw) ?? fallback
  } catch {
    return fallback
  }
}
const write = (key: string, value: string): void => {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Private mode / quota — the setting simply does not stick.
  }
}

const tailMode = ref<TailMode>(readStored<TailMode>(
  TAIL_MODE_KEY,
  (raw) => (raw === 'in-place' || raw === 'ripple' ? raw : null),
  'in-place',
))
/** «Больше не спрашивать» is stored inverted (ask = true by default). */
const tailAsk = ref<boolean>(readStored<boolean>(TAIL_ASK_KEY, (raw) => raw !== '0', true))

export interface PointTableTailPrefs {
  readonly mode: Ref<TailMode>
  readonly ask: Ref<boolean>
  readonly setMode: (mode: TailMode) => void
  readonly setAsk: (ask: boolean) => void
}

export function usePointTableTailPrefs(): PointTableTailPrefs {
  return {
    mode: tailMode,
    ask: tailAsk,
    setMode: (mode) => {
      tailMode.value = mode
      write(TAIL_MODE_KEY, mode)
    },
    setAsk: (ask) => {
      tailAsk.value = ask
      write(TAIL_ASK_KEY, ask ? '1' : '0')
    },
  }
}

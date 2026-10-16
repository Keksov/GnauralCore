// UG4.1 (undo-global-journal, req 5): the undo-journal auto-clean settings — editor-level, stored
// in localStorage like the other editor preferences (point autosave, drag mode). Defaults are ALL
// off: «по умолчанию — хранить всегда» (the same numbers feed the server undo-log GC policy).
// Module-singleton refs, so the settings dialog and the lanes persist hook share one state without
// plumbing; a `watch` persists every change.
// GCY4.3 (GCY-D22): the key's name is the host's (`<prefix>undo-journal-settings`, MindWave
// 'mindwave-undo-journal-settings' byte for byte) and is unknown before the plugin is installed, while
// this module may be imported earlier (Quasar evaluates every boot file's graph first). So the
// singleton is raised LAZILY, on first use, with its persisting watcher in a detached scope — it must
// not die with whichever component asked first.
import { effectScope, ref, watch, type Ref } from 'vue'
import { viewKey } from '../view-keys'

export interface UndoJournalSettings {
  /** Keep at most N operations in the persisted journal (0 = unlimited). */
  readonly maxSteps: number
  /** Drop persisted operations older than N days (0 = keep forever). */
  readonly maxAgeDays: number
  /** Keep the persisted journal under N KB, dropping the oldest operations (0 = unlimited). */
  readonly maxSizeKb: number
  /** Wipe the stored journal instead of persisting it («очищать при закрытии проекта»). */
  readonly clearOnClose: boolean
}

const STORAGE_KEY = (): string => viewKey('undo-journal-settings')

const DEFAULTS: UndoJournalSettings = { maxSteps: 0, maxAgeDays: 0, maxSizeKb: 0, clearOnClose: false }

function load(): UndoJournalSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY())
    if (raw === null) return DEFAULTS
    const parsed = JSON.parse(raw) as Partial<UndoJournalSettings>
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)
    return {
      maxSteps: num(parsed.maxSteps),
      maxAgeDays: num(parsed.maxAgeDays),
      maxSizeKb: num(parsed.maxSizeKb),
      clearOnClose: parsed.clearOnClose === true,
    }
  } catch {
    return DEFAULTS
  }
}

let settings: Ref<UndoJournalSettings> | null = null

export function useUndoJournalSettings(): { settings: Ref<UndoJournalSettings> } {
  if (settings === null) {
    const created = ref<UndoJournalSettings>(load())
    effectScope(true).run(() => {
      watch(created, (value) => {
        try {
          localStorage.setItem(STORAGE_KEY(), JSON.stringify(value))
        } catch {
          /* quota/priv mode — the setting just stays session-local */
        }
      })
    })
    settings = created
  }
  return { settings }
}

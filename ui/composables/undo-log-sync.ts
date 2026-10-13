// undo-versioned-log VL4.1: pure planning helpers for the undo-log transport. The debounced
// queue itself lives in use-project.ts (a module singleton wired to unload flushes) — everything
// with actual logic sits here, importable by bun test without Vue or fetch (VL-D7).
import type { ProjectUndoLogAppendResponse, ProjectUndoLogCommitInput } from '../protocol'

/** Refs patch shape shared by the queue and the API (mirrors ProjectUndoLogRefsRequest sans id). */
export interface UndoLogRefsPatch {
  main?: string | null
  head?: string | null
  tags?: Record<string, string | null>
}

/** Browsers refuse keepalive bodies over ~64 KB (UC-D4) — leave headroom for the envelope. */
export const UNDO_LOG_KEEPALIVE_MAX_BYTES = 60_000

const encoder = new TextEncoder()

/** The longest batch PREFIX whose JSON body still fits a keepalive fetch. Snapshot commits are
 *  typically what overflows: the prefix stops before one, its tail is lost on exit — still
 *  strictly better than the whole-body refusal losing everything (and snapshots are written
 *  eagerly outside the debounce anyway, so a flush batch is normally deltas-only). */
export function planKeepaliveUndoLogBatch(
  commits: readonly ProjectUndoLogCommitInput[],
  maxBytes = UNDO_LOG_KEEPALIVE_MAX_BYTES,
): ProjectUndoLogCommitInput[] {
  const prefix: ProjectUndoLogCommitInput[] = []
  let bytes = 200 // envelope allowance: {"id":"…","advanceMain":true,"commits":[…]}

  for (const commit of commits) {
    bytes += encoder.encode(JSON.stringify(commit)).length + 1
    if (bytes > maxBytes) {
      break
    }
    prefix.push(commit)
  }

  return prefix
}

/** Минимум, который нужен правилу от расписания: точки с идентификаторами, по голосам. */
export interface IdentitySchedule {
  readonly voices: readonly { readonly id: number; readonly entries: readonly { readonly pointId?: string }[] }[]
}

/**
 * F-0019: живёт ли базовый снимок журнала в ТОМ ЖЕ пространстве идентификаторов, что и состояние, чьи
 * дельты на него лягут?
 *
 * Снимок — корень цепочки: дельты адресуют точки ПО id, и если корень их не знает, журнал мёртв —
 * причём молча и только до следующего запуска программы (у владельца: тостер «Журнал не смог
 * применить этот шаг» и пустой журнал). Проверка стоит один проход по точкам и отвечает на вопрос,
 * который до сих пор никто не задавал в момент ЗАПИСИ — его задавали при чтении, сутки спустя.
 *
 * Правило намеренно грубое: хватает ОДНОГО общего id. Правки сохраняют идентичность, вставки и
 * удаления её лишь дополняют, а чужое пространство не пересекается ни в одной точке (замерено:
 * 0 из 36). Снимок без идентификаторов вовсе — легаси-путь, у него своя ветка обработки, поэтому
 * true: правило не про него.
 */
export function baseSharesPointIdentity(aBase: IdentitySchedule | null, aCurrent: IdentitySchedule | null): boolean {
  if (aBase === null || aCurrent === null) return true
  const currentIds = new Set<string>()
  for (const voice of aCurrent.voices) {
    for (const entry of voice.entries) if (entry.pointId !== undefined) currentIds.add(entry.pointId)
  }
  if (currentIds.size === 0) return true // не с чем сверять — правило молчит, а не запрещает
  let baseHasIds = false
  for (const voice of aBase.voices) {
    for (const entry of voice.entries) {
      if (entry.pointId === undefined) continue
      baseHasIds = true
      if (currentIds.has(entry.pointId)) return true
    }
  }
  return !baseHasIds
}

/** Last-write-wins per ref, tag patches merge key-wise — the debounce coalescing rule. */
export function mergeUndoLogRefsPatch(prev: UndoLogRefsPatch, next: UndoLogRefsPatch): UndoLogRefsPatch {
  const merged: UndoLogRefsPatch = {}
  if (next.main !== undefined) {
    merged.main = next.main
  } else if (prev.main !== undefined) {
    merged.main = prev.main
  }
  if (next.head !== undefined) {
    merged.head = next.head
  } else if (prev.head !== undefined) {
    merged.head = prev.head
  }
  if (prev.tags !== undefined || next.tags !== undefined) {
    merged.tags = { ...(prev.tags ?? {}), ...(next.tags ?? {}) }
  }
  return merged
}

/** Drop the acknowledged prefix (appended + skipped, S2/S3) of a sent batch from the pending
 *  queue. `pending` is `sent` plus anything queued while the request was in flight, so the
 *  acknowledged count indexes straight into it. A 409 leaves the rejected tail in place — the
 *  caller must resync against the server chain before retrying. */
export function dropAcknowledgedUndoLogCommits(
  pending: readonly ProjectUndoLogCommitInput[],
  result: Pick<ProjectUndoLogAppendResponse, 'appended' | 'skipped'>,
): ProjectUndoLogCommitInput[] {
  return pending.slice(result.appended + result.skipped)
}

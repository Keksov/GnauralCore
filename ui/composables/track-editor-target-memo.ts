// track-editor TE4.8-fix (owner 2026-07-31): «если в проекте был открыт редактор трека, то при
// повторном открытии этого проекта панель редактора должна быть восстановлена в её состоянии на
// момент закрытия».
//
// The panel system persists the window itself (open, dock mode, size); the TARGET was pure session
// state, so a restored-open editor came back on «Трек не выбран» and the icon then looked broken.
//
// What is remembered is the track's VOICE IDS plus the file they belong to — never the lane id: lanes
// are rebuilt from the document each session and their ids are not stable (the same reason the draft
// logs are keyed by voice, TE-D5). The file is part of it because the panel is global while the answer
// is per project: another file's track must not inherit this one's editor.
//
// Vue-free (no `@panel` import, no store) so `bun test` can load it — the matching rule is a rule, and
// rules here are tested rather than remembered.
//
// GCY4.3 (GCY-D22): the one view key WITHOUT the host's prefix — `TRACK_EDITOR_TARGET_KEY` in
// ../view-keys.ts says why (its name never was MindWave's; prefixing it would move the owner's memo).
import { TRACK_EDITOR_TARGET_KEY } from '../view-keys'

export interface TrackEditorTargetMemo {
  readonly filePath: string
  readonly voiceIds: readonly number[]
}

const STORAGE_KEY = TRACK_EDITOR_TARGET_KEY

export function readTrackEditorTargetMemo(): TrackEditorTargetMemo | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return null
    const value = JSON.parse(raw) as Partial<TrackEditorTargetMemo> | null
    if (typeof value?.filePath !== 'string' || !Array.isArray(value.voiceIds)) return null
    const voiceIds = value.voiceIds.filter((id): id is number => typeof id === 'number')
    return voiceIds.length === 0 ? null : { filePath: value.filePath, voiceIds }
  } catch {
    return null
  }
}

export function writeTrackEditorTargetMemo(memo: TrackEditorTargetMemo | null): void {
  try {
    if (memo === null || memo.voiceIds.length === 0) localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(memo))
  } catch {
    // Private mode / quota — the editor still works, it just will not come back on this track.
  }
}

/**
 * Which lane the memo means in THIS session's lanes. Voices can be regrouped between runs, so the match
 * is by content: the lane holding all the remembered voices, else any lane holding one of them.
 */
export function resolveTrackEditorTargetLane<T extends { id: number; voiceIds: readonly number[] }>(
  memo: TrackEditorTargetMemo | null,
  filePath: string | null,
  lanes: readonly T[],
): number | null {
  if (memo === null || filePath === null || memo.filePath !== filePath) return null
  const exact = lanes.find((lane) => memo.voiceIds.every((id) => lane.voiceIds.includes(id)))
  if (exact !== undefined) return exact.id
  const partial = lanes.find((lane) => lane.voiceIds.some((id) => memo.voiceIds.includes(id)))
  return partial?.id ?? null
}

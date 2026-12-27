// GT1.1 — editable in-memory model for the new gnaural-track (gtrack) editor.
//
// The server dumps each voice as a list of SEGMENTS (GnauralScheduleEntry: start+end values over
// a duration). The editor works with VERTICES/POINTS instead: a point P_k is a moment in time with
// a set of parameter values, and the segment between P_k and P_{k+1} interpolates linearly. A voice
// with N segments therefore has N+1 points (the segment boundaries). This is the natural model for
// dragging points and editing their parameters (owner's "вершины-точки").
//
// Derived axes (GT-D6) are computed at display time, not stored: Beat freq = 2 * beatFreqHalf,
// Volume = (volL + volR) / 2, Stereo balance from volL/volR. The stored per-point fields are the
// raw ones the dump provides: baseFreq, beatFreqHalf, volL, volR.
//
// This module is pure TypeScript (no Vue) so it is unit-testable; the Vue layer (GT2.x) wraps an
// instance and re-reads `schedule` after each change (every commit/undo/redo returns a fresh
// top-level object reference, so a shallowRef can track it).

import type { GnauralScheduleData, GnauralScheduleEntry, GnauralScheduleVoice } from '../protocol'
import { perfLogVerbose, perfNow, scheduleSize } from './perf-log'
import { voicePaletteColor } from './gtrack-voice-color'
import {
  VOICE_OWN_PROPS,
  describeVoiceOwnChanges,
  sameVoiceOwnValues,
  settleVoiceOwnValues,
  voiceOwnValues,
  type VoiceOwnChange,
  type VoiceOwnValues,
} from './noise-voice'
import {
  VOICE_POINT_PARAMS,
  entryPointValues,
  entryValues,
  mapPointValues,
  pointValues,
  pointValuesBetween,
  samePointValues,
  settlePoint,
  voicePointParam,
  withPointValues,
  type VoicePointParamKey,
  type VoicePointValues,
} from './voice-point-params'
// NP5.5: ТОЛЬКО ТИП записи секции `voiceState` — её форму возит lifecycle-дельта (см.
// GTrackVoiceLifecycleDelta). Импорт типовой, то есть стирается ещё до сборки: во время выполнения
// зависимость идёт СТРОГО В ОБРАТНУЮ СТОРОНУ (voice-state-model -> voice-lifecycle-lanes -> сюда),
// и кольца нет. Второе объявление той же тройки полей здесь было бы ровно тем расхождением, от
// которого уводит VSD-D6.
import type { VoiceStateEntry } from './voice-state-model'

/** A single editable vertex-point of a voice's schedule curve. The fields only one voice type has (SAM-D2, SAM-D7) come
 *  from the table in voice-point-params: a point of any other voice has no such KEY — never `undefined` spelled out. */
export interface GTrackPoint extends VoicePointValues {
  /** undo-branch-merge BM-D2: stable identity for point-level deltas and three-way merges.
   *  Session-entropy ids (like step ids) — unique across forks and restarts. Never serialized
   *  into the .gnaural file; carried by log snapshots via optional entry fields (pointId /
   *  endPointId) and excluded from every signature (BM-D3). NEVER displayed (PS req 5). */
  id: string
  /** point-serial PS-D1 (owner 2026-08-07): the HUMAN-readable serial — unique within the voice,
   *  minted from the model's per-voice counter and never reused in a session (delete + insert
   *  gives a fresh number; undo restores the old one because deltas carry whole points). Optional:
   *  legacy log payloads have none — displays degrade, the next whole-voice replay re-mints.
   *  Excluded from signatures (the point projection is an explicit field list); persisted like
   *  `id`: shadow/log snapshots only (pointSerial/endPointSerial + voice.nextPointSerial). */
  serial?: number
  timeSec: number
  baseFreq: number
  beatFreqHalf: number
  volL: number
  volR: number
}

// BM-D2: session-unique point-id source (the same idiom as step ids below).
let pointSeq = 0
export function newPointId(): string {
  return `q${Date.now().toString(36)}-${(pointSeq++).toString(36)}`
}

/** The numeric fields of a point that can be edited individually. */
export type GTrackPointField = 'timeSec' | 'baseFreq' | 'beatFreqHalf' | 'volL' | 'volR' | VoicePointParamKey

/** The properties only one voice type has (the colour of «Шум», NV-D26) are there by presence, like the fields of a point. */
export interface GTrackVoice extends Readonly<VoiceOwnValues> {
  readonly id: number
  readonly type: string
  readonly typeIndex: number
  description: string
  mono: boolean
  color: string | null
  audioFilePath: string
  points: GTrackPoint[]
  // GT-D9: true when this voice's points came from expanding a generator (<entry type="preparse">)
  // in the source XML. Such points are rendered distinctly and locked from direct editing until
  // fixPreparseVoice() clears the flag ("fix / make editable"). Only non-preparse voices are written
  // back on Save (so an untouched generator voice keeps its generator node in the file).
  preparse: boolean
}

/** new-project NP-D6: what `addVoice` is handed — everything a voice holds EXCEPT the two things
 *  the MODEL owns and the caller may not choose: the voice id (nextVoiceId) and point identity
 *  (`id`/`serial`, minted per BM-D2/PS-D2). `preparse` is not here either: a voice the editor makes
 *  is concrete by construction. Every remaining field is the caller's — NP-D16 keeps the owner's
 *  defaults in Настройки, so the model has no business inventing one. */
export interface GTrackVoiceSpec extends Readonly<VoiceOwnValues> {
  readonly type: string
  readonly typeIndex: number
  readonly description: string
  readonly mono: boolean
  readonly color: string | null
  readonly audioFilePath: string
  readonly points: readonly Omit<GTrackPoint, 'id' | 'serial'>[]
}

/** new-project NP7.10 (NP-D37): what the «Дублировать» dialog may change in the copy — the three
 *  fields the owner picks there (name, colour, Моно/Стерео). Everything else is the original's BY
 *  CONSTRUCTION, because there is no field to say otherwise: the type (the owner chose «Тип как у
 *  оригинала»), the points (copied whole) and the audio reference. An ABSENT field means «as the
 *  original»; `color: null` is a VALUE — «по палитре» — and must not fall back to the original's. */
export interface GTrackVoiceDuplicateOverrides {
  readonly description?: string
  readonly mono?: boolean
  readonly color?: string | null
  /** noise-voice NV4.1: the properties of the voice's type, those of them that were changed. */
  readonly own?: Readonly<VoiceOwnValues>
}

export interface GTrackSchedule {
  title: string
  author: string
  description: string
  totalTimeSec: number
  loopCount: number
  overallVolL: number
  overallVolR: number
  stereoSwap: boolean
  /** JF-D16: false = no wrap, the last point is literal (see segmentsToPoints/pointsToSegments).
   *  Kept OUT of the signature while true — see signature() — so existing files do not move. */
  cyclic: boolean
  voices: GTrackVoice[]
}

const COMMON_POINT_FIELDS = ['timeSec', 'baseFreq', 'beatFreqHalf', 'volL', 'volR'] as const
/** Every field a point can have: the common ones, then those of the voice types (NV-D13), in one fixed order. */
const pointFields = (): GTrackPointField[] => [...COMMON_POINT_FIELDS, ...VOICE_POINT_PARAMS.map((param) => param.key)]

/** new-project NP-D7/NP-D14: the VALUE fields — everything a point carries except its time.
 *  appendPoint is handed all of them (there is nothing to interpolate past the end) and insertPoint may
 *  be handed any subset; both validate through this list instead of repeating the field names.
 *  sam-voice SAM-D15: the depth stays optional even for appendPoint — only a SAM voice has one. */
export type GTrackPointValues = Omit<GTrackPoint, 'id' | 'serial' | 'timeSec'>
const pointValueFields = (): (keyof GTrackPointValues)[] =>
  pointFields().filter((field): field is keyof GTrackPointValues => field !== 'timeSec')

/** sam-voice SAM-D15: are all the numbers of this point usable? The depth is judged only when it is there. */
function pointIsFinite(p: Omit<GTrackPoint, 'id' | 'serial'>): boolean {
  return COMMON_POINT_FIELDS.every((field) => Number.isFinite(p[field]))
    && VOICE_POINT_PARAMS.every(({ key }) => p[key] === undefined || Number.isFinite(p[key]))
}

// ---------------------------------------------------------------------------
// Conversions: dumped segments <-> editable points.
// ---------------------------------------------------------------------------

/**
 * new-project NP-D21 (owner п. 17, 2026-09-16: «одна точка при cyclic=true может означать, что это
 * ровный тон по всей длине записи»): the file's shape for a voice of exactly ONE point — a single
 * zero-duration entry, written identically in BOTH wrap modes. NP-D19 is what makes it sound: the
 * engine holds such an entry's values for the whole schedule instead of declaring the schedule over
 * (pinned on the live exe in gnaural-no-duration.test.ts).
 *
 * Three places have to recognize that shape — the reader, and the two halves of the identity
 * lattice (pointsToSegmentsWithIds writes it, rebasePointIdsDetailed reads it) — so the question is
 * asked in one place. A second spelling of a layout rule is exactly how F-0031 was born.
 */
function isLoneFlatEntry(entries: readonly GnauralScheduleEntry[]): boolean {
  return entries.length === 1 && entries[0]!.durationSec === 0
}

/** Convert a voice's segment list (from the dump) into the point list used by the editor.
 *  BM-D2: point ids come from the optional entry fields when present (a log snapshot written by
 *  toScheduleWithIds) and are generated fresh otherwise (a plain file parse). */
export function segmentsToPoints(entries: readonly GnauralScheduleEntry[], cyclic = true): GTrackPoint[] {
  if (entries.length === 0) return []
  const points: GTrackPoint[] = entries.map((e) => ({
    id: e.pointId ?? newPointId(),
    ...(e.pointSerial !== undefined ? { serial: e.pointSerial } : {}), // PS-D1: rides like pointId
    timeSec: e.startSec,
    baseFreq: e.baseFreqStart,
    beatFreqHalf: e.beatFreqHalfStart,
    volL: e.volLStart,
    volR: e.volRStart,
    ...entryPointValues(e, 'start'),
  }))
  // JF-D16: with the wrap OFF the file's last entry is TERMINAL — its start already IS the last
  // point, so there is nothing to synthesize. Under the wrap the last point exists only as the last
  // entry's END (the file stores no values for it), and that is the point this appends.
  // NP-D21: a lone zero-duration entry is the exception in BOTH modes — it IS the whole voice, one
  // point at t=0, and there is no tail to mirror. Appending its END would double it: the dump
  // reports endSec = 0 and *End = *Start for such an entry (GnauralSchedule.pas calibrateVoice sets
  // the end index to 0 past the last entry — measured on the exe, both wrap modes, 2026-09-16), so
  // the second point would sit on the first with the first's own values.
  if (!cyclic || isLoneFlatEntry(entries)) return points
  const last = entries[entries.length - 1]!
  points.push({
    id: last.endPointId ?? newPointId(),
    ...(last.endPointSerial !== undefined ? { serial: last.endPointSerial } : {}),
    timeSec: last.endSec,
    baseFreq: last.baseFreqEnd,
    beatFreqHalf: last.beatFreqHalfEnd,
    volL: last.volLEnd,
    volR: last.volREnd,
    ...entryPointValues(last, 'end'),
  })
  return points
}

/** Convert an editor point list back into the segment representation (M points -> M-1 segments). */
export function pointsToSegments(points: readonly GTrackPoint[], cyclic = true): GnauralScheduleEntry[] {
  const segments: GnauralScheduleEntry[] = []
  for (let k = 0; k < points.length - 1; k += 1) {
    const a = points[k]!
    const b = points[k + 1]!
    segments.push({
      startSec: a.timeSec,
      endSec: b.timeSec,
      durationSec: b.timeSec - a.timeSec,
      baseFreqStart: a.baseFreq,
      baseFreqEnd: b.baseFreq,
      beatFreqHalfStart: a.beatFreqHalf,
      beatFreqHalfEnd: b.beatFreqHalf,
      volLStart: a.volL,
      volLEnd: b.volL,
      volRStart: a.volR,
      volREnd: b.volR,
      ...entryValues(a, b),
    })
  }
  // JF-D16: with the wrap OFF the last point needs a home of its own — a terminal, zero-duration
  // entry whose start IS that point. Vanilla Gnaural plays it identically (the approach to the
  // final values lives in the previous entry, and a zero-length wrap is inaudible), so only the
  // flag tag is ours; the entries stay a plain .gnaural file.
  // NP-D21: a voice of ONE point gets that same terminal entry whatever the wrap says. Under the
  // wrap the loop above produces nothing, so until now such a voice was written as no entries at
  // all and its values were lost on save — and there was no reason for that any more: NP-D19 made
  // the engine hold a lone zero-duration entry as a flat tone for the whole schedule, which is the
  // owner's own reading of what one point under the wrap means (п. 17).
  const last = points[points.length - 1]
  if (last !== undefined && (!cyclic || points.length === 1)) {
    segments.push({
      startSec: last.timeSec,
      endSec: last.timeSec,
      durationSec: 0,
      baseFreqStart: last.baseFreq,
      baseFreqEnd: last.baseFreq,
      beatFreqHalfStart: last.beatFreqHalf,
      beatFreqHalfEnd: last.beatFreqHalf,
      volLStart: last.volL,
      volLEnd: last.volL,
      volRStart: last.volR,
      volREnd: last.volR,
      ...entryValues(last, last),
    })
  }
  return segments
}

/** BM-D2: the id-carrying twin of pointsToSegments — used ONLY for log snapshot payloads, never
 *  for the file/XML/audio paths (P5: those stay byte-identical to the id-less world). */
export function pointsToSegmentsWithIds(points: readonly GTrackPoint[], cyclic = true): GnauralScheduleEntry[] {
  const segments = pointsToSegments(points, cyclic)
  for (let k = 0; k < segments.length; k += 1) {
    const p = points[k]!
    segments[k] = { ...segments[k]!, pointId: p.id, ...(p.serial !== undefined ? { pointSerial: p.serial } : {}) }
  }
  // Under the wrap the last point has no entry of its own, so its id rides on the last entry's END.
  // With the wrap off it owns the terminal entry, and the loop above already stamped it.
  // NP-D21: so does a LONE point under the wrap — it now owns the one terminal entry (see
  // pointsToSegments), and the loop stamped its `pointId` there. Adding `endPointId` too would put
  // the same id in both slots of a single entry and invite the reader to count two points where the
  // file has one; the reader's lattice (rebasePointIdsDetailed) branches on the same rule.
  if (cyclic && points.length > 1) {
    const lastPoint = points[points.length - 1]!
    segments[segments.length - 1] = {
      ...segments[segments.length - 1]!,
      endPointId: lastPoint.id,
      ...(lastPoint.serial !== undefined ? { endPointSerial: lastPoint.serial } : {}),
    }
  }
  return segments
}

function voiceToEditable(voice: GnauralScheduleVoice, preparseIds: ReadonlySet<number>, cyclic = true): GTrackVoice {
  return {
    id: voice.id,
    type: voice.type,
    typeIndex: voice.typeIndex,
    description: voice.description,
    mono: voice.mono,
    color: voice.color,
    audioFilePath: voice.audioFilePath,
    points: segmentsToPoints(voice.entries, cyclic),
    preparse: preparseIds.has(voice.id),
    ...voiceOwnValues(voice),
  }
}

function scheduleToEditable(data: GnauralScheduleData, preparseIds: ReadonlySet<number>): GTrackSchedule {
  return {
    title: data.title,
    author: data.author,
    description: data.description,
    totalTimeSec: data.totalTimeSec,
    loopCount: data.loopCount,
    overallVolL: data.overallVolL,
    overallVolR: data.overallVolR,
    stereoSwap: data.stereoSwap,
    cyclic: data.cyclic ?? true, // JF-D16: absent = cyclic, the historical behaviour
    voices: data.voices.map((v) => voiceToEditable(v, preparseIds, data.cyclic ?? true)),
  }
}

/** Deep clone an editable schedule (points are plain data, so structuredClone is unnecessary). */
export function cloneSchedule(schedule: GTrackSchedule): GTrackSchedule {
  return {
    ...schedule,
    voices: schedule.voices.map((v) => ({
      ...v,
      points: v.points.map((p) => ({ ...p })),
    })),
  }
}

/** Serialize a schedule back to the dumped shape (used for round-trip verification in GT1.2).
 *  BM-D2/P5: id-free — the file/XML/audio serialization is byte-identical to the pre-id world.
 *  Pass withPointIds ONLY when building a log snapshot payload (identity survives the restart). */
export function editableToSchedule(schedule: GTrackSchedule, withPointIds = false): GnauralScheduleData {
  const voices: GnauralScheduleVoice[] = schedule.voices.map((v) => {
    const entries = withPointIds
      ? pointsToSegmentsWithIds(v.points, schedule.cyclic)
      : pointsToSegments(v.points, schedule.cyclic)
    const totalDurationSec = v.points.length > 0 ? v.points[v.points.length - 1]!.timeSec : 0
    return {
      id: v.id,
      type: v.type,
      typeIndex: v.typeIndex,
      description: v.description,
      hidden: false,
      muted: false,
      mono: v.mono,
      color: v.color,
      audioFilePath: v.audioFilePath,
      ...voiceOwnValues(v),
      totalDurationSec,
      entryCount: entries.length,
      entries,
    }
  })
  return {
    title: schedule.title,
    author: schedule.author,
    description: schedule.description,
    totalTimeSec: schedule.totalTimeSec,
    loopCount: schedule.loopCount,
    overallVolL: schedule.overallVolL,
    overallVolR: schedule.overallVolR,
    stereoSwap: schedule.stereoSwap,
    // JF-D16: emitted ONLY when off, matching the dump — an always-present field would move every
    // existing signature (scheduleContentSignature runs this shape through scheduleToEditable).
    ...(schedule.cyclic ? {} : { cyclic: false }),
    voiceCount: voices.length,
    voices,
  }
}

// ---------------------------------------------------------------------------
// Derived-axis helpers (GT-D6).
// ---------------------------------------------------------------------------

export function pointBeatFreq(p: GTrackPoint): number {
  return p.beatFreqHalf * 2
}
export function pointVolume(p: GTrackPoint): number {
  return (p.volL + p.volR) / 2
}
/** Stereo balance in [-1, 1]: -1 = full left, 0 = centred, +1 = full right. */
export function pointBalance(p: GTrackPoint): number {
  const sum = p.volL + p.volR
  if (sum === 0) return 0
  return (p.volR - p.volL) / sum
}

// ---------------------------------------------------------------------------
// The editable model with an undo/redo history and a dirty flag.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// JF1.1 (journal-first JF-D2): the pipeline's precision quantum. The dump prints every point field
// with FormatFloat('0.000') (GnauralSchedule.pas scheduleToJson) and the XML patcher writes
// toFixed(6), so a model value finer than 1e-3 cannot survive the save → reload round trip — the
// post-save rebuild would then fire on every write-through save. Quantizing the MUTATED voices at
// commit makes the round trip exact (probe 2026-08-01: 300 accumulated 0.123 s segments round-trip
// byte-exactly; unquantized drag floats drift on every field).
// ---------------------------------------------------------------------------

/** Round a point value to the precision the .gnaural pipeline can actually persist. */
export function quantizeGnauralValue(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : value
}

function quantizePointForFile(p: GTrackPoint): GTrackPoint {
  const timeSec = quantizeGnauralValue(p.timeSec)
  const baseFreq = quantizeGnauralValue(p.baseFreq)
  const beatFreqHalf = quantizeGnauralValue(p.beatFreqHalf)
  const volL = quantizeGnauralValue(p.volL)
  const volR = quantizeGnauralValue(p.volR)
  const own = mapPointValues(p, quantizeGnauralValue)
  if (
    timeSec === p.timeSec && baseFreq === p.baseFreq && beatFreqHalf === p.beatFreqHalf
    && volL === p.volL && volR === p.volR && samePointValues(own, p)
  ) return p
  return { ...p, timeSec, baseFreq, beatFreqHalf, volL, volR, ...own }
}

/**
 * sam-voice SAM-D8: every point of a voice HAS the fields of its type (a SAM point — a depth), and no other type's. A
 * point that came without one (pasted from a binaural voice, the first point of an empty voice) gets the engine's
 * default, one out of range — the bound the engine would play. That is what the dump will say of the saved file, and a model that
 * says otherwise is rebuilt on reload, journal and all (JF7.6). Run at commit, so no gesture has to remember it.
 */
function settleVoicePoints(v: GTrackVoice): GTrackVoice {
  let points: GTrackPoint[] | null = null
  for (let i = 0; i < v.points.length; i += 1) {
    const p = v.points[i]!
    const settled = settlePoint(p, v.typeIndex)
    if (settled === p) continue
    if (points === null) points = [...v.points]
    points[i] = settled
  }
  return points === null ? v : { ...v, points }
}

function quantizeVoiceForFile(v: GTrackVoice): GTrackVoice {
  let points: GTrackPoint[] | null = null
  for (let i = 0; i < v.points.length; i += 1) {
    const q = quantizePointForFile(v.points[i]!)
    if (q !== v.points[i]) {
      if (points === null) points = [...v.points]
      points[i] = q
    }
  }
  return points === null ? v : { ...v, points }
}

/**
 * JF7.6: the .gnaural format is CYCLIC — a voice stores only its segments' STARTS, and the end of
 * the last segment wraps to the first point (GnauralSchedule.pas:678-697). The last point's VALUES
 * therefore do not exist in the file: whatever is written there, the dump brings back the first
 * point's. Leaving the model free to disagree is what killed the journal — measured on the owner's
 * wakeup.gnaural: an edit of the last point made the reload differ from the model, buildModel took
 * the FULL REBUILD branch, the in-memory history was dropped and every point id was re-minted, so
 * the journal's own deltas stopped applying to the chain and adoption refused the whole log.
 *
 * The model now holds the format's own invariant, so a save round-trip is exact. Editing the last
 * point's values becomes possible only once the schedule is marked non-cyclic (JF-D16, phase A2) —
 * that is the owner's chosen design, and this is the state until it lands.
 */
function mirrorCyclicTail(v: GTrackVoice): GTrackVoice {
  const n = v.points.length
  if (n < 2) return v
  const first = v.points[0]!
  const last = v.points[n - 1]!
  if (
    last.baseFreq === first.baseFreq && last.beatFreqHalf === first.beatFreqHalf
    && last.volL === first.volL && last.volR === first.volR && samePointValues(last, first)
  ) return v
  const points = [...v.points]
  points[n - 1] = {
    ...withPointValues(last, first), // a field the first point lacks, the last one loses too
    baseFreq: first.baseFreq,
    beatFreqHalf: first.beatFreqHalf,
    volL: first.volL,
    volR: first.volR,
  }
  return { ...v, points }
}

/** JF7.6: the schedule's duration is DERIVED (Gnaural: max voice duration) — the dump recomputes it,
 *  so a model that kept the loaded value diverged from the file the moment a last point moved. */
function scheduleDuration(voices: readonly GTrackVoice[]): number {
  let total = 0
  for (const v of voices) {
    const last = v.points[v.points.length - 1]
    if (last !== undefined && last.timeSec > total) total = last.timeSec
  }
  return total
}

/** BM-D3 (id-invariance): signatures are computed over an id-less projection whose JSON is
 *  byte-identical to the pre-id serialization — existing snapshot anchors and file-derived
 *  signatures keep converging. The explicit field-by-field rebuild also pins the key order. SAM-D7: the
 *  fields of a voice type join it only where a point has them, by the same rule as `cyclic` below. */
function signature(schedule: GTrackSchedule, tag = 'signature'): string {
  const start = perfNow()
  // JF-D16 (signature compatibility): `cyclic` joins the signature ONLY when it is off. Destructuring
  // it out leaves every other key in its original order, so a cyclic schedule — which is every file
  // written before the flag existed — produces the exact same JSON it always did, and no stored
  // signature (file anchors, journal snapshots) moves. Off is new, so its key order is free.
  const { cyclic, ...rest } = schedule
  const base = cyclic ? rest : { ...rest, cyclic: false }
  const result = JSON.stringify({
    ...base,
    voices: schedule.voices.map((v) => ({
      ...v,
      points: v.points.map((p) => ({
        timeSec: p.timeSec,
        baseFreq: p.baseFreq,
        beatFreqHalf: p.beatFreqHalf,
        volL: p.volL,
        volR: p.volR,
        ...pointValues(p),
      })),
    })),
  })
  perfLogVerbose(`signature[${tag}]`, start, scheduleSize(schedule))
  return result
}

/**
 * voice-color-history VCH-D2 (F-0146): a voice's COLOUR is a reflection of the project's `voiceState`
 * section (the server mixes it into every dump), not schedule content — the same standing mute and
 * hide already had, simply because GTrackVoice never carried them. The colour does ride in the
 * signature (the voice spread above), and changing the formula is not an option: signatures already
 * lie on disk in journals and snapshot anchors (BM-D3, JF-D16), and a formula that moved would refuse
 * every one of them after an update. So the signature stays as it is and the COMPARISON forgets the
 * colour: every value of a voice's `"color"` key becomes `null` on both sides.
 *
 * Why a textual rewrite is exact: the key is written by JSON.stringify, so inside any string value a
 * quote is escaped (`\"`) and the sequence `"color":` can begin only at a real key — the lookbehind
 * pins it to the position right after `{` or `,`. Only voices have that key (the schedule and the
 * point projection do not).
 */
const VOICE_COLOR_KEY = /(?<=[{,])"color":(?:null|"(?:[^"\\]|\\.)*")/g

export function voiceColorBlindSignature(sig: string): string {
  return sig.replace(VOICE_COLOR_KEY, '"color":null')
}

// A memo for the SECOND argument: the journal's replay compares a run of states with the same file
// signature, so that side is rewritten once, not once per step.
let blindRefIn: string | null = null
let blindRefOut = ''

/** VCH-D2: do two signatures describe the same CONTENT — voice colours not counted? Every comparison of
 *  the model or the journal with the file goes through this, never through `===` on the raw strings. */
export function sameScheduleContent(a: string, b: string): boolean {
  if (a === b) return true
  if (b !== blindRefIn) {
    blindRefOut = voiceColorBlindSignature(b)
    blindRefIn = b
  }
  return voiceColorBlindSignature(a) === blindRefOut
}

/** UC-D1/UC-D2 (undo-command-log): one undo STEP = the changed-voice deltas of a transaction. The
 *  editor never adds/removes voices (only their points change), so a step maps voiceId -> the voice
 *  before and after; undo swaps in `before`, redo swaps in `after`. */
export interface GTrackVoiceDelta {
  readonly voiceId: number
  readonly before: GTrackVoice
  readonly after: GTrackVoice
}

/** undo-branch-merge BM-D4: the point-level delta — ONLY the points that changed. null side =
 *  insertion/removal; the indexes pin the exact array position on each side, so replay
 *  reconstructs byte-exact order even across crossover re-sorts (unchanged points keep their
 *  relative order and fill the remaining slots). */
export interface GTrackPointDelta {
  readonly id: string
  readonly before: GTrackPoint | null
  readonly beforeIndex: number | null
  readonly after: GTrackPoint | null
  readonly afterIndex: number | null
}

export interface GTrackVoicePointsDelta {
  readonly voiceId: number
  /** The voice name at commit time — the panel label without carrying the whole voice. */
  readonly description: string
  readonly points: readonly GTrackPointDelta[]
}

/** new-project NP-D6: the voice LIFECYCLE delta — a voice APPEARING in or DISAPPEARING from the
 *  schedule. The other two forms both describe a voice that exists on both sides; this is the pair
 *  the diff never had, and its absence is exactly why adding or removing a voice produced no delta
 *  at all (commitEdit walks `before.voices` against an after-twin and skipped anything unpaired —
 *  «работает, но не отменяется», the F-0034 shape).
 *
 *  `index` is the position in `schedule.voices` on the side where the voice EXISTS (the after side
 *  for 'add', the before side for 'remove'), so applyDelta SPLICES there instead of mapping: undo
 *  puts a voice back where it was, not at the end.
 *
 *  `lanes` is the voice's membership in the lanes that showed it. Lanes are a project SECTION, not
 *  part of the schedule, so nothing else would carry it and undo would bring the voice back with no
 *  lane to live in. NP1.2 only RECORDS it (this model knows nothing about lanes) — applying it,
 *  i.e. cleaning a removed voice out and recreating an emptied lane, is NP1.4's business. */
/** NP1.4 (NP-D6): «undo ... воссоздавая удалённые дорожки по снимку». The snapshot itself is the
 *  LANES layer's own persisted form (StoredLane — the shape the project's `lanes` section holds), and
 *  this model deliberately does not know it: importing the composable here would turn a pure module
 *  into a Vue one. So the declared shape is the MINIMUM the journal itself has to vouch for, and
 *  everything else the lane carries (modes, heights, solo, flags) rides along untouched.
 *
 *  `laneIndex` is the one thing the stored form does NOT carry: in the project section a lane's place
 *  is its position in the array, and a snapshot torn out of that array loses it — yet NP-D6 asks for
 *  the lane back «на прежнем месте». */
export interface GTrackVoiceLaneSnapshot {
  /** The lane's own id — the same number as the ref's `laneId`, so the snapshot reads on its own. */
  readonly id: number
  /** The lane's place in the LANE LIST at the moment the snapshot was taken. */
  readonly laneIndex: number
}

export interface GTrackVoiceLaneRef {
  readonly laneId: number
  /** The voice's position inside that lane's voice list. */
  readonly position: number
  /** NP1.4 (NP-D6): the lane's stored form, filled ONLY where the lane will not survive this
   *  lifecycle op (a removal that empties it; an add that created it for this one voice) — those are
   *  the only lanes undo/redo has to BUILD rather than find. Filling it everywhere would put a full
   *  lane record into every journal step that ever touches a voice, to describe a lane that is still
   *  right there. The snapshot holds the lane WITHOUT this voice: membership is already `position`,
   *  and saying it twice is how the two halves get to disagree. */
  readonly lane?: GTrackVoiceLaneSnapshot
}

export interface GTrackVoiceLifecycleDelta {
  readonly voiceId: number
  readonly op: 'add' | 'remove'
  readonly index: number
  readonly voice: GTrackVoice
  readonly lanes: readonly GTrackVoiceLaneRef[]
  /** NP5.5: состояние голоса в секции проекта `voiceState` (цвет / скрытость / приглушение) —
   *  ровно по той же причине, по какой рядом лежит `lanes`: секция ключуется id голоса, id
   *  удалённого голоса СВОБОДЕН (`nextVoiceId` = максимум живых плюс один), и без этой записи
   *  добавленному голосу молча достаётся чужое приглушение, а отмене удаления неоткуда вернуть
   *  своё. Модель ни секции, ни её значений не знает и не толкует — как и с дорожками, она лишь
   *  перевозит запись от мутатора в дельту; толкует правило voice-state-model.ts.
   *
   *  ТРИ СОСТОЯНИЯ ПОЛЯ РАЗЛИЧНЫ. Запись — «вот его состояние»; `null` — «состояния нет» (так
   *  помечает себя ДОБАВЛЕНИЕ: новый голос ничего не наследует); ОТСУТСТВИЕ поля — «шаг об этом
   *  не говорит»: так выглядят все шаги, записанные до NP5.5 (BM-D4, читаемы всегда), и такой шаг
   *  обязан оставить секцию нетронутой. */
  readonly voiceState?: VoiceStateEntry | null
  /** NP7.6 (NP-D29, владелец: «возвращать всё»): исключён ли голос из общих графиков (волна и
   *  спектр микса) — вторая секция проекта, которая ключуется id голоса (`mixExcluded`, множество
   *  исключённых). Везётся ТЕМ ЖЕ путём и с ТЕМИ ЖЕ тремя состояниями, что и `voiceState` рядом:
   *  `true`/`false` — «вот его членство» (добавление пишет `false`: новый голос ничего не наследует),
   *  ОТСУТСТВИЕ поля — «шаг об этом не говорит» (все шаги до NP7.6). Толкует правило
   *  voice-state-model.ts (`mixExcludedAfterLifecycleStep`), модель лишь перевозит. */
  readonly mixExcluded?: boolean
  /** voice-block-restore VBR-D2 (F-0137): ТОЛЬКО у `remove` — блок голоса в файле на момент удаления, строкой
   *  (с отступом, от начала строки до `</voice>`, extractVoiceBlockLine). Отмена удаления отдаёт его записи, и голос
   *  возвращается в файл ПРЕЖНИМ блоком байт в байт (VBR-D1: все теги, их порядок, `<voice_mute>`), а не новым из
   *  модели. Почему в шаге: откат корпуса и отмена после переоткрытия идут в новой сессии — блок обязан пережить
   *  перезапуск, а журнал на сервере его переживает (сервер дельту не толкует). Кладёт вызывающий removeVoice тем же
   *  путём, что и `voiceState` (запись GTrackVoiceProjectRecord): модель текст не толкует, только перевозит.
   *  ОТСУТСТВИЕ поля — «шаг блока не знает»: все шаги до плана и удаление, при котором клиент не знал текущего текста
   *  файла (VBR-D3); такая отмена пишет блок из модели, как прежде. */
  readonly fileBlock?: string
}

/** NP5.5 + NP7.6: всё, что вызывающий сообщает модели о секциях проекта уходящего или
 *  появляющегося голоса, — ОДНА запись на голос, а не по карте на каждую секцию: секции едут в
 *  дельту одним путём, и третья такая секция будет третьим полем здесь, а не третьим механизмом.
 *  Поле, которого вызывающий не сказал, в дельту не попадает вовсе (см. `voiceState` выше). */
export type GTrackVoiceProjectRecord = Pick<GTrackVoiceLifecycleDelta, 'voiceState' | 'mixExcluded' | 'fileBlock'>

/** Только СКАЗАННЫЕ поля записи. `{ voiceState: undefined }` — не то же, что пустая запись: ключ с
 *  `undefined` в памяти проходит проверку `'voiceState' in delta`, и правило прочло бы его как
 *  «записи нет» и вычистило бы чужую запись. Сериализация журнала такой ключ выбросила бы, живой
 *  шаг в памяти — нет. */
function spokenProjectRecord(aRecord: GTrackVoiceProjectRecord | undefined): GTrackVoiceProjectRecord {
  if (aRecord === undefined) return {}
  return {
    ...(aRecord.voiceState !== undefined ? { voiceState: aRecord.voiceState } : {}),
    ...(aRecord.mixExcluded !== undefined ? { mixExcluded: aRecord.mixExcluded } : {}),
    ...(typeof aRecord.fileBlock === 'string' ? { fileBlock: aRecord.fileBlock } : {}), // VBR-D2
  }
}

/** A step's per-voice delta: the compact point form (new commits), the legacy whole-voice
 *  before/after (steps read back from old log payloads — readable forever, BM-D4; also every
 *  non-point voice change, e.g. the fix-preparse flag), or the NP-D6 lifecycle form. */
export type GTrackStepVoiceDelta = GTrackVoiceDelta | GTrackVoicePointsDelta | GTrackVoiceLifecycleDelta

export const isPointsDelta = (delta: GTrackStepVoiceDelta): delta is GTrackVoicePointsDelta => {
  return 'points' in delta
}

/** NP-D6: `op` is the lifecycle form's own key — neither other form has a field by that name. ASK
 *  THIS BEFORE falling through to the whole-voice branch anywhere: that branch reads `before` /
 *  `after`, which a lifecycle delta simply does not have. */
export const isLifecycleDelta = (delta: GTrackStepVoiceDelta): delta is GTrackVoiceLifecycleDelta => {
  return 'op' in delta
}

/** The legacy whole-voice form — the delta that is neither compact-point nor lifecycle. Exists so
 *  the readers that only understand that form say so in one place instead of listing the other two. */
export const isWholeVoiceDelta = (delta: GTrackStepVoiceDelta): delta is GTrackVoiceDelta => {
  return !isPointsDelta(delta) && !isLifecycleDelta(delta)
}
/** UG2.2 (undo-global-journal, UG-D2): a step is a COMMIT — voice deltas plus metadata for the
 *  operations panel (kind + label) and a stable id + timestamp as the groundwork for a future
 *  git-like version model (the linear log is the "main branch" special case). */
/** JF6.4: the schedule's own properties — everything the «Свойства расписания» dialog edits.
 *  `totalTimeSec` is NOT here: it is derived from the points (JF7.6) and nobody may type it. */
export interface GTrackScheduleMeta {
  readonly title: string
  readonly author: string
  readonly description: string
  readonly loopCount: number
  readonly overallVolL: number
  readonly overallVolR: number
  readonly stereoSwap: boolean
  readonly cyclic: boolean
}

export const SCHEDULE_META_FIELDS: readonly (keyof GTrackScheduleMeta)[] = [
  'title', 'author', 'description', 'loopCount', 'overallVolL', 'overallVolR', 'stereoSwap', 'cyclic',
]

/** JF6.2 (JF-D16): a DOCUMENT-level change. The editor's steps have always been per-voice; the
 *  cyclic flag was the first property that belongs to the schedule itself, and JF6.4 widened it to
 *  the rest of them. Kept as its own optional field so every step ever written stays readable and
 *  every reader that only cares about voices keeps working untouched. Only the CHANGED keys are
 *  recorded — a step that renamed the author says nothing about the volumes. */
export interface GTrackScheduleDelta {
  readonly before: Partial<GTrackScheduleMeta>
  readonly after: Partial<GTrackScheduleMeta>
}

/** PS7.2 (владелец 2026-08-11: «Нужно расширить формат журнала, нужно запоминать текущий активный
 *  узел, если это применимо к операции»). Активная точка в момент жеста — то, к чему отмена шага
 *  должна вернуть пользователя.
 *
 *  Для модели это НЕПРОЗРАЧНАЯ пометка: она не выбирает точку и не восстанавливает выделение (это
 *  дело слоя дорожек), а лишь переносит её из жеста в шаг и дальше в журнал — чтобы отмена после
 *  перезапуска знала не меньше, чем в живой сессии.
 *
 *  Записаны ОБА адреса точки: `pointId` переживает перезапуск (id точек едут в снимках журнала,
 *  BM-D2/JF7.8), а `pointIndex` остаётся единственным адресом там, где идентичность пере-минтили
 *  (JPI2.2) или шаг пришёл из старого журнала без id. */
export interface GTrackStepSelection {
  readonly voiceId: number
  /** Индекс точки в состоянии ДО шага. */
  readonly pointIndex: number
  /** Id той же точки; null — состояние без идентичности (шаг из старого журнала). */
  readonly pointId: string | null
  /** Дорожка, в которой точка была активна: один голос может лежать в нескольких. Id дорожек
   *  переживают перезапуск (они хранятся в разделе проекта), но не гарантированно — читатель
   *  обязан уметь найти дорожку по голосу. */
  readonly laneId: number
}

export interface GTrackUndoStep {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly atMs: number
  readonly voices: readonly GTrackStepVoiceDelta[]
  /** Absent in every step written before JF6.2, and in every step that touches only voices. */
  readonly schedule?: GTrackScheduleDelta
  /** PS7.2: активная точка в момент жеста. ОТСУТСТВУЕТ = шаг об этом ничего не знает (всё, что
   *  записано до PS7.2, и всякий шаг из реплея/усыновления) — отмена такого шага выделение не
   *  трогает. `null` = активной точки НЕ было, и отмена обязана снять выделение: «если она вообще
   *  была» из требования владельца. Различие несёт JSON, поэтому оно переживает журнал. */
  readonly selection?: GTrackStepSelection | null
}

/** project-store PR2.2 (PR-D8) + UC-D3/UC-D5 + UG-D3: the persistable undo history, v3 — a compact
 *  action log (steps of voice-deltas + commit metadata) + a cursor. currentSig pins the state the
 *  log chains to, so a journal is only ever adopted onto the exact schedule it was exported from.
 *  v1 (snapshot) and v2 (no step metadata) journals are rejected by isGTrackUndoJournal ->
 *  discarded on load (UG-D3: history is best-effort per file, no converter). */
export interface GTrackUndoJournal {
  readonly version: 3
  readonly currentSig: string
  /** UG3.2c (req 4): the signature of the SAVED state the log chains through + its position in
   *  `steps`. Present only while that position is inside the exported window. Lets a restart adopt
   *  the journal even when the session ended with unsaved edits (currentSig then matches nothing on
   *  disk): the model adopts at baseCursor and the lost unsaved tail becomes REDO. */
  readonly baseSig?: string
  readonly baseCursor?: number
  readonly cursor: number
  readonly steps: readonly GTrackUndoStep[]
}

/** UG2.1 (undo-global-journal, UG-D1): the undo action log + cursor as a standalone container. It is
 *  owned by the lanes layer and passed into every GTrackModel built for the same file, so a model
 *  rebuild (save round-trip, schedule re-emit) no longer drops the history. Mutated in place by the
 *  owning model. */
export interface GTrackHistory {
  steps: GTrackUndoStep[]
  cursor: number
  /** voice-block-restore VBR-D4 (F-0137): the old file block of each voice that is back by an UNDONE removal
   *  whose step kept one (`fileBlock`), until the voice moves again — the writer puts that block back
   *  instead of a new one (patchGnauralXml `restoredVoiceBlocks`). Not derivable from the steps: a new edit
   *  after the undo cuts the removal off the redo tail, yet the voice still has to reach the file with its old
   *  block. Lives HERE, in the container, because the container is what a rebuilt model inherits (the
   *  post-save rebase) — the history and what its undos owe the file travel together. Optional: a container
   *  built as a bare literal gets one on first use. */
  restoredVoiceBlocks?: Map<number, string>
}

export function createGTrackHistory(): GTrackHistory {
  return { steps: [], cursor: 0, restoredVoiceBlocks: new Map() }
}

// UG2.2: session-unique step-id suffix (ids arriving from an adopted journal are kept as-is).
let stepSeq = 0

/** Value equality of the point fields (ids excluded) — shared with the merge planner (BM2.1). */
export const pointFieldsEqual = (a: GTrackPoint, b: GTrackPoint): boolean => {
  return a.timeSec === b.timeSec && a.baseFreq === b.baseFreq && a.beatFreqHalf === b.beatFreqHalf &&
    a.volL === b.volL && a.volR === b.volR && samePointValues(a, b)
}

/** BM-D4: diff two point lists by id into the compact delta form. */
/**
 * JPI2.2: do these two point lists live in the SAME identity space? One shared id is enough — a real
 * edit always keeps most of them, while a state rebuilt from a fresh parse shares none. Both empty
 * counts as shared: there is nothing to confuse, and the caller's `av === bv` guard already skipped
 * the no-op case.
 */
function sharesPointIdentity(before: readonly GTrackPoint[], after: readonly GTrackPoint[]): boolean {
  if (before.length === 0 || after.length === 0) return before.length === after.length
  const beforeIds = new Set(before.map((p) => p.id))
  return after.some((p) => beforeIds.has(p.id))
}

function diffVoicePoints(before: readonly GTrackPoint[], after: readonly GTrackPoint[]): GTrackPointDelta[] {
  const afterById = new Map(after.map((p, i) => [p.id, { p, i }]))
  const out: GTrackPointDelta[] = []
  before.forEach((bp, bi) => {
    const a = afterById.get(bp.id)
    if (a === undefined) {
      out.push({ id: bp.id, before: bp, beforeIndex: bi, after: null, afterIndex: null })
    } else if (!pointFieldsEqual(bp, a.p)) {
      out.push({ id: bp.id, before: bp, beforeIndex: bi, after: a.p, afterIndex: a.i })
    }
  })
  const beforeIds = new Set(before.map((p) => p.id))
  after.forEach((ap, ai) => {
    if (!beforeIds.has(ap.id)) {
      out.push({ id: ap.id, before: null, beforeIndex: null, after: ap, afterIndex: ai })
    }
  })
  return out
}

/**
 * F-0003: diagnostics hook for applyPointsDeltaSide. gtrack-model is a pure module with no imports,
 * and it stays that way — the reporter is installed from outside (use-gtrack-lanes wires it to the
 * journal trail). Never throws, never changes the result.
 */
export type DeltaIdMismatchReporter = (aInfo: {
  readonly side: 'before' | 'after'
  readonly expected: number
  readonly missing: number
  readonly points: number
  readonly willGrowTo: number
}) => void

// editor-tabs ET2.2 (ET-D9): there is no process-wide reporter any more. Every open tab has its own
// lane layer, and a refused move must raise the flag of the tab whose journal refused it — the old
// global slot (`setDeltaIdMismatchReporter`) belonged to whichever layer was built LAST. Resolution,
// nearest first: the model's own reporter (`GTrackModel.deltaIdMismatchReporter`), then the one
// installed for a synchronous run (`withDeltaIdMismatchReporter` — a layer's temporary models during
// an adoption probe, the track-history reconstruction). Nothing installed — nothing reported.
let scopedDeltaMismatchReporter: DeltaIdMismatchReporter | null = null

/** ET2.2: run `aRun` (synchronously) with `aReporter` answering for every delta applied inside it. */
export function withDeltaIdMismatchReporter<T>(aReporter: DeltaIdMismatchReporter | null, aRun: () => T): T {
  if (aReporter === null) return aRun()
  const outer = scopedDeltaMismatchReporter
  scopedDeltaMismatchReporter = aReporter
  try {
    return aRun()
  } finally {
    scopedDeltaMismatchReporter = outer
  }
}

const currentDeltaMismatchReporter = (): DeltaIdMismatchReporter | null => scopedDeltaMismatchReporter

/** Are the ids this delta expects to find actually present? Cheap (a Set + one pass). */
function deltaIdMismatch(
  points: readonly GTrackPoint[],
  deltas: readonly GTrackPointDelta[],
  side: 'before' | 'after',
): { expected: number; missing: number; points: number; willGrowTo: number } | null {
  const present = new Set(points.map((p) => p.id))
  // Applying the 'after' side means going FORWARD, so the points that must already be there are the
  // 'before' ones; going backwards it is the other way round.
  const expected = deltas.filter((d) => (side === 'after' ? d.before : d.after) !== null)
  const missing = expected.filter((d) => !present.has(d.id))
  if (missing.length === 0) return null
  const added = deltas.filter((d) => (side === 'after' ? d.after : d.before) !== null).length
  return {
    expected: expected.length,
    missing: missing.length,
    points: points.length,
    willGrowTo: points.length - (expected.length - missing.length) + added,
  }
}

function reportDeltaIdMismatch(
  points: readonly GTrackPoint[],
  deltas: readonly GTrackPointDelta[],
  side: 'before' | 'after',
): void {
  const reporter = currentDeltaMismatchReporter()
  if (reporter === null) return
  const info = deltaIdMismatch(points, deltas, side)
  if (info !== null) reporter({ side, ...info })
}

/**
 * JPI2.1: can this point delta be applied to `points` at all? False means the delta was recorded in
 * a foreign id space — the points it means to remove are not here, and applying it would ADD its
 * whole target side on top of what is already there (removal is by id and therefore conditional;
 * insertion is unconditional — that asymmetry is what turned «replace» into «concatenate» in
 * F-0003). The caller must refuse the move rather than corrupt the schedule.
 */
export function pointsDeltaApplicable(
  points: readonly GTrackPoint[],
  deltas: readonly GTrackPointDelta[],
  side: 'before' | 'after',
): boolean {
  return deltaIdMismatch(points, deltas, side) === null
}

/** BM-D4: apply one side of a point delta to a point list. Delta'd ids are pulled out, the
 *  unchanged points keep their relative order, and the target-side points are spliced back at
 *  their recorded indexes — reconstructing the exact target array. Exported since JF3.3: the
 *  track-history view walks steps backwards/forwards with it to reconstruct a voice's past state. */
export function applyPointsDeltaSide(points: readonly GTrackPoint[], deltas: readonly GTrackPointDelta[], side: 'before' | 'after'): GTrackPoint[] {
  const touched = new Set(deltas.map((d) => d.id))
  const result = points.filter((p) => !touched.has(p.id))
  // F-0003: this reconstruction is BY ID. A delta whose source-side point is not in `points` removes
  // nothing and still splices its target-side point in — so a full delta against a foreign-id array
  // does not replace that array, it CONCATENATES with it (JF7.4 saw the small version of this: «a
  // phantom 87th point»). Ids drift whenever a model is rebuilt while its history is carried
  // (adoptPointIdsFrom copies positionally). Report it; the caller is free to keep going.
  reportDeltaIdMismatch(points, deltas, side)
  const placed = deltas
    .map((d) => ({ point: side === 'before' ? d.before : d.after, index: side === 'before' ? d.beforeIndex : d.afterIndex }))
    .filter((x): x is { point: GTrackPoint; index: number } => x.point !== null && x.index !== null)
    .sort((a, b) => a.index - b.index)
  for (const { point, index } of placed) {
    result.splice(Math.max(0, Math.min(index, result.length)), 0, { ...point })
  }
  return result
}

/** LER-D2 (F-0134): the first positional pair of one voice that is not the same point. */
export interface GTrackPairRefusal {
  /** Position of the pair in both lists. */
  readonly index: number
  /** Time of the previous model's point at `index`. */
  readonly previousSec: number
  /** Time of the rebuilt model's (the dump's) point at `index`. */
  readonly rebuiltSec: number
  /** The previous point's neighbour that is nearer to the rebuilt point than its pair. */
  readonly nearerSec: number
}

/** LER-D2: why adoptPointIdsFrom refused — the voice and its first crossed pair. */
export interface GTrackIdTransferRefusal extends GTrackPairRefusal {
  readonly voiceId: number
}

/**
 * LER-D2 (F-0134): may ids travel by position between two point lists of one voice? Only when every
 * positional pair is the same point: the rebuilt (dump) point is no farther from its pair than from the
 * pair's neighbours in the previous list. Equal distances pass (equal times are legal: points may share
 * a time). No threshold: format drift moves a time by a rounding step, far less than the gap to a
 * neighbour, while a crossed point (F-0134: the live edit put the point at 100 behind 200 and 300, and
 * the dump came back with it at 100) leaves some dump point nearer a neighbour of its pair than the pair.
 * Lists of different lengths are not this question (the caller leaves such a voice alone). Null — ok.
 */
export function positionalIdTransferRefusal(
  previous: readonly { readonly timeSec: number }[],
  rebuilt: readonly { readonly timeSec: number }[],
): GTrackPairRefusal | null {
  const n = Math.min(previous.length, rebuilt.length)
  for (let i = 0; i < n; i += 1) {
    const p = previous[i]!.timeSec
    const r = rebuilt[i]!.timeSec
    const d = Math.abs(r - p)
    for (const j of [i - 1, i + 1]) {
      if (j < 0 || j >= n) continue
      const pn = previous[j]!.timeSec
      if (Math.abs(r - pn) < d) return { index: i, previousSec: p, rebuiltSec: r, nearerSec: pn }
    }
  }
  return null
}

/** UG2.1: signature of raw dump content as the editor would model it — directly comparable with a
 *  model's savedSignature/currentSignature (the same scheduleToEditable path). */
export function scheduleContentSignature(data: GnauralScheduleData, preparseIds: Iterable<number>): string {
  return signature(scheduleToEditable(data, new Set(preparseIds)), 'scheduleContentSignature')
}

/**
 * NP3.3: signature of a schedule the editor already holds — the SAME function behind
 * `currentSignature`/`savedSignature`, exposed so that a schedule built without a model (the noname
 * template, composables/noname-template.ts) is comparable with a live one. Exported rather than
 * re-implemented: `signature()` carries BM-D3's id-less projection and JF-D16's `cyclic`
 * compatibility rule, and a second spelling of either would compare two different things.
 */
export function scheduleSignature(schedule: GTrackSchedule): string {
  return signature(schedule, 'scheduleSignature')
}

/** UG3.2b (undo-global-journal, req 12): a human-oriented diff of one step — WHICH points changed
 *  and HOW (was/became), for the operations-panel hover tooltip. Pure and bounded. Same-length
 *  point lists are paired by index (field edits, clamp moves); a length change is resolved as
 *  added/removed points via a time-multiset diff (stable enough for display under crossover). */
export interface GTrackStepFieldChange {
  readonly field: GTrackPointField
  /** SAM-D15: null — the point has no such field on this side (only the depth can be absent). */
  readonly before: number | null
  readonly after: number | null
}

export interface GTrackStepPointChange {
  readonly voiceId: number
  readonly change: 'changed' | 'added' | 'removed'
  /** Point index (in `after` for changed/added, in `before` for removed). */
  readonly index: number
  /** PS-D3 (owner req 3): the index the point HELD before this step, present only when the step
   *  moved it (a drag through neighbours) — the journal tip renders «старый → новый». */
  readonly fromIndex?: number
  /** The point shown (the after-state for changed/added, the removed point for 'removed'). */
  readonly point: GTrackPoint
  /** Field-level was/became — non-empty only for 'changed'. */
  readonly fields: readonly GTrackStepFieldChange[]
}

export function describeStepChanges(step: GTrackUndoStep, maxChanges = 8): GTrackStepPointChange[] {
  const allFields = pointFields()
  const out: GTrackStepPointChange[] = []
  for (const d of step.voices) {
    if (out.length >= maxChanges) break
    // NP-D6: a lifecycle delta is not a point-level edit — a whole voice arrived or left, and
    // describeStepVoiceLifecycle is what explains that. Skipping here keeps every point counter
    // (and the journal title's «N точек») about points the user actually moved.
    if (isLifecycleDelta(d)) continue
    // BM-D4: the point form IS the diff — exact by id, no positional guessing.
    if (isPointsDelta(d)) {
      for (const pd of d.points) {
        if (out.length >= maxChanges) break
        if (pd.before !== null && pd.after !== null) {
          const fields: GTrackStepFieldChange[] = []
          for (const f of allFields) {
            if (pd.before[f] !== pd.after[f]) fields.push({ field: f, before: pd.before[f] ?? null, after: pd.after[f] ?? null })
          }
          // PS-D3: a moved point names its old position too (the delta pins both indexes exactly).
          const moved = pd.beforeIndex !== null && pd.afterIndex !== null && pd.beforeIndex !== pd.afterIndex
          if (fields.length > 0) {
            out.push({
              voiceId: d.voiceId,
              change: 'changed',
              index: pd.afterIndex ?? 0,
              ...(moved ? { fromIndex: pd.beforeIndex! } : {}),
              point: pd.after,
              fields,
            })
          }
        } else if (pd.after !== null) {
          out.push({ voiceId: d.voiceId, change: 'added', index: pd.afterIndex ?? 0, point: pd.after, fields: [] })
        } else if (pd.before !== null) {
          out.push({ voiceId: d.voiceId, change: 'removed', index: pd.beforeIndex ?? 0, point: pd.before, fields: [] })
        }
      }
      continue
    }
    const b = d.before.points
    const a = d.after.points
    if (b.length === a.length) {
      for (let i = 0; i < a.length && out.length < maxChanges; i += 1) {
        const fields: GTrackStepFieldChange[] = []
        for (const f of allFields) {
          if (b[i]![f] !== a[i]![f]) fields.push({ field: f, before: b[i]![f] ?? null, after: a[i]![f] ?? null })
        }
        if (fields.length > 0) out.push({ voiceId: d.voiceId, change: 'changed', index: i, point: a[i]!, fields })
      }
      continue
    }
    // A length change: report the surplus side. Times present in the shorter list are matched away
    // as a multiset; what remains in the longer list is what was added (or removed).
    const grew = a.length > b.length
    const longer = grew ? a : b
    const shorter = grew ? b : a
    const remaining = new Map<number, number>()
    for (const p of shorter) remaining.set(p.timeSec, (remaining.get(p.timeSec) ?? 0) + 1)
    for (let i = 0; i < longer.length && out.length < maxChanges; i += 1) {
      const t = longer[i]!.timeSec
      const n = remaining.get(t) ?? 0
      if (n > 0) {
        remaining.set(t, n - 1)
        continue
      }
      out.push({ voiceId: d.voiceId, change: grew ? 'added' : 'removed', index: i, point: longer[i]!, fields: [] })
    }
  }
  return out
}

/** VNC5.1 (F-0027, владелец 2026-08-20: «В журнале нужно отображать тултип у записи Правка:
 *  название "старое" -> "новое"»): the rename diff for the journal tooltip. A voice-name step
 *  commits in the legacy whole-voice form (GTrackVoiceDelta) — both names already sit in the step,
 *  nothing new is stored (VNC-D7). Pure, like describeStepChanges; the compact point form carries
 *  no voice-level fields and yields nothing. */
export interface GTrackStepVoiceNameChange {
  readonly voiceId: number
  readonly before: string
  readonly after: string
}

export function describeStepVoiceNameChanges(step: GTrackUndoStep): GTrackStepVoiceNameChange[] {
  const out: GTrackStepVoiceNameChange[] = []
  for (const d of step.voices) {
    // NP-D6: only the whole-voice form holds two names to compare (a lifecycle delta holds ONE
    // voice — «было→стало» about a voice that did not exist would be an invention).
    if (!isWholeVoiceDelta(d)) continue
    if (d.before.description !== d.after.description) {
      out.push({ voiceId: d.voiceId, before: d.before.description, after: d.after.description })
    }
  }
  return out
}

/** VNC6.1 (F-0027, владелец req 5 «любая операция … осмысленный тултип»): mono-половина той же
 *  legacy-формы — «Моно: выкл → вкл» для voice-mono и voice-xml. */
export interface GTrackStepVoiceMonoChange {
  readonly voiceId: number
  readonly before: boolean
  readonly after: boolean
}

export function describeStepVoiceMonoChanges(step: GTrackUndoStep): GTrackStepVoiceMonoChange[] {
  const out: GTrackStepVoiceMonoChange[] = []
  for (const d of step.voices) {
    if (!isWholeVoiceDelta(d)) continue // NP-D6: см. describeStepVoiceNameChanges
    if (d.before.mono !== d.after.mono) {
      out.push({ voiceId: d.voiceId, before: d.before.mono, after: d.after.mono })
    }
  }
  return out
}

/** noise-voice NV-D17: the properties of one voice type a step changed — the colour of «Шум» and its neighbours. */
export function describeStepVoiceOwnChanges(step: GTrackUndoStep): VoiceOwnChange[] {
  return step.voices.filter(isWholeVoiceDelta).flatMap((d) => describeVoiceOwnChanges(d.voiceId, d.before, d.after))
}

/** VNC6.1: свойства расписания для тултипов schedule-props и cyclic. Дельта шага несёт ТОЛЬКО
 *  изменённые ключи (JF6.2/JF6.4) — ровно то, что тултип и должен показать; порядок — как в
 *  SCHEDULE_META_FIELDS, чтобы две строки журнала читались одинаково. */
export interface GTrackStepScheduleFieldChange {
  readonly field: keyof GTrackScheduleMeta
  readonly before: string | number | boolean | null
  readonly after: string | number | boolean | null
}

export function describeStepScheduleChanges(step: GTrackUndoStep): GTrackStepScheduleFieldChange[] {
  const delta = step.schedule
  if (delta === undefined) return []
  const out: GTrackStepScheduleFieldChange[] = []
  for (const field of SCHEDULE_META_FIELDS) {
    if (!(field in delta.before) && !(field in delta.after)) continue
    out.push({ field, before: delta.before[field] ?? null, after: delta.after[field] ?? null })
  }
  return out
}

/** new-project NP-D6: жизненный цикл голоса для тултипа журнала — «Голос «имя» добавлен, N точек».
 *  Живёт ЗДЕСЬ, а не в панели, по той же причине, что и остальные describe*-хелперы: панель в bun
 *  не монтируется (Quasar нет в devDeps GnauralCore), а замок T-56 обязан гонять настоящий код.
 *  Чистая структура без слов: модуль не знает ни языка, ни vue-i18n — строку собирает панель. */
export interface GTrackStepVoiceLifecycleChange {
  readonly voiceId: number
  readonly op: 'add' | 'remove'
  /** Имя голоса на момент шага; пустое — панель покажет `#id`, как и в ярлыке шага. */
  readonly description: string
  /** Сколько точек было в голосе — то, что теряется/возвращается вместе с ним. */
  readonly points: number
  /** Позиция в списке голосов, куда голос встал (или откуда ушёл). */
  readonly index: number
  /** Сколько дорожек показывали голос (членство едет в дельте, применяет его NP1.4). */
  readonly lanes: number
}

export function describeStepVoiceLifecycle(step: GTrackUndoStep): GTrackStepVoiceLifecycleChange[] {
  const out: GTrackStepVoiceLifecycleChange[] = []
  for (const d of step.voices) {
    if (!isLifecycleDelta(d)) continue
    out.push({
      voiceId: d.voiceId,
      op: d.op,
      description: d.voice.description,
      points: d.voice.points.length,
      index: d.index,
      lanes: d.lanes.length,
    })
  }
  return out
}

/** VNC7.1 (владелец req 5): объясняет ли шаг себя СВОИМИ данными — те же четыре источника, которые
 *  панель складывает в строку журнала (`rowHasTip` в UndoJournalPanel.vue). Замок T-56 проверяет им,
 *  что вид, помеченный в KIND_TIP_SOURCE как 'delta', и правда несёт дельту, а не обещает её. */
export function stepHasDeltaTip(step: GTrackUndoStep): boolean {
  return describeStepChanges(step, 1).length > 0
    || describeStepVoiceNameChanges(step).length > 0
    || describeStepVoiceMonoChanges(step).length > 0
    || describeStepVoiceOwnChanges(step).length > 0
    || describeStepScheduleChanges(step).length > 0
    // NP-D6: пятый источник — появление/исчезновение голоса. Без него шаги voice-add/voice-remove
    // были бы видами, помеченными 'delta' и не несущими ни одной, — ровно то, что ловит T-56.
    || describeStepVoiceLifecycle(step).length > 0
}

/** MSR-D7 (owner 2026-07-24, req 4): the TOTAL number of points a step changed/added/removed, using
 *  the exact same counting rules as describeStepChanges but WITHOUT allocating the per-point objects
 *  or applying its display cap — so the journal can label a multi-point step "N points" instead of
 *  listing (and truncating) them. */
export function describeStepChangeCount(step: GTrackUndoStep): number {
  const allFields = pointFields()
  let n = 0
  for (const d of step.voices) {
    if (isLifecycleDelta(d)) continue // NP-D6: не правка точек — см. describeStepChanges
    if (isPointsDelta(d)) {
      for (const pd of d.points) {
        if (pd.before !== null && pd.after !== null) {
          if (allFields.some((f) => pd.before![f] !== pd.after![f])) n += 1
        } else if (pd.after !== null || pd.before !== null) {
          n += 1
        }
      }
      continue
    }
    const b = d.before.points
    const a = d.after.points
    if (b.length === a.length) {
      for (let i = 0; i < a.length; i += 1) {
        if (allFields.some((f) => b[i]![f] !== a[i]![f])) n += 1
      }
      continue
    }
    n += Math.abs(a.length - b.length)
  }
  return n
}

/** PGS-D10 (point-inspector-group-step, owner 2026-07-24, problem 3): fields a step set to the SAME
 *  value across every point that changed them — i.e. a uniform group SET. For each such field: `after`
 *  is the common new value; `before` is the common previous value, or null when the previous values
 *  differed (so the journal can still show «Было→Стало» when there is a single Было, or «— → Стало»
 *  otherwise). A step whose points changed a field to DIFFERENT values (group drag, relative step) yields
 *  no entry for that field. Pure — same iteration/pairing as describeStepChanges. */
export interface GTrackStepUniformFieldChange {
  readonly field: GTrackPointField
  readonly before: number | null
  /** SAM-D15: null — the step took the field away from every point it touched. */
  readonly after: number | null
}

export function describeUniformFieldChanges(step: GTrackUndoStep): GTrackStepUniformFieldChange[] {
  const agg = new Map<GTrackPointField, { before: number | null; after: number | null; beforeUniform: boolean; afterUniform: boolean }>()
  const note = (field: GTrackPointField, aBefore: number | undefined, aAfter: number | undefined): void => {
    const before = aBefore ?? null
    const after = aAfter ?? null
    const cur = agg.get(field)
    if (cur === undefined) {
      agg.set(field, { before, after, beforeUniform: true, afterUniform: true })
      return
    }
    if (cur.before !== before) cur.beforeUniform = false
    if (cur.after !== after) cur.afterUniform = false
  }
  const allFields = pointFields()
  for (const d of step.voices) {
    if (isLifecycleDelta(d)) continue // NP-D6: не правка точек — см. describeStepChanges
    if (isPointsDelta(d)) {
      for (const pd of d.points) {
        if (pd.before === null || pd.after === null) continue
        for (const f of allFields) {
          if (pd.before[f] !== pd.after[f]) note(f, pd.before[f], pd.after[f])
        }
      }
      continue
    }
    const b = d.before.points
    const a = d.after.points
    if (b.length !== a.length) continue // add/remove: no field-level SET to report
    for (let i = 0; i < a.length; i += 1) {
      for (const f of allFields) {
        if (b[i]![f] !== a[i]![f]) note(f, b[i]![f], a[i]![f])
      }
    }
  }
  const out: GTrackStepUniformFieldChange[] = []
  for (const [field, v] of agg) {
    if (v.afterUniform) out.push({ field, before: v.beforeUniform ? v.before : null, after: v.after })
  }
  return out
}

/** UG4.1 (req 5): bound a journal by age and byte size by dropping the OLDEST steps (steps are
 *  chronological, so trimming from the front keeps the chain contiguous). cursor/baseCursor shift
 *  accordingly; the base marker is dropped once its position leaves the window. Pure — `nowMs`
 *  comes from the caller. */
export function trimUndoJournal(
  journal: GTrackUndoJournal,
  opts: { readonly maxAgeMs?: number; readonly maxBytes?: number; readonly nowMs: number },
): GTrackUndoJournal {
  let drop = 0
  const steps = journal.steps
  if (opts.maxAgeMs !== undefined && opts.maxAgeMs > 0) {
    const cutoff = opts.nowMs - opts.maxAgeMs
    while (drop < steps.length && steps[drop]!.atMs < cutoff) drop += 1
  }
  const build = (k: number): GTrackUndoJournal => {
    const baseCursor = journal.baseCursor !== undefined ? journal.baseCursor - k : undefined
    const baseKept = baseCursor !== undefined && baseCursor >= 0 && journal.baseSig !== undefined
    return {
      version: 3,
      currentSig: journal.currentSig,
      ...(baseKept ? { baseSig: journal.baseSig, baseCursor } : {}),
      cursor: Math.max(0, journal.cursor - k),
      steps: steps.slice(k),
    }
  }
  let out = drop > 0 ? build(drop) : journal
  if (opts.maxBytes !== undefined && opts.maxBytes > 0) {
    while (out.steps.length > 0 && JSON.stringify(out).length > opts.maxBytes) {
      drop += 1
      out = build(drop)
    }
  }
  return out
}

/** BM-D4 (compat): steps arriving from old log payloads carry id-less points — assign fresh ids
 *  so the in-memory invariant «every point has an id» holds. Ids differ per step (the same
 *  conceptual point gets a new id in each old step), which is exactly the legacy situation the
 *  merge treats voice-level (BM-D5); undo/redo swap whole voices and are unaffected. */
function ensureVoicePointIds(voice: GTrackVoice): GTrackVoice {
  if (voice.points.every((p) => typeof p.id === 'string' && p.id !== '')) return voice
  return {
    ...voice,
    points: voice.points.map((p) => (typeof p.id === 'string' && p.id !== '' ? p : { ...p, id: newPointId() })),
  }
}

function normalizeStepPointIds(step: GTrackUndoStep): GTrackUndoStep {
  // NP-D6: the lifecycle form carries a whole voice too, so its points obey the same invariant —
  // an id-less payload there would be spliced into the live schedule as points without identity.
  const hasIds = (v: GTrackVoice): boolean => v.points.every((p) => typeof p.id === 'string' && p.id !== '')
  const clean = step.voices.every((d) => isPointsDelta(d)
    || (isLifecycleDelta(d) ? hasIds(d.voice) : hasIds(d.before) && hasIds(d.after)))
  if (clean) return step
  return {
    ...step,
    voices: step.voices.map((d) => {
      if (isPointsDelta(d)) return d
      if (isLifecycleDelta(d)) return { ...d, voice: ensureVoicePointIds(d.voice) }
      return {
        voiceId: d.voiceId,
        before: ensureVoicePointIds(d.before),
        after: ensureVoicePointIds(d.after),
      }
    }),
  }
}

export function isGTrackUndoJournal(value: unknown): value is GTrackUndoJournal {
  if (value === null || typeof value !== 'object') return false
  const c = value as { version?: unknown; currentSig?: unknown; baseSig?: unknown; baseCursor?: unknown; cursor?: unknown; steps?: unknown }
  if (c.version !== 3 || typeof c.currentSig !== 'string' || typeof c.cursor !== 'number') return false
  if (c.baseSig !== undefined && typeof c.baseSig !== 'string') return false
  if (c.baseCursor !== undefined && typeof c.baseCursor !== 'number') return false
  const isVoiceLike = (v: unknown): boolean =>
    v !== null && typeof v === 'object' && typeof (v as GTrackVoice).id === 'number' && Array.isArray((v as GTrackVoice).points)
  return Array.isArray(c.steps) && c.steps.every((s) =>
    s !== null && typeof s === 'object'
    && typeof (s as GTrackUndoStep).id === 'string'
    && typeof (s as GTrackUndoStep).kind === 'string'
    && typeof (s as GTrackUndoStep).label === 'string'
    && typeof (s as GTrackUndoStep).atMs === 'number'
    && Array.isArray((s as GTrackUndoStep).voices)
    && (s as GTrackUndoStep).voices.every((d) => {
      if (d === null || typeof d !== 'object' || typeof (d as GTrackVoiceDelta).voiceId !== 'number') return false
      // NP-D6: the lifecycle form is journal-legal too — and it is checked FIRST, because a journal
      // carrying a `voice-add` step must be adoptable at all (a validator that refuses it would
      // throw away the whole log the moment a voice was added). `lanes` is REQUIRED: the form was
      // born with it, every writer of it is ours, and a payload without it would reach NP1.4's lane
      // restore as `undefined` — a shape the type says cannot happen.
      if ('op' in d) {
        const ld = d as GTrackVoiceLifecycleDelta
        return (ld.op === 'add' || ld.op === 'remove') && typeof ld.index === 'number'
          && isVoiceLike(ld.voice) && Array.isArray(ld.lanes)
          && ld.lanes.every((l) => l !== null && typeof l === 'object'
            && typeof l.laneId === 'number' && typeof l.position === 'number'
            // NP1.4: the lane SNAPSHOT is optional and must stay so — every step written before it
            // exists has to keep reading (BM-D4), and a ref only carries one where the lane has to
            // be rebuilt. Present, it is checked for the two fields this model vouches for.
            && (l.lane === undefined || (l.lane !== null && typeof l.lane === 'object'
              && typeof l.lane.id === 'number' && typeof l.lane.laneIndex === 'number')))
          // VBR-D2: the kept file block is optional for the same reason the lane snapshot is (every older
          // step lacks it) and, present, must be text — anything else would reach the writer as a block.
          && (ld.fileBlock === undefined || typeof ld.fileBlock === 'string')
      }
      // BM-D4: the compact point form is journal-legal alongside the legacy whole-voice form.
      if ('points' in d) {
        const pd = d as GTrackVoicePointsDelta
        return typeof pd.description === 'string' && Array.isArray(pd.points) && pd.points.every((p) =>
          p !== null && typeof p === 'object' && typeof p.id === 'string'
          && (p.before === null || (typeof p.before === 'object' && p.before !== null))
          && (p.after === null || (typeof p.after === 'object' && p.after !== null)))
      }
      return isVoiceLike((d as GTrackVoiceDelta).before) && isVoiceLike((d as GTrackVoiceDelta).after)
    }))
}

/** SRW-D2/SRW-D3 (F-0031): the measured account of a point-id rebase. It exists because the boolean
 *  alone hid a whole class of failure: «the signatures matched» was reported as success while every
 *  voice was thrown out and not one id moved. The numbers are what the trail needs to say
 *  «пересажено X из N» instead of nothing at all. */
export interface GTrackRebaseReport {
  /** The reference describes this exact content — the gate every other number lives behind. */
  readonly signatureMatched: boolean
  /** Voices in the model. */
  readonly voices: number
  /** Voices whose id lattice fit and was applied (ids may already have been equal). */
  readonly alignedVoices: number
  /** Voices refused by the lattice guard — after the signature gate, only a writer/reader LAYOUT
   *  disagreement can produce this, i.e. the F-0031 shape. Any of these makes the rebase false. */
  readonly skippedVoices: number
  /** Voices whose reference entries carry no ids at all (a legacy pre-BM payload). */
  readonly idlessVoices: number
  /** Points that actually took an id from the reference. */
  readonly rebasedPoints: number
  /** Points in the model. */
  readonly totalPoints: number
}

const EMPTY_REBASE_REPORT: GTrackRebaseReport = {
  signatureMatched: false, voices: 0, alignedVoices: 0, skippedVoices: 0, idlessVoices: 0,
  rebasedPoints: 0, totalPoints: 0,
}

export class GTrackModel {
  private current: GTrackSchedule
  // UC-D1: the undo history is a linear action log + a cursor (not two snapshot stacks). steps[0..cursor)
  // are undoable, steps[cursor..] redoable; a new commit truncates the redo tail and appends.
  // UG2.1 (UG-D1): the log lives in an EXTERNAL container owned by the caller — passing the same
  // container into a rebuilt model carries the history across the rebuild.
  private readonly history: GTrackHistory
  private savedSig: string
  // UG3.2c: the history position whose state equals the saved baseline (-1 = that state is no
  // longer in the log, e.g. an edit truncated it away). Exported as baseCursor for restart adoption.
  private savedCursor = 0
  private dirtyFlag = false
  // Open-transaction state: the snapshot taken at beginEdit, restored on cancel / pushed on commit.
  private txnBefore: GTrackSchedule | null = null
  // UG2.2 (UG-D2): the operation kind declared at beginEdit, recorded on the committed step.
  private txnKind = 'edit'
  // PS7.2: активная точка, снятая В НАЧАЛЕ транзакции (см. selectionProbe). Именно в начале, а не
  // при коммите: операции, которые сами двигают выделение, успевают его переставить внутри жеста
  // (правка частоты с пересортировкой переставляет индекс прямо в мутаторе), и при коммите вопрос
  // «что было активно, когда пользователь начал» уже не имеет ответа. undefined = спросить некого.
  private txnSelection: GTrackStepSelection | null | undefined = undefined
  // NP-D6: lane membership handed to addVoice/removeVoice inside the OPEN transaction, keyed by
  // voice id. The model has no idea what a lane is; it only carries the caller's record from the
  // mutator to the lifecycle delta commitEdit builds. Cleared with the transaction, like txnSelection.
  private txnLanes = new Map<number, readonly GTrackVoiceLaneRef[]>()
  // NP5.5: то же и про записи секций проекта (`voiceState`, с NP7.6 и `mixExcluded`) — их кладёт
  // addVoice (новый голос ничего не наследует: `null` и `false`) и вызывающий removeVoice (что было у
  // уходящего голоса). Несказанное поле означает «шаг об этом не говорит»: дельта его не получит.
  private txnProjectRecords = new Map<number, GTrackVoiceProjectRecord>()
  // pcm-viz PCV-D18: the key of the FIELD whose typing holds the open transaction (see liveEdit);
  // null — the open transaction, if any, is an ordinary gesture's (a drag, edit()).
  private liveKey: string | null = null

  /** PS7.2: кто расскажет модели про активную точку в момент жеста. Ставит слой дорожек; у моделей
   *  реплея и усыновления его нет — их шаги пометки не получают, и это честно: восстановленный
   *  чужой жест ничего не знает про выделение. */
  public selectionProbe: (() => GTrackStepSelection | null) | null = null

  /** editor-tabs ET2.2: кому сказать об отказе дельты (F-0003, JPI2.1) — слою дорожек СВОЕЙ вкладки.
   *  Ставит слой дорожек; без него отвечает тот, что установлен на время прогона (`withDeltaIdMismatchReporter`). */
  public deltaIdMismatchReporter: DeltaIdMismatchReporter | null = null

  // point-serial PS-D1/PS-D2: per-voice monotonic serial counters — on the MODEL, not the voice
  // (a voice-level field would enter content signatures through the voice spread). Seeded at
  // construction from the snapshot's nextPointSerial and the max existing serial; only ever raised,
  // so a deleted point's serial is not reused within a session — and across restarts through the
  // shadow, which persists the counter.
  private serialCounters = new Map<number, number>()

  public constructor(data: GnauralScheduleData, preparseVoiceIds?: Iterable<number>, history?: GTrackHistory) {
    this.current = scheduleToEditable(data, new Set(preparseVoiceIds ?? []))
    // PS-D2: the snapshot's stored counters first (no-reuse floor), then normalize — adopt carried
    // serials, mint 1..N positionally for a plain id-less parse, raise counters to max+1.
    for (const v of data.voices) {
      if (typeof v.nextPointSerial === 'number' && Number.isInteger(v.nextPointSerial) && v.nextPointSerial >= 1) {
        this.serialCounters.set(v.id, v.nextPointSerial)
      }
    }
    this.normalizeVoiceSerials()
    this.savedSig = signature(this.current, 'ctor')
    this.history = history ?? createGTrackHistory()
    // A carried-over container is trusted (same file, same session); only the cursor is clamped.
    this.history.cursor = Math.max(0, Math.min(this.history.cursor, this.history.steps.length))
    // The build data IS the saved baseline, and the (possibly carried) cursor points at it.
    this.savedCursor = this.history.cursor
  }

  /** PS-D2: the serial invariant enforcer — keeps carried serials (first claim wins in array
   *  order), mints for missing/duplicate ones, raises the voice counter to max+1. Idempotent;
   *  cheap (one pass per voice); called at the model's point-set boundaries. */
  private normalizeVoiceSerials(): void {
    let changed = false
    const voices = this.current.voices.map((v) => {
      let next = this.serialCounters.get(v.id) ?? 1
      for (const p of v.points) {
        const s = p.serial
        if (s !== undefined && Number.isInteger(s) && s >= next) next = s + 1
      }
      const claimed = new Set<number>()
      let voiceChanged = false
      const points = v.points.map((p) => {
        const s = p.serial
        if (s !== undefined && Number.isInteger(s) && s >= 1 && !claimed.has(s)) {
          claimed.add(s)
          return p
        }
        const minted = next
        next += 1
        claimed.add(minted)
        voiceChanged = true
        return { ...p, serial: minted }
      })
      this.serialCounters.set(v.id, next)
      if (!voiceChanged) return v
      changed = true
      return { ...v, points }
    })
    if (changed) this.current = { ...this.current, voices }
  }

  /** PS-D2: hand a fresh serial out of the voice's counter (raising it past any live serial). */
  private mintSerial(voiceId: number): number {
    let next = this.serialCounters.get(voiceId) ?? 1
    for (const p of this.findVoice(voiceId).points) {
      const s = p.serial
      if (s !== undefined && Number.isInteger(s) && s >= next) next = s + 1
    }
    this.serialCounters.set(voiceId, next + 1)
    return next
  }

  /** PS-D2: the counters, for carrying across a model rebuild (see adoptPointIdsFrom). */
  public serialCountersSnapshot(): ReadonlyMap<number, number> {
    return new Map(this.serialCounters)
  }

  /** The current schedule. A fresh top-level reference is produced on every change. */
  public get schedule(): GTrackSchedule {
    return this.current
  }

  public get isDirty(): boolean {
    return this.dirtyFlag
  }

  public get canUndo(): boolean {
    return this.history.cursor > 0
  }

  public get canRedo(): boolean {
    return this.history.cursor < this.history.steps.length
  }

  /** UG3.1: the full in-memory action log + cursor, read-only — the operations panel renders it. */
  public get historySteps(): readonly GTrackUndoStep[] {
    return this.history.steps
  }

  public get historyCursor(): number {
    return this.history.cursor
  }

  /** UG2.1: signature of the saved baseline this model was built from (or last markSaved). Used by
   *  the lanes content guard to recognize a re-emit of the unchanged file. */
  public get savedSignature(): string {
    return this.savedSig
  }

  /** UG2.1: signature of the current (possibly edited) state. */
  public get currentSignature(): string {
    return signature(this.current, 'currentSignature')
  }

  public get inTransaction(): boolean {
    return this.txnBefore !== null
  }

  /** PCV-D18: the field whose live edit holds the open transaction, or null. */
  public get liveEditKey(): string | null {
    return this.liveKey
  }

  private recomputeDirty(): void {
    // VCH-D2: «differs from the file» is about content — a colour adopted from the dump is not an edit.
    this.dirtyFlag = !sameScheduleContent(signature(this.current, 'recomputeDirty'), this.savedSig)
  }

  /**
   * voice-color-history VCH-D2 (F-0146): take the voices' colours from a dump of THIS document — no
   * step, no rebuild, dirty untouched. The colour is the project section's (the server mixes it into
   * every dump), so the model only mirrors it; until now the one road a new colour had to the screen
   * was the FULL REBUILD, which dropped the history with it.
   *
   * An open transaction gets the same colours on its «before» side: otherwise its commit would see
   * the colour moved and record it as a whole-voice step (nonPointChange), and a live field edit
   * would roll back to the old colour on its next keystroke. A voice reference shared by both sides
   * stays shared, so the commit's structural-sharing test still skips an untouched voice.
   * Returns the number of voices recoloured in the current state.
   */
  public adoptVoiceColors(data: GnauralScheduleData): number {
    const colors = new Map(data.voices.map((v) => [v.id, v.color ?? null]))
    const recolored = new Map<GTrackVoice, GTrackVoice>()
    let count = 0
    const recolor = (s: GTrackSchedule, countIt: boolean): GTrackSchedule => {
      let voices: GTrackVoice[] | null = null
      s.voices.forEach((v, i) => {
        if (!colors.has(v.id)) return // a voice the dump does not know — the content gates decide about it
        const color = colors.get(v.id)!
        if (v.color === color) return
        let next = recolored.get(v)
        if (next === undefined) {
          next = { ...v, color }
          recolored.set(v, next)
        }
        voices ??= [...s.voices]
        voices[i] = next
        if (countIt) count += 1
      })
      return voices === null ? s : { ...s, voices }
    }
    this.current = recolor(this.current, true)
    if (this.txnBefore !== null) this.txnBefore = recolor(this.txnBefore, false)
    return count
  }

  /** NP-D25 (владелец 2026-09-16): длительность расписания ПРОИЗВОДНА от точек (JF7.6 — её
   *  пересчитывает и дамп Gnaural: GnauralSchedule.pas:795 берёт максимум по голосам), а signature()
   *  её включает. Значит, КАЖДЫЙ путь, меняющий состав точек, обязан её подтянуть, иначе состояние
   *  расходится со своими же точками и подпись врёт. Одна реализация на оба таких пути (commitEdit и
   *  applyDelta) — именно разошедшиеся копии этого правила и были дефектом: коммит считал, отмена
   *  нет. SCHEDULE_META_FIELDS при этом остаётся без totalTimeSec: её никто не вводит руками. */
  private syncDerivedDuration(): void {
    const duration = scheduleDuration(this.current.voices)
    if (duration !== this.current.totalTimeSec) this.current = { ...this.current, totalTimeSec: duration }
  }

  private findVoice(voiceId: number): GTrackVoice {
    const voice = this.current.voices.find((v) => v.id === voiceId)
    if (voice === undefined) throw new Error(`gtrack: unknown voice id ${voiceId}`)
    return voice
  }

  /** True when a voice's points may be edited directly (regular, or a fixed former-preparse voice). */
  public isVoiceEditable(voiceId: number): boolean {
    return !this.findVoice(voiceId).preparse
  }

  private assertEditable(voiceId: number): void {
    if (this.findVoice(voiceId).preparse) {
      throw new Error(`gtrack: voice ${voiceId} is preparse-locked; fix it first`)
    }
  }

  // --- Transactions ---------------------------------------------------------
  // A transaction groups a run of edits into a single undo unit. Drag interactions open a
  // transaction on pointerdown, mutate on each move, and commit on pointerup.

  public beginEdit(kind = 'edit'): void {
    // PCV-D18: a field being typed into never blocks another gesture — its edit is finished first.
    this.settleLiveEdit()
    if (this.txnBefore !== null) throw new Error('gtrack: a transaction is already open')
    // Mutations replace objects immutably (never mutate in place), so the current reference is a
    // safe snapshot — no deep clone required.
    this.txnBefore = this.current
    this.txnKind = kind
    this.txnSelection = this.selectionProbe === null ? undefined : this.selectionProbe()
    this.txnLanes.clear() // NP-D6: чужой транзакции её записи не достаются
    this.txnProjectRecords.clear() // NP5.5: и записи про секции проекта тоже
  }

  /** Commit the open transaction. If nothing actually changed, it is dropped (no undo entry). The step
   *  records only the voices whose reference changed (structural sharing -> exactly the edited voices,
   *  usually one), each as before/after. UG2.2 (UG-D2): the step is stamped as a commit — stable id,
   *  the kind declared at beginEdit, a label from the changed voices' names, and a timestamp. */
  public commitEdit(): void {
    if (this.txnBefore === null) throw new Error('gtrack: no open transaction')
    this.liveKey = null // PCV-D18: whoever closes the transaction closes the field's live edit with it
    const perfStart = perfNow()
    const before = this.txnBefore
    this.txnBefore = null
    // PS7.2: пометка принадлежит ЭТОЙ транзакции и не должна пережить её ни на один выход — ни
    // через сброшенный no-op, ни через следующий жест, у которого своего зонда не окажется.
    const txnSelection = this.txnSelection
    this.txnSelection = undefined
    // NP-D6: то же правило для членства в дорожках — снимаем сейчас, чтобы ни один выход из
    // commitEdit (в том числе сброшенный no-op) не оставил записи следующему жесту.
    const txnLanes = this.txnLanes
    this.txnLanes = new Map()
    const txnProjectRecords = this.txnProjectRecords // NP5.5: по тому же правилу, что и txnLanes
    this.txnProjectRecords = new Map()
    // JF1.1: normalize the mutated voices to the file's precision BEFORE the no-op check, so a
    // sub-quantum tweak (e.g. a 1e-4 drag) is dropped instead of committing a step the file cannot
    // express. Only voices whose reference changed are touched — structural sharing stays intact.
    {
      const beforeById = new Map(before.voices.map((v) => [v.id, v]))
      // JF6.2: turning the wrap back ON re-imposes the mirror on EVERY voice, not just the edited
      // ones — the flag is a document-level change, and the values it overwrites must land in the
      // same step, so one undo brings back both the flag and the tail it replaced.
      const cyclicFlipped = before.cyclic !== this.current.cyclic
      let voices: GTrackVoice[] | null = null
      for (let i = 0; i < this.current.voices.length; i += 1) {
        const v = this.current.voices[i]!
        if (!cyclicFlipped && beforeById.get(v.id) === v) continue
        // JF7.6: the same normalization the FILE would impose — quantize to the pipeline's precision
        // and mirror the cyclic tail — so the save round-trip is exact and the reload is a cheap
        // markSaved instead of a full rebuild.
        // JF-D16: the tail mirror is exactly what the WRAP does. With the wrap off the last point is
        // literal and stored in its own terminal entry, so mirroring it would destroy the very edit
        // the flag exists to make possible.
        // SAM-D8: the fields of the voice type are settled first — the mirror below copies the first point's into the last.
        const quantized = quantizeVoiceForFile(settleVoicePoints(settleVoiceOwnValues(v)))
        const q = this.current.cyclic ? mirrorCyclicTail(quantized) : quantized
        if (q !== v) {
          if (voices === null) voices = [...this.current.voices]
          voices[i] = q
        }
      }
      if (voices !== null) this.current = { ...this.current, voices }
      // JF7.6: duration follows the points (the dump recomputes it), so keep it derived.
      this.syncDerivedDuration()
    }
    if (signature(before, 'commitEdit:before') === signature(this.current, 'commitEdit:after')) {
      perfLogVerbose(`commitEdit[${this.txnKind}] (no-op)`, perfStart, scheduleSize(this.current))
      return
    }
    const afterById = new Map(this.current.voices.map((v) => [v.id, v]))
    const beforeIds = new Set(before.voices.map((v) => v.id))
    const deltas: GTrackStepVoiceDelta[] = []
    for (const bv of before.voices) {
      const av = afterById.get(bv.id)
      // NP-D6: a voice with NO after-twin was REMOVED. Until now this `continue` swallowed it — the
      // transaction changed the schedule, the signature moved, and the step described none of it, so
      // the removal could not be undone. Its index is the position it held in the BEFORE array,
      // which is where undo must splice it back.
      if (av === undefined) {
        deltas.push({
          voiceId: bv.id,
          op: 'remove',
          index: before.voices.indexOf(bv),
          voice: bv,
          lanes: txnLanes.get(bv.id) ?? [],
          // NP5.5: поле появляется ТОЛЬКО когда вызывающий вправду что-то сказал. Подставить здесь
          // `null` за молчащего значило бы велеть отмене ВЫЧИСТИТЬ запись, которой она не касалась.
          // NP7.6: то же про исключение из микса — одной записью, одним разворотом.
          ...spokenProjectRecord(txnProjectRecords.get(bv.id)),
        })
        continue
      }
      if (av === bv) continue
      // BM-D4: point-only changes commit as compact point deltas; a non-point change (the
      // fix-preparse flag — the one voice-level mutation) keeps the legacy whole-voice form.
      const nonPointChange =
        bv.preparse !== av.preparse || bv.description !== av.description || bv.mono !== av.mono ||
        bv.color !== av.color || bv.audioFilePath !== av.audioFilePath || !sameVoiceOwnValues(bv, av)
      // JPI2.2 (JPI-D7, owner 2026-08-05): a change whose two sides share NO point identity is not a
      // diff — it is a wholesale replacement of the voice, and recording it point-by-point produces
      // the «remove all N, insert all M» step that concatenates when replayed anywhere else
      // (F-0003). The whole-voice form carries both states outright and needs no identity at all, so
      // it is the honest and the safe shape for exactly this case. Reached by a checkout installing
      // a reconstructed state, and by an external XML edit — the two places a fresh id generation is
      // born, and the two kinds that actually did the damage in the owner's journal.
      if (nonPointChange || !sharesPointIdentity(bv.points, av.points)) {
        deltas.push({ voiceId: bv.id, before: bv, after: av })
      } else {
        const points = diffVoicePoints(bv.points, av.points)
        if (points.length > 0) deltas.push({ voiceId: bv.id, description: av.description, points })
      }
    }
    // NP-D6: the other half of the same blind spot — a voice present only AFTER was ADDED. Walked
    // over the CURRENT array so `index` is the position the voice actually occupies, which is where
    // redo splices it back (and what tells undo which voice to pull out).
    this.current.voices.forEach((av, index) => {
      if (beforeIds.has(av.id)) return
      deltas.push({
        voiceId: av.id,
        op: 'add',
        index,
        voice: av,
        lanes: txnLanes.get(av.id) ?? [],
        ...spokenProjectRecord(txnProjectRecords.get(av.id)),
      })
    })
    // JF6.2/JF6.4 (JF-D16): the document-level part of the transaction — the reason a step may
    // legitimately carry no voice delta at all. Only the keys that actually moved are recorded.
    const metaBefore: Partial<GTrackScheduleMeta> = {}
    const metaAfter: Partial<GTrackScheduleMeta> = {}
    let metaChanged = false
    for (const key of SCHEDULE_META_FIELDS) {
      if (before[key] === this.current[key]) continue
      metaChanged = true
      ;(metaBefore as Record<string, unknown>)[key] = before[key]
      ;(metaAfter as Record<string, unknown>)[key] = this.current[key]
    }
    const scheduleDelta: GTrackScheduleDelta | undefined = metaChanged
      ? { before: metaBefore, after: metaAfter }
      : undefined
    if (deltas.length === 0 && scheduleDelta === undefined) {
      perfLogVerbose(`commitEdit[${this.txnKind}] (metadata-only, no delta)`, perfStart, scheduleSize(this.current))
      return // signatures differed only in schedule metadata? nothing per-voice
    }
    const atMs = Date.now()
    // VBR-D4: a voice this step adds or removes has moved on — whatever block an earlier undo owed the file
    // for it is void: removed again, the block leaves the file (and THIS step keeps the current one); added,
    // the id belongs to a NEW voice, which has no old block (VBR-D5).
    for (const d of deltas) if (isLifecycleDelta(d)) this.restoredBlocks().delete(d.voiceId)
    this.history.steps.length = this.history.cursor // drop the redo tail
    // UG3.2c: if the saved state's position was inside the dropped tail, it left the log.
    if (this.savedCursor > this.history.cursor) this.savedCursor = -1
    this.history.steps.push({
      id: `${atMs.toString(36)}-${(stepSeq++).toString(36)}`,
      kind: this.txnKind,
      label: deltas
        .map((d) => {
          // NP-D6: у lifecycle-дельты сторона одна — имя берём у самого голоса.
          const name = isPointsDelta(d) ? d.description : isLifecycleDelta(d) ? d.voice.description : d.after.description
          return name.trim() !== '' ? name : `#${d.voiceId}`
        })
        .join(', '),
      atMs,
      voices: deltas,
      ...(scheduleDelta === undefined ? {} : { schedule: scheduleDelta }),
      ...(txnSelection === undefined ? {} : { selection: txnSelection }),
    })
    this.history.cursor = this.history.steps.length
    this.recomputeDirty()
    perfLogVerbose(`commitEdit[${this.txnKind}]`, perfStart, { ...scheduleSize(this.current), deltaVoices: deltas.length })
  }

  /** Abort the open transaction, restoring the pre-transaction state. */
  public cancelEdit(): void {
    if (this.txnBefore === null) throw new Error('gtrack: no open transaction')
    this.liveKey = null
    this.current = this.txnBefore
    this.txnBefore = null
    this.txnSelection = undefined // PS7.2: отменённый жест не оставляет пометки следующему
    this.txnLanes.clear() // NP-D6: и записи про дорожки тоже
    this.txnProjectRecords.clear() // NP5.5: и про секции проекта
  }

  /** Convenience: run a single atomic edit (begin -> mutate -> commit). */
  public edit(mutator: () => void, kind = 'edit'): void {
    this.beginEdit(kind)
    try {
      mutator()
    } catch (error) {
      this.cancelEdit()
      throw error
    }
    this.commitEdit()
  }

  /**
   * pcm-viz PCV-D18 (владелец п. 15: «клип на графике должен сразу изменять свою позицию, а не
   * дожидаться, когда фокус покинет редактор времени»): правка ПОЛЯ, видная на каждом изменении.
   *
   * Тот же приём, что у перетаскивания вершины: одна транзакция на весь жест и один шаг журнала в
   * конце. Отличие одно, и ради него метод отдельный: каждое новое значение поля применяется к
   * состоянию ДО правки, а не поверх прошлого значения. Тяга мыши непрерывна, а набор — нет: «12»
   * проходит через «1», и «1» с перескоком соседей переставило бы точки. От состояния до правки
   * итог зависит только от последнего значения — как если бы его ввели сразу.
   *
   * Первый вызов с ключом открывает транзакцию (`beginEdit` — он же закроет чужую живую правку);
   * следующие с тем же ключом откатывают к её началу и применяют заново. Закрывает
   * `settleLiveEdit` (уход фокуса, Enter) — либо любой другой жест: `beginEdit`, `undo`, `redo`.
   * Открытую транзакцию обычного жеста (тяги) эта правка не трогает — `beginEdit` бросит.
   */
  public liveEdit(key: string, kind: string, mutator: () => void): void {
    if (this.liveKey !== null && this.liveKey !== key) this.settleLiveEdit()
    if (this.liveKey === key) {
      this.current = this.txnBefore!
      this.txnLanes.clear()
      this.txnProjectRecords.clear()
    } else {
      this.beginEdit(kind)
      this.liveKey = key
    }
    try {
      mutator()
    } catch (error) {
      this.cancelEdit()
      throw error
    }
  }

  /** PCV-D18: закрыть живую правку поля одним шагом журнала (возврат к прежнему — шага нет). */
  public settleLiveEdit(): boolean {
    if (this.liveKey === null) return false
    this.commitEdit()
    return true
  }

  // --- Mutations ------------------------------------------------------------
  // Each mutation replaces the affected voice + point with new objects (structural sharing for the
  // rest), so `schedule` yields a new reference the Vue layer can track. Must be called inside a
  // transaction (beginEdit/commitEdit) or via edit().

  private ensureOpen(): void {
    if (this.txnBefore === null) throw new Error('gtrack: mutation outside a transaction; use edit() or beginEdit()')
  }

  private replaceVoice(voiceId: number, updater: (voice: GTrackVoice) => GTrackVoice): void {
    this.current = {
      ...this.current,
      voices: this.current.voices.map((v) => (v.id === voiceId ? updater(v) : v)),
    }
  }

  private replacePoint(voiceId: number, index: number, updater: (point: GTrackPoint) => GTrackPoint): void {
    this.replaceVoice(voiceId, (voice) => {
      if (index < 0 || index >= voice.points.length) {
        throw new Error(`gtrack: point index ${index} out of range for voice ${voiceId}`)
      }
      const points = voice.points.slice()
      points[index] = updater(points[index]!)
      return { ...voice, points }
    })
  }

  /** VL5.1 (undo-versioned-log): swap a voice's whole point set — the checkout primitive. The
   *  panel reconstructs a historical state from a log snapshot + deltas and applies it through a
   *  normal transaction (kind 'checkout'), so the rollback itself is one undoable step.
   *
   *  new-project NP-D7 (owner п. 7): ANY length is accepted — 0, 1 or N. The old `>= 2` floor was
   *  the last place that still disagreed with removePoint (GT10.33 dropped its floor in 2026-07),
   *  and it made a legitimate history state — a voice the user had emptied — unrestorable by the
   *  very primitive whose job is restoring states. Only the values are still judged (non-finite
   *  input is a bug, not a state). */
  public replaceVoicePoints(voiceId: number, points: readonly GTrackPoint[]): void {
    this.ensureOpen()
    this.assertEditable(voiceId)
    for (const p of points) {
      if (!pointIsFinite(p)) {
        throw new Error('gtrack: non-finite point value in replaceVoicePoints')
      }
    }
    assertFirstPointAtZero(points, 'replaceVoicePoints', voiceId) // ZAC-D3
    this.replaceVoice(voiceId, (voice) => ({ ...voice, points: points.map((p) => ({ ...p })) }))
    // PS-D2: bulk point sets (paste/insert-after/append via the table ops, whole-voice replays)
    // may carry new points without serials — mint them; carried unique serials stay untouched.
    this.normalizeVoiceSerials()
  }

  /** track-editor TE2.2: rename a voice. `description` and `mono` have always been part of the
   *  voice and commitEdit already emits a whole-voice delta for them (the non-point branch) — there
   *  simply was no public mutator, because nothing in the UI edited a voice's identity before the
   *  per-track editor. Preparse-locked (generator) voices stay locked, like every other mutator. */
  public setVoiceDescription(voiceId: number, description: string): void {
    this.ensureOpen()
    this.assertEditable(voiceId)
    this.replaceVoice(voiceId, (voice) => ({ ...voice, description }))
  }

  /**
   * PVF4.2 (F-0036, QA-I43): re-point a PCM voice at another audio file — its `description` (which
   * for `vtPCM` IS the address of the wav) and the path the parser resolved it to, in ONE mutation.
   *
   * The two travel together on purpose. `audioFilePath` is what lets every later layer tell a
   * BACKED reference from a typed caption: the patcher writes a PCM `<description>` only when the
   * model can show where it resolved (gtrack-xml, `pcmRefIsBacked`). Setting the name alone would
   * leave the pair inconsistent — the resolved path of the PREVIOUS file beside the new name — and
   * that is precisely the state F-0036 wrote to disk. Both fields already ride the whole-voice
   * delta (commitEdit's non-point branch compares them), so undo restores the pair, not half of it.
   */
  public setVoiceAudioRef(voiceId: number, description: string, audioFilePath: string): void {
    this.ensureOpen()
    this.assertEditable(voiceId)
    this.replaceVoice(voiceId, (voice) => ({ ...voice, description, audioFilePath }))
  }

  /** track-editor TE2.2: mono flag of a voice (one volume instead of L/R). See setVoiceDescription. */
  public setVoiceMono(voiceId: number, mono: boolean): void {
    this.ensureOpen()
    this.assertEditable(voiceId)
    this.replaceVoice(voiceId, (voice) => ({ ...voice, mono }))
  }

  /** noise-voice NV-D17: the properties of the voice's own type — the colour of «Шум» and its neighbours. A property of
   *  another type is dropped at commit (settleVoiceOwnValues); a value the engine does not know is refused here. */
  public setVoiceOwnValues(voiceId: number, values: Readonly<VoiceOwnValues>): void {
    this.ensureOpen()
    this.assertEditable(voiceId)
    for (const prop of VOICE_OWN_PROPS) {
      const value = values[prop.key]
      if (value !== undefined && !prop.values.includes(value)) throw new Error(`gtrack: unknown ${prop.key} ${value}`)
    }
    this.replaceVoice(voiceId, (voice) => ({ ...voice, ...voiceOwnValues(values) }))
  }

  /** JF6.2 (JF-D16): the schedule's own cyclic flag — the first DOCUMENT-level edit the model has.
   *  Turning the wrap OFF changes nothing about the points: the last one simply stops being a
   *  mirror of the first and starts being stored (as a terminal entry). Turning it back ON does
   *  change them — commitEdit re-mirrors the tail, and that lands in the same step, so one undo
   *  restores both the flag and the values it overwrote. */
  public setCyclic(cyclic: boolean): void {
    this.setScheduleMeta({ cyclic })
  }

  /** JF6.4: the «Свойства расписания» dialog's write path — any subset of the document's own
   *  properties, in one transaction, so a dialog that changes three fields is ONE journal step. */
  public setScheduleMeta(patch: Partial<GTrackScheduleMeta>): void {
    this.ensureOpen()
    let next = this.current
    for (const key of SCHEDULE_META_FIELDS) {
      const value = patch[key]
      if (value !== undefined && value !== next[key]) next = { ...next, [key]: value }
    }
    this.current = next
  }

  /** Set one numeric field of a point. ZAC-D1: the first point's time is not a settable field — it
   *  stays at 0 (the value fields are set as usual). */
  public setPointField(voiceId: number, index: number, field: GTrackPointField, value: number): void {
    this.ensureOpen()
    this.assertEditable(voiceId)
    if (!Number.isFinite(value)) throw new Error(`gtrack: non-finite value for ${field}`)
    this.replacePoint(voiceId, index, (p) => ({ ...p, [field]: field === 'timeSec' && index === 0 ? 0 : value }))
  }

  /** Set several fields of a point at once (e.g. from the parameters dialog). ZAC-D1: a time given
   *  for the FIRST point lands as 0 — the block drag and the table hand every row's time in. */
  public setPointFields(voiceId: number, index: number, patch: Partial<Record<GTrackPointField, number>>): void {
    this.ensureOpen()
    this.assertEditable(voiceId)
    const fields = pointFields()
    for (const field of fields) {
      const v = patch[field]
      if (v !== undefined && !Number.isFinite(v)) throw new Error(`gtrack: non-finite value for ${field}`)
    }
    this.replacePoint(voiceId, index, (p) => {
      const next = { ...p }
      for (const field of fields) {
        const v = patch[field]
        if (v !== undefined) next[field] = v
      }
      if (index === 0 && patch.timeSec !== undefined) next.timeSec = 0
      return next
    })
  }

  /**
   * Move a point (drag): set its time (clamped monotonically between its neighbours) and,
   * optionally, one value field. Returns the applied time after clamping. ZAC-D1: the first point's
   * time stays 0 whatever is asked (clampPointTime) — only its value moves.
   */
  public movePoint(
    voiceId: number,
    index: number,
    timeSec: number,
    valueField?: Exclude<GTrackPointField, 'timeSec'>,
    value?: number,
  ): number {
    this.ensureOpen()
    this.assertEditable(voiceId)
    const voice = this.findVoice(voiceId)
    const clampedTime = clampPointTime(voice.points, index, timeSec)
    this.replacePoint(voiceId, index, (p) => {
      const next = { ...p, timeSec: clampedTime }
      if (valueField !== undefined && value !== undefined) {
        if (!Number.isFinite(value)) throw new Error(`gtrack: non-finite value for ${valueField}`)
        next[valueField] = value
      }
      return next
    })
    return clampedTime
  }

  /**
   * GT3.10 (GT-D16 'crossover'): move a point WITHOUT neighbour clamping. The point may cross its
   * neighbours; points are stably re-sorted by time and the moved point's NEW index is returned so
   * the drag can keep following it. Time is floored at 0.
   *
   * ZAC-D1/ZAC-D3: the FIRST point does not move in time (it stays at 0 and at index 0 — only the
   * value field applies), and no other point can take its place: one moved to 0 or left of it lands
   * on 0 AFTER it, because the sort is stable and the moved point was behind it before.
   */
  public movePointCrossing(
    voiceId: number,
    index: number,
    timeSec: number,
    valueField?: Exclude<GTrackPointField, 'timeSec'>,
    value?: number,
  ): number {
    this.ensureOpen()
    this.assertEditable(voiceId)
    if (!Number.isFinite(timeSec)) throw new Error('gtrack: non-finite move time')
    let newIndex = index
    this.replaceVoice(voiceId, (voice) => {
      if (index < 0 || index >= voice.points.length) {
        throw new Error(`gtrack: point index ${index} out of range for voice ${voiceId}`)
      }
      const moved: GTrackPoint = { ...voice.points[index]!, timeSec: index === 0 ? 0 : Math.max(0, timeSec) }
      if (valueField !== undefined && value !== undefined) {
        if (!Number.isFinite(value)) throw new Error(`gtrack: non-finite value for ${valueField}`)
        moved[valueField] = value
      }
      const points = voice.points.slice()
      points[index] = moved
      points.sort((a, b) => a.timeSec - b.timeSec) // stable — equal times keep their order
      newIndex = points.indexOf(moved)
      return { ...voice, points }
    })
    return newIndex
  }

  /**
   * Insert a new point at `timeSec`, which must fall strictly inside an existing segment. Its
   * values are linearly interpolated from that segment (so the curve is unchanged until the point
   * is moved). Returns the index of the inserted point. (GT-D8 / owner req. 9)
   *
   * new-project NP-D14: the optional `values` override single fields — a field that is given lands
   * VERBATIM, the rest still interpolate. That is what "рисование от руки" needs: the gesture knows
   * the value of the curve it is drawing on and nothing about the other three. Omitting the
   * argument entirely is the pre-NP behaviour, unchanged to the byte.
   *
   * The `>= 2 points` requirement stays (NP-D7: «insertPoint не меняется»): with fewer points there
   * is no segment to be strictly inside. A point BEYOND the last one — or the first point of an
   * empty voice — is appendPoint's job, not this one's.
   */
  public insertPoint(
    voiceId: number,
    timeSec: number,
    values: Partial<GTrackPointValues> = {},
  ): number {
    this.ensureOpen()
    this.assertEditable(voiceId)
    if (!Number.isFinite(timeSec)) throw new Error('gtrack: non-finite insert time')
    for (const field of pointValueFields()) {
      const v = values[field]
      if (v !== undefined && !Number.isFinite(v)) throw new Error(`gtrack: non-finite value for ${field}`)
    }
    const pts = this.findVoice(voiceId).points
    if (pts.length < 2) throw new Error('gtrack: cannot insert into a voice with fewer than 2 points; use appendPoint')
    let seg = -1
    for (let i = 0; i < pts.length - 1; i += 1) {
      if (timeSec > pts[i]!.timeSec && timeSec < pts[i + 1]!.timeSec) {
        seg = i
        break
      }
    }
    if (seg < 0) throw new Error(`gtrack: insert time ${timeSec} is not strictly inside a segment`)
    const a = pts[seg]!
    const b = pts[seg + 1]!
    const f = (timeSec - a.timeSec) / (b.timeSec - a.timeSec)
    const lerp = (x: number, y: number): number => x + f * (y - x)
    const inserted: GTrackPoint = {
      id: newPointId(), // BM-D2/P1: a fresh identity; delete+undo restores the ORIGINAL id instead
      serial: this.mintSerial(voiceId), // PS-D2: fresh serial too — delete+insert never reuses one
      timeSec,
      baseFreq: values.baseFreq ?? lerp(a.baseFreq, b.baseFreq),
      beatFreqHalf: values.beatFreqHalf ?? lerp(a.beatFreqHalf, b.beatFreqHalf),
      volL: values.volL ?? lerp(a.volL, b.volL),
      volR: values.volR ?? lerp(a.volR, b.volR),
      ...pointValuesBetween(a, b, f),
      ...pointValues(values),
    }
    const index = seg + 1
    this.replaceVoice(voiceId, (v) => {
      const points = v.points.slice()
      points.splice(index, 0, inserted)
      return { ...v, points }
    })
    return index
  }

  /**
   * new-project NP-D7 (owner п. 4/п. 7) — put a point where there is no segment to be inside of:
   * AFTER the last point, or into an empty voice. The only op that can grow a voice at its end, and
   * the counterpart of insertPoint (strictly inside). Returns the index of the new point.
   *
   * Values come from the CALLER, all of them: past the last point there is nothing to
   * interpolate between, and inventing a default here would be a constant the model has no business
   * choosing (the owner's defaults arrive with NP3.1 and travel through the caller).
   *
   * Two refusals, both about representability rather than taste. A .gnaural voice stores DURATIONS,
   * so the first point is at 0 by construction and nothing can precede it — there is no place in the
   * format for a point left of the first one. And a time at or before the last point is not an
   * append at all: strictly inside a segment that is insertPoint's business, and exactly on an
   * existing point it is nothing.
   */
  public appendPoint(voiceId: number, timeSec: number, values: GTrackPointValues): number {
    this.ensureOpen()
    this.assertEditable(voiceId)
    if (!Number.isFinite(timeSec)) throw new Error('gtrack: non-finite append time')
    for (const field of pointValueFields()) {
      if (values[field] === undefined && voicePointParam(field) !== undefined) continue // SAM-D15
      if (!Number.isFinite(values[field])) throw new Error(`gtrack: non-finite value for ${field}`)
    }
    const pts = this.findVoice(voiceId).points
    const last = pts[pts.length - 1]
    if (last === undefined) {
      if (timeSec !== 0) {
        throw new Error(
          `gtrack: the first point of an empty voice must be at 0, not ${timeSec} — entries are counted from it`,
        )
      }
    } else if (timeSec <= last.timeSec) {
      if (timeSec < pts[0]!.timeSec) {
        throw new Error(
          `gtrack: append time ${timeSec} is before the first point (${pts[0]!.timeSec}) — a point there is not representable`,
        )
      }
      throw new Error(
        `gtrack: append time ${timeSec} is not after the last point (${last.timeSec}); use insertPoint inside a segment`,
      )
    }
    const appended: GTrackPoint = {
      id: newPointId(), // BM-D2/P1: a fresh identity, exactly as insertPoint mints one
      serial: this.mintSerial(voiceId), // PS-D2: a fresh serial too — never a reused number
      timeSec,
      baseFreq: values.baseFreq,
      beatFreqHalf: values.beatFreqHalf,
      volL: values.volL,
      volR: values.volR,
      ...pointValues(values),
    }
    const index = pts.length
    this.replaceVoice(voiceId, (v) => ({ ...v, points: [...v.points, appended] }))
    return index
  }

  /**
   * Remove a point. GT10.33 (owner 2026-07-12): a voice may be emptied entirely — the editor no
   * longer floors at 2 points; the user's safety net is Undo (the inspector stays open on the last
   * delete). NP-D7: an emptied voice is no longer a dead end — insertPoint still needs a segment to
   * interpolate inside, but appendPoint puts the first point back without one.
   *
   * ZAC-D2 (owner 2026-11-24, «Следующая встаёт на 0»): removing the FIRST point of a voice that keeps
   * other points moves the next one to 0 s with its own values (and identity); the rest stay where
   * they are. It is one mutation, so it is one journal step — and a bulk removal that takes the first
   * point (highest index first, in one transaction) ends the same way.
   */
  public removePoint(voiceId: number, index: number): void {
    this.ensureOpen()
    this.assertEditable(voiceId)
    const voice = this.findVoice(voiceId)
    if (index < 0 || index >= voice.points.length) {
      throw new Error(`gtrack: point index ${index} out of range for voice ${voiceId}`)
    }
    this.replaceVoice(voiceId, (v) => {
      const points = v.points.slice()
      points.splice(index, 1)
      if (index === 0 && points.length > 0) points[0] = { ...points[0]!, timeSec: 0 }
      return { ...v, points }
    })
  }

  /**
   * Fix a preparse voice: clear its `preparse` flag so its (already-concrete) points become
   * editable and it is written back on Save. Irreversible within the file — the caller should warn
   * the user (GT-D9 / owner req. 11). A no-op on an already-editable voice.
   */
  public fixPreparseVoice(voiceId: number): void {
    if (!this.findVoice(voiceId).preparse) return
    this.edit(() => {
      this.replaceVoice(voiceId, (v) => ({ ...v, preparse: false }))
    }, 'fix-preparse')
  }

  // --- Voice lifecycle (new-project NP-D6) ----------------------------------
  // The editor could never add or remove a voice: UC-D1 said so outright («the editor never
  // adds/removes voices»), and commitEdit's diff was built on that promise. These three mutators
  // break it, and the lifecycle delta is what keeps undo honest afterwards.

  /**
   * NP-D6: a new voice's content, all of it from the CALLER. No field defaults here on purpose —
   * NP-D16 puts the owner's defaults in Настройки, and a constant invented in the model would be
   * the one nobody can change. `type`/`typeIndex` are readonly on GTrackVoice, so this is the only
   * place they are ever chosen (the VOICE_TYPES table that names them arrives with NP1.3).
   *
   * Point ids and serials are NOT taken from here: identity is the model's to mint (BM-D2/PS-D2),
   * so only the number fields of each point are read.
   */
  public addVoice(
    spec: GTrackVoiceSpec,
    index: number = this.current.voices.length,
    lanes: readonly GTrackVoiceLaneRef[] = [],
  ): number {
    this.ensureOpen()
    for (const p of spec.points) {
      if (!pointIsFinite(p)) {
        throw new Error('gtrack: non-finite point value in addVoice')
      }
    }
    assertFirstPointAtZero(spec.points, 'addVoice', spec.description) // ZAC-D3
    const id = this.nextVoiceId()
    const voice: GTrackVoice = {
      id,
      type: spec.type,
      typeIndex: spec.typeIndex,
      description: spec.description,
      mono: spec.mono,
      // LCL-D5 (план lane-color): «по палитре» (null) у НОВОГО голоса — цвет палитры по индексу вставки, закреплённый
      // как свой: удаление соседа выше не сдвигает его цвет. Здесь индекс известен (диалогу — нет). Существующие голоса с
      // null сюда не попадают — это путь только нового голоса (создание и дубль).
      color: spec.color ?? voicePaletteColor(index),
      audioFilePath: spec.audioFilePath,
      // BM-D2/P1: fresh identities — a voice built from a COPY of another one must not share point
      // ids with it, or one voice's delta would address the other's points. Serials are left to
      // normalizeVoiceSerials below: the new voice has its own counter and gets 1..N.
      points: spec.points.map((p) => ({
        id: newPointId(),
        timeSec: p.timeSec,
        baseFreq: p.baseFreq,
        beatFreqHalf: p.beatFreqHalf,
        volL: p.volL,
        volR: p.volR,
        ...pointValues(p),
      })),
      preparse: false, // a voice the editor made is concrete by construction — no generator behind it
      ...voiceOwnValues(spec),
    }
    const at = Math.max(0, Math.min(Math.floor(index), this.current.voices.length))
    const voices = [...this.current.voices]
    voices.splice(at, 0, voice)
    this.current = { ...this.current, voices }
    this.txnLanes.set(id, lanes.map((l) => ({ ...l })))
    // NP5.5: НОВЫЙ ГОЛОС НИЧЕГО НЕ НАСЛЕДУЕТ ПО СВОЕМУ НОМЕРУ. `nextVoiceId` смотрит только на
    // ЖИВОЙ состав, поэтому id только что удалённого голоса достаётся этому; всё, что ключуется
    // идентификатором, обязано быть про НЕГО, а не про покойника. Здесь — все такие вещи:
    //
    //  * запись секции `voiceState` (цвет / скрытость / приглушение). Сама секция — не дело модели,
    //    поэтому в дельту кладётся `null` — «состояния нет», — а вычистит его слой, у которого есть
    //    проект (правило в voice-state-model.ts). Без этого владелец добавлял голос, а тот молча
    //    приходил замьюченным: «добавил голос, а он не звучит»;
    //  * счётчик серийников точек. Он тоже живёт по id голоса и тоже переживал удаление: дубликат,
    //    занявший освободившийся id, получал номера точек 5, 6, 7 вместо 1, 2, 3 (находка NP5.3).
    //    Отставка серийника (PS-D2, «удалённый номер не переиспользуется») принадлежит ГОЛОСУ и
    //    его точкам, а у нового голоса ни того, ни другого не было. Удаление голоса счётчик НЕ
    //    трогает — тогда отмена вернула бы голос в отставку прежних номеров;
    //  * NP7.6: членство в секции `mixExcluded`. Новый голос входит в общие графики, как бы ни был
    //    записан в множестве прежний хозяин номера (`false` — «не исключён»).
    this.txnProjectRecords.set(id, { voiceState: null, mixExcluded: false })
    this.serialCounters.delete(id)
    this.normalizeVoiceSerials() // PS-D2
    return id
  }

  /**
   * NP-D6: remove a voice whole. `lanes` is the membership the caller is about to drop — recorded
   * in the delta so undo can put the voice back where it was SEEN, not just where it was stored
   * (applying that record is NP1.4's half of the decision).
   *
   * Not preparse-locked, unlike every point mutator: the lock protects a generator voice's POINTS
   * from being edited into a state its generator never produced, and a removal edits nothing — the
   * delta carries the voice entire, `preparse` flag included, so undo brings the generator back as
   * it was. (Whether the FILE loses its generator node is the save path's question — NP1.6.)
   */
  public removeVoice(
    voiceId: number,
    lanes: readonly GTrackVoiceLaneRef[] = [],
    projectRecord: GTrackVoiceProjectRecord = {},
  ): void {
    this.ensureOpen()
    const at = this.current.voices.findIndex((v) => v.id === voiceId)
    if (at < 0) throw new Error(`gtrack: unknown voice id ${voiceId}`)
    const voices = [...this.current.voices]
    voices.splice(at, 1)
    this.current = { ...this.current, voices }
    this.txnLanes.set(voiceId, lanes.map((l) => ({ ...l })))
    // NP5.5: состояние уходящего голоса — той же природы, что и `lanes` выше, и по той же причине
    // необязательно: вызывающий, которому его негде взять, ДОЛЖЕН МОЛЧАТЬ, а не говорить «нет
    // состояния». Само удаление секцию не трогает (иначе отмена вернула бы голос без цвета и
    // приглушения) — запись нужна затем, чтобы отмена пережила ДОБАВЛЕНИЕ, успевшее занять этот id
    // и вычистить запись.
    // NP7.6 (NP-D29): тем же полем записи — исключение из микса, которое отмена обязана вернуть.
    this.txnProjectRecords.set(voiceId, spokenProjectRecord(projectRecord))
  }

  /**
   * NP-D6: «дублировать голос» IS addVoice with a copy — same content, fresh identity, placed right
   * after the original (where the user is looking). The description defaults to the source's: a
   * suffix like «(копия)» would be a word the model invented, and words belong to the UI layer.
   *
   * NP7.10 (NP-D37): the owner picks name, colour and Моно/Стерео in the dialog, so those three
   * arrive as `overrides` and ride into the SAME single addVoice — one voice-add step, one Ctrl+Z,
   * not a copy followed by edits. An absent field keeps the original's. `color` is tested against
   * `undefined`, not with `??`: `null` («по палитре») is a choice, and `??` would silently replace
   * it with the original's colour.
   *
   * A duplicate of a generator voice is an ordinary voice: its points are already concrete (GT-D9
   * expanded them at load), and nothing links the copy to the generator node in the file.
   */
  public duplicateVoice(
    voiceId: number,
    overrides: GTrackVoiceDuplicateOverrides = {},
    lanes: readonly GTrackVoiceLaneRef[] = [],
  ): number {
    this.ensureOpen()
    const src = this.findVoice(voiceId)
    const at = this.current.voices.findIndex((v) => v.id === voiceId)
    return this.addVoice({
      type: src.type,
      typeIndex: src.typeIndex,
      description: overrides.description ?? src.description,
      mono: overrides.mono ?? src.mono,
      color: overrides.color === undefined ? src.color : overrides.color,
      audioFilePath: src.audioFilePath,
      points: src.points,
      ...voiceOwnValues({ ...src, ...overrides.own }),
    }, at + 1, lanes)
  }

  /**
   * NP-D6: the id of the next voice — max(existing) + 1, and 0 for an empty schedule.
   *
   * Measured, not assumed: `<id>` is read verbatim from the file (GnauralSchedule.pas:763,
   * `StrToIntDef(getChildText(aVoiceNode, 'id'), 0)`) and is never treated as an array index, so it
   * is a free number that only has to be UNIQUE. Files write it 0-based and consecutive (every
   * example in examples/*.gnaural: 0, 1, 2, 3), which is why the empty case starts at 0 rather
   * than 1 — a schedule built voice by voice then reads exactly like a hand-written one.
   */
  private nextVoiceId(): number {
    let max = -1
    for (const v of this.current.voices) if (v.id > max) max = v.id
    return max + 1
  }

  // --- Undo / redo ----------------------------------------------------------

  public undo(): boolean {
    this.settleLiveEdit() // PCV-D18: Ctrl+Z after typing takes back the typed edit, it does not throw
    if (this.txnBefore !== null) throw new Error('gtrack: cannot undo during an open transaction')
    if (this.history.cursor === 0) return false
    const step = this.history.steps[this.history.cursor - 1]!
    if (!this.canApplyStep(step, 'before')) return false
    this.history.cursor -= 1
    this.applyDelta(step, 'before')
    this.recomputeDirty()
    return true
  }

  public redo(): boolean {
    this.settleLiveEdit()
    if (this.txnBefore !== null) throw new Error('gtrack: cannot redo during an open transaction')
    if (this.history.cursor >= this.history.steps.length) return false
    const step = this.history.steps[this.history.cursor]!
    if (!this.canApplyStep(step, 'after')) return false
    this.applyDelta(step, 'after')
    this.history.cursor += 1
    this.recomputeDirty()
    return true
  }

  /**
   * JPI2.1 (JPI-D2): may this step be applied to the CURRENT state? Checked BEFORE the cursor moves
   * and before anything is mutated, so a refusal leaves the model exactly as it was — a half-applied
   * step would be worse than the corruption it prevents. Only the point form can fail: the
   * whole-voice form carries both states outright and needs no identity at all.
   */
  private canApplyStep(step: GTrackUndoStep, side: 'before' | 'after'): boolean {
    const byId = new Map(this.current.voices.map((v) => [v.id, v]))
    for (const delta of step.voices) {
      // NP-D6: the lifecycle form has its own applicability question, and it is about the VOICE
      // SET, not point identity: applying an 'add' forward needs the id to be absent, undoing it
      // needs the id present, and 'remove' is the mirror. Without this guard a redo on a state that
      // already has the voice would splice a SECOND voice with the same id — the voice-level twin
      // of the F-0003 «replace became concatenate».
      if (isLifecycleDelta(delta)) {
        const mustExist = (delta.op === 'add') === (side === 'before')
        if (byId.has(delta.voiceId) === mustExist) continue
        // Not routed through deltaMismatchReporter: its numbers describe POINTS («the step
        // addresses N point(s) this state does not have»), and reporting a voice through them
        // would put a false measurement in the trail. The trail gets the truth instead.
        console.warn(
          `[undo-diag] replay refused: step ${step.id} (${step.kind}) would ${side === 'before' ? 'undo' : 'redo'}`
          + ` a voice-${delta.op} of voice ${delta.voiceId}, but that voice is`
          + ` ${byId.has(delta.voiceId) ? 'already present' : 'not here'} (NP-D6)`,
        )
        return false
      }
      if (!isPointsDelta(delta)) continue
      const voice = byId.get(delta.voiceId)
      if (voice === undefined) continue // a voice the state no longer has — applyDelta skips it too
      if (pointsDeltaApplicable(voice.points, delta.points, side)) continue
      const info = deltaIdMismatch(voice.points, delta.points, side)
      const reporter = this.deltaIdMismatchReporter ?? currentDeltaMismatchReporter()
      reporter?.({ side, ...(info ?? { expected: 0, missing: 0, points: voice.points.length, willGrowTo: 0 }) })
      return false
    }
    return true
  }

  /** Swap a step's voices into `current` (undo -> before, redo -> after), producing a fresh top-level
   *  reference so the Vue layer re-reads. ET2.2: the point reconstruction inside reports to THIS
   *  model's reporter when it has one (the live model of a tab's layer). */
  private applyDelta(step: GTrackUndoStep, side: 'before' | 'after'): void {
    withDeltaIdMismatchReporter(this.deltaIdMismatchReporter, () => this.applyDeltaUnscoped(step, side))
  }

  private applyDeltaUnscoped(step: GTrackUndoStep, side: 'before' | 'after'): void {
    // JF6.2/JF6.4: the document-level part first — a step may carry ONLY this (a flag flip or a
    // renamed author changes no point), so it must not sit behind the voices guard below.
    if (step.schedule !== undefined) {
      const patch = side === 'before' ? step.schedule.before : step.schedule.after
      let next = this.current
      for (const key of SCHEDULE_META_FIELDS) {
        const value = patch[key]
        if (value !== undefined && value !== next[key]) next = { ...next, [key]: value }
      }
      this.current = next
    }
    if (step.voices.length === 0) return
    const lifecycle = step.voices.filter(isLifecycleDelta)
    const byVoice = new Map(step.voices
      .filter((d): d is GTrackVoiceDelta | GTrackVoicePointsDelta => !isLifecycleDelta(d))
      .map((d) => [d.voiceId, d]))
    let voices = this.current.voices.map((v) => {
      const delta = byVoice.get(v.id)
      if (delta === undefined) return v
      // Legacy whole-voice form: swap the recorded side in. Point form: rebuild the point list.
      // VCH-D3 (F-0146): …with the voice's CURRENT colour. The colour is the project section's, not the
      // step's (VCH-D2) — the recorded side holds whatever it was when the step was taken, and putting
      // that back would show an old colour while the section holds the new one.
      if (!isPointsDelta(delta)) {
        const recorded = side === 'before' ? delta.before : delta.after
        return recorded.color === v.color ? recorded : { ...recorded, color: v.color }
      }
      return { ...v, points: applyPointsDeltaSide(v.points, delta.points, side) }
    })
    if (lifecycle.length > 0) {
      // NP-D6: lifecycle deltas change the voice ARRAY, so they are applied by SPLICE — a map over
      // the current voices cannot express «this one is gone» or «this one is back at position 2».
      // Removals first, insertions after in ascending recorded index: that is the same
      // reconstruction rule applyPointsDeltaSide uses for points, and it is what makes a step that
      // both adds and removes land its indexes exactly instead of off by the other's shift.
      const gone = new Set(lifecycle.filter((d) => (d.op === 'add') === (side === 'before')).map((d) => d.voiceId))
      if (gone.size > 0) voices = voices.filter((v) => !gone.has(v.id))
      const back = lifecycle.filter((d) => !gone.has(d.voiceId)).sort((a, b) => a.index - b.index)
      // VBR-D4 (F-0137): what the file is owed. A voice back by an undone REMOVAL that kept its block gets
      // that block written back; any other move of the voice (gone again, or back as an add's redo — a
      // new voice) owes the file nothing old.
      const owed = this.restoredBlocks()
      for (const id of gone) owed.delete(id)
      for (const d of back) {
        if (d.op === 'remove' && typeof d.fileBlock === 'string') owed.set(d.voiceId, d.fileBlock)
        else owed.delete(d.voiceId)
      }
      for (const d of back) {
        // Cloned, not aliased: the delta must keep describing the state it recorded even after the
        // live voice is edited again (the same care applyPointsDeltaSide takes with its points).
        const voice: GTrackVoice = { ...d.voice, points: d.voice.points.map((p) => ({ ...p })) }
        voices.splice(Math.max(0, Math.min(d.index, voices.length)), 0, voice)
      }
    }
    this.current = { ...this.current, voices }
    // NP-D25: состав точек поменялся — за ним обязана пойти и длительность (JF7.6). Считаем ПОСЛЕ
    // всего: и мета-части шага (выше), и голосов, включая splice жизненного цикла, — только здесь
    // набор точек окончателен. Без этого отмена правки конца голоса возвращала точки, но оставляла
    // чужой totalTimeSec: подпись не сходилась со своей же предыдущей, файл навсегда оставался
    // «несохранённым», а журнал с удлиняющим voice-add не принимался при усыновлении после
    // перезапуска (planUndoLogAdoption отказывал, история терялась).
    // Формат журнала НЕ меняется: длительности в шаге нет и не появляется — она выводится из точек
    // на месте. Шаг из одной меты уходит по раннему выходу выше и длительности не касается: он не
    // трогает ни одной точки, а значит и выводить нечего.
    this.syncDerivedDuration()
  }

  /** voice-block-restore VBR-D4 (F-0137): the old file blocks owed to voices back by an undone removal —
   *  hand to patchGnauralXml as `restoredVoiceBlocks`. */
  public get restoredVoiceBlocks(): ReadonlyMap<number, string> {
    return this.restoredBlocks()
  }

  private restoredBlocks(): Map<number, string> {
    this.history.restoredVoiceBlocks ??= new Map()
    return this.history.restoredVoiceBlocks
  }

  /** UG3.2 (req 7/8): forget history WITHOUT touching the current state. 'all' clears everything;
   *  'before' drops the steps OLDER than cursor position `cursorPos` (bounded by the current cursor
   *  — applied steps only); 'redo-tail' drops the undone steps past the cursor (req 8: after a
   *  rollback the user may discard the rolled-back future). */
  public clearHistory(mode: 'all' | 'before' | 'redo-tail', cursorPos = 0): void {
    if (mode === 'all') {
      // UG3.2c: the saved position survives only if it IS the current position (both become 0).
      this.savedCursor = this.savedCursor === this.history.cursor ? 0 : -1
      this.history.steps.length = 0
      this.history.cursor = 0
    } else if (mode === 'before') {
      const k = Math.max(0, Math.min(Math.floor(cursorPos), this.history.cursor))
      this.history.steps.splice(0, k)
      this.history.cursor -= k
      this.savedCursor = this.savedCursor >= k ? this.savedCursor - k : -1
    } else {
      if (this.savedCursor > this.history.cursor) this.savedCursor = -1
      this.history.steps.length = this.history.cursor
    }
  }

  // --- Undo journal persistence (project-store PR2.2, PR-D8) -----------------

  /** Bounded export of the action log for the project's undo.json (v2). Keeps up to `maxEntries` undo
   *  steps (before the cursor) and `maxEntries` redo steps (after it); the exported cursor is the
   *  number of kept undo steps. */
  public exportUndoJournal(maxEntries = 50): GTrackUndoJournal {
    const perfStart = perfNow()
    const undoKeep = Math.min(this.history.cursor, maxEntries)
    const redoKeep = Math.min(this.history.steps.length - this.history.cursor, maxEntries)
    const start = this.history.cursor - undoKeep
    // UG3.2c: publish the saved state's position when it falls inside the exported window, so a
    // restart can adopt through the saved file even if this session ends with unsaved edits.
    const baseCursor = this.savedCursor - start
    const baseInWindow = this.savedCursor >= 0 && baseCursor >= 0 && baseCursor <= undoKeep + redoKeep
    const journal: GTrackUndoJournal = {
      version: 3,
      currentSig: signature(this.current, 'exportUndoJournal'),
      ...(baseInWindow ? { baseSig: this.savedSig, baseCursor } : {}),
      cursor: undoKeep,
      steps: this.history.steps.slice(start, this.history.cursor + redoKeep),
    }
    perfLogVerbose('exportUndoJournal', perfStart, { steps: journal.steps.length })
    return journal
  }

  /** Adopt a persisted journal — only a v3 journal (UC-D5/UG-D3: v1 snapshot and v2 metadata-less
   *  journals are rejected -> discarded) that chains to the CURRENT state (same signature), i.e. the
   *  file content matches what the journal was exported against. Returns false (no-op) otherwise.
   *  UG1.1 (undo-global-journal): a refusal is no longer silent — the console gets the reason, so the
   *  owner's repro shows WHY a rebuilt model lost its history (version vs signature divergence). */
  public adoptUndoJournal(journal: GTrackUndoJournal): boolean {
    if (this.txnBefore !== null) return false
    if (journal.version !== 3) {
      console.warn(`[undo-diag] adopt refused: journal version ${journal.version} (want 3; older journals are discarded per UG-D3)`)
      return false
    }
    const sig = signature(this.current, 'adoptUndoJournal')
    // VCH-D2 (F-0146): the journal chains to the file by CONTENT — a colour changed since it was written is not
    // a different state (and a journal written before the fix carries the same formula, colours included).
    if (sameScheduleContent(journal.currentSig, sig)) {
      this.history.steps.length = 0
      this.history.steps.push(...journal.steps.map(normalizeStepPointIds))
      this.history.cursor = Math.max(0, Math.min(journal.cursor, this.history.steps.length))
      this.savedCursor = this.history.cursor // adoption happens on a freshly-built (saved) model
      return true
    }
    // UG3.2c (req 4): the exported state was never saved (the session ended with unsaved edits), but
    // the log still chains through the SAVED state — adopt onto it. Steps below baseCursor stay
    // undoable; the lost unsaved tail becomes the REDO tail (Ctrl+Y re-applies it).
    if (typeof journal.baseSig === 'string' && typeof journal.baseCursor === 'number' && sameScheduleContent(journal.baseSig, sig)) {
      this.history.steps.length = 0
      this.history.steps.push(...journal.steps.map(normalizeStepPointIds))
      this.history.cursor = Math.max(0, Math.min(journal.baseCursor, this.history.steps.length))
      this.savedCursor = this.history.cursor
      console.info(
        `[undo-diag] journal adopted via the saved base: cursor ${this.history.cursor}/${this.history.steps.length}`
        + ' — the unsaved tail from the previous session is redoable',
      )
      return true
    }
    let i = 0
    const js = journal.currentSig
    while (i < js.length && i < sig.length && js[i] === sig[i]) i += 1
    console.warn(
      `[undo-diag] adopt refused: signature mismatch (journal ${js.length} ch, model ${sig.length} ch, first diff at ${i}: `
      + `…${js.slice(Math.max(0, i - 60), i + 60)}… vs …${sig.slice(Math.max(0, i - 60), i + 60)}…)`,
    )
    return false
  }

  // --- Save bookkeeping -----------------------------------------------------

  /** Mark the current state as the saved baseline (clears the dirty flag). */
  public markSaved(): void {
    this.savedSig = signature(this.current, 'markSaved')
    this.savedCursor = this.history.cursor // UG3.2c: the saved state now lives at this position
    this.dirtyFlag = false
  }

  /**
   * F-0004 (undo-save-race, USR-D2): the FILE moved to a state that is NOT the current one — our own
   * save landed after undo/redo moved the cursor, and buildModel kept the model instead of rebasing
   * onto the dump. The baseline must then describe the FILE, not the current state: an undo often
   * returns EXACTLY to the old baseline, dirty would read false, no auto-write would ever fire, and
   * the file would keep the abandoned state forever. Adopting the dump's signature makes dirty mean
   * «differs from the file», so the next auto-write heals the file with the current state.
   * savedCursor becomes -1: the file's state may not equal any cursor position's state (float
   * formatting), and -1 is the existing «position unknown» value the journal export already handles.
   */
  public rebaseSavedSignature(aSig: string): void {
    this.savedSig = aSig
    this.savedCursor = -1
    this.recomputeDirty()
  }

  /** The current schedule serialized back to the dumped shape (for the XML patcher / verification). */
  public toSchedule(): GnauralScheduleData {
    return editableToSchedule(this.current)
  }

  /** BM-D2: the snapshot-payload serialization — same shape plus the optional point-id fields, so
   *  an adoption from this snapshot continues the SAME point identities across a restart.
   *  PS-D1: the per-voice serial counters ride along (voice.nextPointSerial), so a deleted point's
   *  serial stays retired across restarts too. */
  public toScheduleWithIds(): GnauralScheduleData {
    const perfStart = perfNow()
    const plain = editableToSchedule(this.current, true)
    const result: GnauralScheduleData = {
      ...plain,
      voices: plain.voices.map((v) => {
        const next = this.serialCounters.get(v.id)
        return next === undefined ? v : { ...v, nextPointSerial: next }
      }),
    }
    perfLogVerbose('toScheduleWithIds', perfStart, scheduleSize(this.current))
    return result
  }

  /** BM-D2/BM1.3: positionally copy point ids from a previous model's schedule after a rebuild
   *  that carried the history over (the post-save rebase: same structure, float-drift values).
   *  Voices/points are matched by voice id + position; a count mismatch leaves the voice alone.
   *  Pure bookkeeping — ids are signature-invisible.
   *  PS-D2: serials ride along positionally, and the previous model's COUNTERS are adopted too
   *  (the positional max is not enough — a deleted top serial must stay retired).
   *  LER-D2 (F-0134): position is the identity ONLY when every positional pair is the same point —
   *  nearest to each other in time (positionalIdTransferRefusal). One pair that is not, in any voice, and
   *  NOTHING is copied: the refusal comes back and the caller must not adopt this model (a loud refusal
   *  beats silently shifted identities). Null — copied (or nothing to do inside a transaction). */
  public adoptPointIdsFrom(previous: GTrackSchedule, counters?: ReadonlyMap<number, number>): GTrackIdTransferRefusal | null {
    if (this.txnBefore !== null) return null
    const perfStart = perfNow()
    const prevById = new Map(previous.voices.map((v) => [v.id, v]))
    for (const v of this.current.voices) {
      const ref = prevById.get(v.id)
      if (ref === undefined || ref.points.length !== v.points.length) continue
      const refusal = positionalIdTransferRefusal(ref.points, v.points)
      if (refusal !== null) return { voiceId: v.id, ...refusal }
    }
    this.current = {
      ...this.current,
      voices: this.current.voices.map((v) => {
        const ref = prevById.get(v.id)
        if (ref === undefined || ref.points.length !== v.points.length) return v
        let changed = false
        const points = v.points.map((p, i) => {
          const src = ref.points[i]!
          const takeId = typeof src.id === 'string' && src.id !== '' && src.id !== p.id
          const takeSerial = src.serial !== undefined && src.serial !== p.serial
          if (!takeId && !takeSerial) return p
          changed = true
          return { ...p, ...(takeId ? { id: src.id } : {}), ...(takeSerial ? { serial: src.serial } : {}) }
        })
        return changed ? { ...v, points } : v
      }),
    }
    if (counters !== undefined) {
      for (const [vid, next] of counters) {
        const cur = this.serialCounters.get(vid) ?? 1
        if (next > cur) this.serialCounters.set(vid, next)
      }
    }
    this.normalizeVoiceSerials() // dedup after the positional copy + raise counters past the max
    perfLogVerbose('adoptPointIdsFrom', perfStart, scheduleSize(this.current))
    return null
  }

  /** BM-D2/BM1.3: adopt the point ids carried by an id-annotated reference schedule (the adoption
   *  anchor snapshot). The model was built from the FILE (fresh ids); the log's deltas reference
   *  the anchor's ids — rebasing aligns the id spaces so point-form deltas apply exactly. Gated on
   *  content equality (same signature); positional, pure bookkeeping: no history step, no dirty
   *  change.
   *
   *  True means what the callers actually need: THE MODEL IS NOW IN THE REFERENCE'S ID SPACE. It is
   *  NOT «the signatures matched» — that is the value which lied through F-0031 for fifteen days:
   *  every voice was thrown out by the lattice guard, not one id moved, and the caller went on to
   *  re-pin the journal's root in a dead id space. A voice whose lattice does not match now makes
   *  this false (see `skippedVoices`). Callers wanting the numbers use rebasePointIdsDetailed. */
  public rebasePointIds(reference: GnauralScheduleData): boolean {
    const report = this.rebasePointIdsDetailed(reference)
    return report.signatureMatched && report.skippedVoices === 0
  }

  /** The measured account of a rebase — SRW-D3: a voice skipped in silence is what cost F-0031 its
   *  fifteen days, so the numbers exist to be logged. */
  public rebasePointIdsDetailed(reference: GnauralScheduleData): GTrackRebaseReport {
    if (this.txnBefore !== null) return { ...EMPTY_REBASE_REPORT, voices: this.current.voices.length }
    const perfStart = perfNow()
    const totalPoints = this.current.voices.reduce((n, v) => n + v.points.length, 0)
    const preparseIds = this.current.voices.filter((v) => v.preparse).map((v) => v.id)
    // VCH-D2: the reference (shadow, journal anchor) may hold the colours of its own time — ids are about points.
    if (!sameScheduleContent(scheduleContentSignature(reference, preparseIds), signature(this.current, 'rebasePointIds'))) {
      perfLogVerbose('rebasePointIds (sig mismatch)', perfStart, scheduleSize(this.current))
      return { ...EMPTY_REBASE_REPORT, voices: this.current.voices.length, totalPoints }
    }

    const refById = new Map(reference.voices.map((v) => [v.id, v]))
    // JF-D16/SRW-D1 (F-0031): the identity LAYOUT depends on the wrap, so the reader has to branch
    // exactly where the writer does (pointsToSegmentsWithIds) — same flag, same `?? true` default as
    // scheduleToEditable, so a payload written before the flag existed stays cyclic. The signature
    // gate above already guarantees the reference and the model agree on it.
    const cyclic = reference.cyclic ?? true
    let rebased = false
    let alignedVoices = 0
    let skippedVoices = 0
    let idlessVoices = 0
    let rebasedPoints = 0
    const voices = this.current.voices.map((v) => {
      const ref = refById.get(v.id)
      // Nothing to carry: the signature gate already proved the two describe the same content, so
      // an entry-less reference voice means the voice itself holds no points at all (NP-D21: a lone
      // point is no longer entry-less — it owns one zero-duration entry, and its identity is in it).
      // Neither aligned nor skipped — there is no identity there.
      if (ref === undefined || ref.entries.length === 0) return v
      const refIds: (string | undefined)[] = ref.entries.map((e) => e.pointId)
      // PS-D2: serials ride the same positional lattice as the ids.
      const refSerials: (number | undefined)[] = ref.entries.map((e) => e.pointSerial)
      // Under the wrap the last point owns no entry — its id rides the last entry's END, so the
      // lattice is entries+1. With the wrap OFF it owns the terminal entry and the map above already
      // covers it; appending the tail there makes the lattice one LONGER than the point list, the
      // length guard below throws out the WHOLE voice, and not a single id gets rebased (F-0031).
      // NP-D21 adds the third case to the SAME condition, for the same reason: a lone point under
      // the wrap owns its entry outright (pointsToSegmentsWithIds stamps `pointId`, not
      // `endPointId`), so appending a tail here would re-open F-0031 on every one-point voice —
      // lattice 2 against 1 point, the voice skipped, the whole rebase answering false.
      if (cyclic && !isLoneFlatEntry(ref.entries)) {
        const last = ref.entries[ref.entries.length - 1]!
        refIds.push(last.endPointId)
        refSerials.push(last.endPointSerial)
      }
      if (refIds.length !== v.points.length) {
        // The lattice does not fit the voice. After the signature gate this can only be a LAYOUT
        // disagreement between writer and reader — F-0031 — never a content difference, so it is a
        // defect report and not a normal outcome: it makes the whole rebase answer false.
        skippedVoices += 1
        return v
      }
      if (refIds.every((id) => id === undefined)) {
        // A legacy id-less payload (pre-BM snapshots). There is no id space to enter, so this is not
        // a failed rebase — and answering false here would DETACH such a journal instead of letting
        // its whole-voice deltas work. The caller that cares checks the payload for ids itself.
        idlessVoices += 1
        return v
      }
      alignedVoices += 1
      let voiceChanged = false
      const points = v.points.map((p, i) => {
        const id = refIds[i]
        const serial = refSerials[i]
        const takeId = id !== undefined && id !== p.id
        const takeSerial = serial !== undefined && serial !== p.serial
        if (!takeId && !takeSerial) return p
        if (takeId) rebasedPoints += 1
        voiceChanged = true
        return { ...p, ...(takeId ? { id } : {}), ...(takeSerial ? { serial } : {}) }
      })
      if (!voiceChanged) return v
      rebased = true
      return { ...v, points }
    })
    if (rebased) {
      this.current = { ...this.current, voices }
    }
    // PS-D2: the reference (shadow/anchor snapshot) carries the counters — adopt the floor, then
    // normalize (dedup + raise past the max), so a restart continues the same serial sequence.
    for (const v of reference.voices) {
      if (typeof v.nextPointSerial === 'number' && Number.isInteger(v.nextPointSerial) && v.nextPointSerial >= 1) {
        const cur = this.serialCounters.get(v.id) ?? 1
        if (v.nextPointSerial > cur) this.serialCounters.set(v.id, v.nextPointSerial)
      }
    }
    this.normalizeVoiceSerials()
    perfLogVerbose('rebasePointIds', perfStart, { ...scheduleSize(this.current), rebased: String(rebased) })
    return {
      signatureMatched: true,
      voices: this.current.voices.length,
      alignedVoices,
      skippedVoices,
      idlessVoices,
      rebasedPoints,
      totalPoints,
    }
  }
}

/** BM1.3: normalize a log snapshot's schedule payload. Save/baseline snapshots store the dumped
 *  shape (voices with `entries`); old periodic snapshots (pre-BM) stored the EDITABLE shape
 *  (voices with `points`) — the model constructor only accepts the former, so checkout through
 *  such an anchor used to fail silently. Returns null for anything else. */
export function normalizeScheduleData(input: unknown): GnauralScheduleData | null {
  if (input === null || typeof input !== 'object') return null
  const voices = (input as { voices?: unknown }).voices
  if (!Array.isArray(voices)) return null
  if (voices.every((v) => Array.isArray((v as GnauralScheduleVoice).entries))) {
    return input as GnauralScheduleData
  }
  if (voices.every((v) => Array.isArray((v as GTrackVoice).points))) {
    return editableToSchedule(input as GTrackSchedule)
  }
  return null
}

/**
 * zero-anchor-chunks ZAC-D1/ZAC-D3 (F-0132, owner 2026-11-24: «Первую точку голоса нельзя увести с
 * 0 с»): a voice that has points has its FIRST point at 0 s. A .gnaural voice stores the DURATIONS of
 * its entries (gtrack-xml voiceEntryLines: `duration = t[k+1] − t[k]`) and the first entry starts at
 * 0 by construction, so a model whose first point sits at t > 0 is written as the same voice shifted
 * by −t — the file stops expressing what the editor shows, the next open logs an «unlogged write», and
 * a rollback to the base no longer lands on the base.
 *
 * The point mutators keep the rule by their own semantics (movePoint/movePointCrossing/setPointField(s)
 * leave the first point's time at 0, removePoint(0) moves the next point to 0 — ZAC-D2). The whole-set
 * entries — replaceVoicePoints, addVoice — can only REFUSE: a set handed in shifted is a caller's bug,
 * and quietly moving it back would be a second, silent rule. The file writer is the last net (ZAC-D4).
 */
function assertFirstPointAtZero(points: readonly { readonly timeSec: number }[], where: string, voiceId: number | string): void {
  const first = points[0]
  if (first !== undefined && first.timeSec !== 0) {
    throw new Error(
      `gtrack: ${where}: the first point of voice ${voiceId} is at ${first.timeSec} s, not 0 — a .gnaural voice stores durations, the first point stands at 0`,
    )
  }
}

/**
 * Clamp a point's time so the point sequence stays non-decreasing in time. The point may not move
 * before its previous neighbour nor after its next neighbour (the last point is bounded by its single
 * neighbour; the first one is pinned at 0, ZAC-D1). Standalone + pure so it can be unit-tested and
 * reused by the drag UI (GT3.2).
 */
export function clampPointTime(points: readonly GTrackPoint[], index: number, timeSec: number): number {
  // zero-anchor-chunks ZAC-D1 (F-0132): the FIRST point's time is pinned at 0 — a .gnaural voice
  // stores durations, so the file has no place for it; see assertFirstPointAtZero.
  if (index <= 0) return 0
  const lower = points[index - 1]!.timeSec
  const upper = index < points.length - 1 ? points[index + 1]!.timeSec : Number.POSITIVE_INFINITY
  return Math.max(lower, Math.min(upper, timeSec))
}

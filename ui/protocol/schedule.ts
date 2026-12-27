// gnauralcity GCY3.1 (GCY-D23): часть протокола GnauralCore (точка входа — `./index.ts`) —
// расписание .gnaural в том виде, в каком его отдаёт дамп движка (`--dump-schedule`).
// Перенесено из прежнего общего `SharedPasCore/ts/protocol.ts` без изменения кода.

export interface GnauralScheduleEntry {
  readonly startSec: number
  readonly endSec: number
  readonly durationSec: number
  readonly baseFreqStart: number
  readonly baseFreqEnd: number
  readonly beatFreqHalfStart: number
  readonly beatFreqHalfEnd: number
  readonly volLStart: number
  readonly volLEnd: number
  readonly volRStart: number
  readonly volREnd: number
  /** sam-voice SAM-D7: depth of the spatial modulation, degrees. Present ONLY at entries of a SAM voice —
   *  every other entry carries no such key, so schedules and journals without SAM keep every byte. */
  readonly samDepthStart?: number
  readonly samDepthEnd?: number
  /** noise-voice NV-D14: movement and width in percent, the speed of the movement in waves per minute. Present ONLY at
   *  entries of a «Шум» voice, by the same rule. */
  readonly noiseFlowStart?: number
  readonly noiseFlowEnd?: number
  readonly noiseFlowRateStart?: number
  readonly noiseFlowRateEnd?: number
  readonly noiseWidthStart?: number
  readonly noiseWidthEnd?: number
  /** undo-branch-merge BM-D2: editor-only point identity, present ONLY in undo-log snapshot
   *  payloads (id of this entry's START point; endPointId — of the LAST entry's end point).
   *  Never produced by the FPC parser or written to .gnaural; the server is content-agnostic. */
  readonly pointId?: string
  readonly endPointId?: string
  /** point-serial PS-D1 (owner 2026-08-07): the point's human-readable serial — unique within its
   *  voice, never reused. Rides EXACTLY like pointId/endPointId: snapshot/shadow payloads only,
   *  never the .gnaural file, unknown to the FPC parser. */
  readonly pointSerial?: number
  readonly endPointSerial?: number
}

export interface GnauralScheduleVoice {
  readonly id: number
  readonly type: string
  readonly typeIndex: number
  readonly description: string
  readonly hidden: boolean
  readonly muted: boolean
  readonly mono: boolean
  readonly color: string | null
  readonly audioFilePath: string
  /** noise-voice NV-D14: white | pink | brown, what the movement changes (loudness | brightness | both), whether each ear
   *  moves on its own (common | separate). Present ONLY at a «Шум» voice. */
  readonly noiseColor?: string
  readonly noiseFlowKind?: string
  readonly noiseFlowEars?: string
  readonly totalDurationSec: number
  readonly entryCount: number
  readonly entries: readonly GnauralScheduleEntry[]
  /** point-serial PS-D1: the voice's NEXT serial to mint — persisted so a deleted point's serial is
   *  not reused after a restart. Snapshot/shadow payloads only, like the entries' pointSerial. */
  readonly nextPointSerial?: number
}

export interface GnauralScheduleData {
  readonly title: string
  readonly author: string
  readonly description: string
  readonly totalTimeSec: number
  readonly loopCount: number
  readonly overallVolL: number
  readonly overallVolR: number
  readonly stereoSwap: boolean
  /** journal-first JF-D16: false = the schedule does NOT wrap, so the last entry is a terminal
   *  zero-duration one carrying the last point's values (a fade at the end becomes possible).
   *  ABSENT means cyclic — the dump emits the field only when it is off, so every schedule written
   *  before the flag existed dumps byte-identically and its signature does not move. */
  readonly cyclic?: boolean
  readonly voiceCount: number
  readonly voices: readonly GnauralScheduleVoice[]
}

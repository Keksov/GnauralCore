// GT9.1 (owner req. 42, GT-D21) — schedule "lint": detect potential problems in an open gnaural
// schedule so the editor can surface them (GT9.2 UI) and offer fixes (GT9.3). Pure TypeScript over
// the editable GTrackSchedule model (no Vue, no filesystem), so it is unit-testable and runs live.
//
// Rule set seeded by the d:/bin/Presets mass audit (58 of 63 presets defective):
//   end-click        a voice ends at non-zero volume with no fade -> truncation click at the end.
//   loop-click       loopCount > 1 and a voice's end volume != its start volume -> click each seam.
//   degenerate-tail  the last segment has ~zero duration (a flat tail that never plays).
//   zero-run         a run of >=2 consecutive zero-duration segments (machine-generated artifact).
//   extreme-value    non-finite / out-of-range (<0 or >1 vol, negative freq) / denormal values.
//   missing-audiofile  a pcm (audiofile) voice with an empty audioFilePath.
//   no-points        the voice has no points at all -> nothing to play (new-project NP-D7).
//   single-point     the voice has exactly one point -> a flat tone for the whole schedule (NP-D21).
//   clip-unloadable  the engine refuses to load a pcm voice's file (PCV-D7) — built by
//                    clipUnloadableDiagnostics from the async clip-summary store, NOT by lintSchedule.
// (XML-level checks — entrycount vs actual, on-disk file existence — need the raw XML / filesystem
//  and are handled outside this pure module.)

import type { GTrackPoint, GTrackPointField, GTrackSchedule, GTrackVoice } from './gtrack-model'
import { SAM_DEPTH_MAX, SAM_DEPTH_MIN, samDepthPart } from './sam-depth'

/** LP3.2: список правил нужен и в рантайме — санитайзеру скрытий и диалогу вариантов. */
export const GTRACK_LINT_RULES = [
  'end-click',
  'loop-click',
  'degenerate-tail',
  'zero-run',
  'extreme-value',
  'missing-audiofile',
  // new-project NP-D7 (owner п. 7): голос с 0 или 1 точкой стал законным состоянием модели, и оба
  // правила ниже существуют затем, чтобы он не был МОЛЧАЛИВЫМ. До NP1.1 каждое правило этого файла
  // просто пропускало такой голос (`if (pts.length === 0) return`, `pts.length >= 2`), и панель
  // «Проблемы расписания» показывала «Проблем не обнаружено» ровно для того голоса, которого в
  // звуке нет.
  'no-points',
  'single-point',
  // pcm-viz PCV2.2 (PCV-D7): движок отказал в загрузке файла PCM-голоса (по сводке клипа, PCV-D3).
  // Единственное правило, которого нет в `lintSchedule`: сводки приходят асинхронно, а линт синхронный,
  // поэтому его находки строит `clipUnloadableDiagnostics` — отдельным источником, по мере прихода сводок.
  'clip-unloadable',
] as const

export type GTrackLintRule = (typeof GTRACK_LINT_RULES)[number]

export function isGTrackLintRule(value: unknown): value is GTrackLintRule {
  return typeof value === 'string' && (GTRACK_LINT_RULES as readonly string[]).includes(value)
}

/** new-project NP-D7: 'info' joins the two — a voice too short to sound is a REPORT about the
 *  schedule, not a defect in it. The owner may legitimately keep an empty voice while building one
 *  (owner п. 7: «возможность вставки пустого голоса»), so it must not be dressed as an error. */
export type GTrackLintSeverity = 'error' | 'warning' | 'info'

export interface GTrackDiagnostic {
  readonly rule: GTrackLintRule
  readonly severity: GTrackLintSeverity
  readonly voiceId: number
  /** The point this diagnostic points at (for navigation), or null for a voice-level issue. */
  readonly pointIndex: number | null
  /** The time of that point (seconds), or null. */
  readonly timeSec: number | null
  /** English fallback/debug text (tests, logs). The UI renders messageKey via i18n instead. */
  readonly message: string
  /** GT10.1 (owner req. 43): i18n key (audio.lint_<rule>) + params for a localized message. */
  readonly messageKey: string
  readonly messageParams: Record<string, string | number>
}

export interface GTrackLintOptions {
  /** Max end volume treated as "silent enough" to not click. Default 0.01. */
  readonly endVolumeThreshold?: number
  /** Min volume delta across a loop seam that is treated as a click. Default 0.01. */
  readonly loopVolumeEpsilon?: number
  /** A segment shorter than this (seconds) counts as zero-duration. Default 0.005. */
  readonly zeroDurationEpsilon?: number
}

const DEFAULTS: Required<GTrackLintOptions> = {
  endVolumeThreshold: 0.01,
  loopVolumeEpsilon: 0.01,
  zeroDurationEpsilon: 0.005,
}

const PCM_TYPE_INDEX = 2 // GnauralSchedule TVoiceType: 2 = vtPCM (audiofile)
const DENORMAL_EPSILON = 1e-20 // 0 < |v| < this = an effectively-zero denormal (e.g. Penfold 4e-70)

function fmt(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
}

function isDenormal(v: number): boolean {
  return v !== 0 && Math.abs(v) < DENORMAL_EPSILON
}

/** Lint one voice, pushing any diagnostics into `out`. */
function lintVoice(voice: GTrackVoice, schedule: GTrackSchedule, opts: Required<GTrackLintOptions>, out: GTrackDiagnostic[]): void {
  const pts = voice.points
  const last = pts.length - 1
  const name = voice.description.trim() !== '' ? voice.description : `#${voice.id}`

  // missing-audiofile: a pcm voice with no source path.
  if (voice.typeIndex === PCM_TYPE_INDEX && voice.audioFilePath.trim() === '') {
    out.push({ rule: 'missing-audiofile', severity: 'warning', voiceId: voice.id, pointIndex: null, timeSec: null,
      message: `Voice "${name}" is an audiofile but has no source file.`,
      messageKey: 'audio.lint_missing_audiofile', messageParams: { name } })
  }

  // NP-D7: точки-то и нет. Дальше идти незачем — все остальные правила говорят о сегментах, — но и
  // промолчать нельзя: именно молчание делало пустой голос невидимым.
  if (pts.length === 0) {
    out.push({ rule: 'no-points', severity: 'info', voiceId: voice.id, pointIndex: null, timeSec: null,
      message: `Voice "${name}" has no points — it does not sound.`,
      messageKey: 'audio.lint_no_points', messageParams: { name } })
    return
  }

  // NP-D21: одна точка — это ровный тон на всё расписание: движок держит значения единственного
  // entry duration="0" до конца записи (NP-D19, замерено на движке). Отдельное правило, а не одно
  // на оба случая: последствия разные (пустой голос молчит), и скрываются они порознь (LP-D10).
  // Проверка стоит ДО extreme-value сознательно: у одноточечного голоса значения всё равно
  // проверяются ниже, а первым в списке должно стоять объяснение того, ЧТО слышно.
  if (pts.length === 1) {
    const only = pts[0]!
    out.push({ rule: 'single-point', severity: 'info', voiceId: voice.id, pointIndex: 0,
      timeSec: Number.isFinite(only.timeSec) ? only.timeSec : null,
      message: `Voice "${name}" has a single point — a flat tone for the whole schedule.`,
      messageKey: 'audio.lint_single_point', messageParams: { name } })
  }

  // extreme-value: scan every point for non-finite / out-of-range / denormal values.
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i]!
    const bad: string[] = []
    for (const [field, val] of [['baseFreq', p.baseFreq], ['beatFreqHalf', p.beatFreqHalf], ['volL', p.volL], ['volR', p.volR], ['timeSec', p.timeSec]] as const) {
      if (!Number.isFinite(val)) { bad.push(`${field}=${val}`); continue }
      if (isDenormal(val)) bad.push(`${field}=${val} (denormal)`)
    }
    if (p.volL < -1e-6 || p.volL > 1.0001) bad.push(`volL=${fmt(p.volL)} out of [0,1]`)
    if (p.volR < -1e-6 || p.volR > 1.0001) bad.push(`volR=${fmt(p.volR)} out of [0,1]`)
    // sam-voice SAM-D3: the engine clamps the depth to 0..180, so a value outside is not what is heard.
    if (p.samDepth !== undefined) {
      if (!Number.isFinite(p.samDepth)) bad.push(`samDepth=${p.samDepth}`)
      else if (p.samDepth < SAM_DEPTH_MIN || p.samDepth > SAM_DEPTH_MAX) bad.push(`samDepth=${fmt(p.samDepth)} out of [${SAM_DEPTH_MIN},${SAM_DEPTH_MAX}]`)
    }
    if (p.baseFreq < 0) bad.push(`baseFreq=${fmt(p.baseFreq)} < 0`)
    if (p.beatFreqHalf < 0) bad.push(`beatFreqHalf=${fmt(p.beatFreqHalf)} < 0`)
    if (bad.length > 0) {
      const hasNonFinite = bad.some((b) => b.includes('Infinity') || b.includes('NaN'))
      out.push({ rule: 'extreme-value', severity: hasNonFinite ? 'error' : 'warning', voiceId: voice.id,
        pointIndex: i, timeSec: Number.isFinite(p.timeSec) ? p.timeSec : null,
        message: `Voice "${name}" point ${i}: ${bad.join(', ')}.`,
        messageKey: 'audio.lint_extreme_value', messageParams: { name, index: i, details: bad.join(', ') } })
    }
  }

  // GT10.21/GT10.26 fix — Gnaural schedules are CIRCULAR: the last entry always ramps back to the
  // first (the "loop return"), so the dumped final model point MIRRORS point[0] and a trailing
  // zero-duration terminal node is structural, not a defect. Two consequences drive these rules:
  //   1. Evaluate end-of-audio on the EFFECTIVE end — the last point that terminates a real
  //      (non-zero-duration) segment, skipping the terminal anchor(s). Otherwise every well-formed
  //      file false-flags an end-click / degenerate tail it can NEVER clear (the anchor's value is
  //      point[0]'s, not independently editable: a fade-to-zero reverts on save->redump).
  //   2. effective-end == start means the voice is DESIGNED to loop (seamless when looped; the
  //      author's chosen return level single-pass). Flag only a seam MISMATCH (end != start), which
  //      clicks at every loop seam and, single-pass, truncates. end == start is never a click.
  const looped = schedule.loopCount !== 1
  const eIdx = effectiveEndIndex(pts, opts.zeroDurationEpsilon)
  const endP = pts[eIdx]!
  const startP = pts[0]!
  const trailingZeros = last - eIdx // the structural loop-return anchor contributes exactly 1
  const seamAligned =
    Math.abs(startP.volL - endP.volL) <= opts.loopVolumeEpsilon &&
    Math.abs(startP.volR - endP.volR) <= opts.loopVolumeEpsilon

  // end-click (single pass): the effective end is loud AND does not return to the start level.
  const endVol = Math.max(endP.volL, endP.volR)
  if (!looped && endVol > opts.endVolumeThreshold && !seamAligned) {
    out.push({ rule: 'end-click', severity: 'warning', voiceId: voice.id, pointIndex: eIdx, timeSec: endP.timeSec,
      message: `Voice "${name}" ends at volume ${fmt(endVol)} (no fade to zero) — likely a click at the end.`,
      messageKey: 'audio.lint_end_click', messageParams: { name, vol: fmt(endVol) } })
  }

  // loop-click: a looped voice whose effective end != start clicks at every seam.
  if (looped && pts.length >= 2 && !seamAligned) {
    out.push({ rule: 'loop-click', severity: 'warning', voiceId: voice.id, pointIndex: eIdx, timeSec: endP.timeSec,
      message: `Voice "${name}" loops ${schedule.loopCount}x but end volume (${fmt(endP.volL)}/${fmt(endP.volR)}) != start (${fmt(startP.volL)}/${fmt(startP.volR)}) — click at each loop seam.`,
      messageKey: 'audio.lint_loop_click', messageParams: { name, loops: schedule.loopCount, endVol: `${fmt(endP.volL)}/${fmt(endP.volR)}`, startVol: `${fmt(startP.volL)}/${fmt(startP.volR)}` } })
  }

  // degenerate-tail: a GENUINELY collapsed tail — the voice has no real segment at all (eIdx === 0),
  // or MORE than the single structural loop-return anchor (>= 2 trailing zero-duration segments).
  // A lone terminal anchor after a healthy segment is normal Gnaural structure and is not flagged.
  if (pts.length >= 2 && (eIdx === 0 || trailingZeros >= 2)) {
    const tailDur = pts[last]!.timeSec - endP.timeSec
    out.push({ rule: 'degenerate-tail', severity: 'warning', voiceId: voice.id, pointIndex: last, timeSec: pts[last]!.timeSec,
      message: `Voice "${name}" ends with a ~zero-duration tail (${fmt(tailDur)}s) — the flat tail never plays.`,
      messageKey: 'audio.lint_degenerate_tail', messageParams: { name, dur: fmt(tailDur) } })
  }

  // zero-run: a run of >=2 consecutive zero-duration segments anywhere.
  let runStart = -1
  for (let i = 1; i < pts.length; i += 1) {
    const zero = pts[i]!.timeSec - pts[i - 1]!.timeSec < opts.zeroDurationEpsilon
    if (zero && runStart < 0) runStart = i - 1
    if ((!zero || i === pts.length - 1) && runStart >= 0) {
      const runEnd = zero ? i : i - 1
      if (runEnd - runStart >= 2) {
        out.push({ rule: 'zero-run', severity: 'warning', voiceId: voice.id, pointIndex: runStart,
          timeSec: pts[runStart]!.timeSec,
          message: `Voice "${name}" has ${runEnd - runStart} consecutive zero-duration segments near point ${runStart}.`,
          messageKey: 'audio.lint_zero_run', messageParams: { name, count: runEnd - runStart, index: runStart } })
      }
      runStart = -1
    }
  }
}

// ---------------------------------------------------------------------------
// GT9.3/GT10.26 auto-fixes — PURE functions over the model (bun-testable; the Vue composable
// delegates here). Each is one undo unit and returns false only when genuinely impossible.
// ---------------------------------------------------------------------------

export const END_FADE_SEC = 0.1
const MIN_TAIL_SEC = 0.02

/**
 * ЭФФЕКТИВНЫЙ конец голоса — последняя точка, замыкающая настоящий (ненулевой) сегмент.
 *
 * Один источник истины для правила и для фиксов шва. LP3.1: они разошлись, и это стоило целого
 * класса «исправил, а не исправилось»: правило судит о шве по этой точке (GT10.21 — расписание
 * циклическое, за ней стоят структурные терминалы, зеркалящие point[0]), а applyLoopClickFix писал
 * в ПОСЛЕДНЮЮ точку. На «Manatee's digress» из DrivingTriplets (46 точек, эффективный конец 42)
 * это была запись 0.72 поверх 0.72 — модель грязнилась, кнопка рапортовала «Исправлено», а
 * диагностика оставалась на месте. Замерено 2026-09-05 на настоящем пресете.
 */
function effectiveEndIndex(points: readonly GTrackPoint[], zeroDurationEpsilon: number): number {
  let i = points.length - 1
  while (i >= 1 && points[i]!.timeSec - points[i - 1]!.timeSec < zeroDurationEpsilon) i -= 1
  return i
}

/**
 * The minimal model surface the fixes need. Structural (not the GTrackModel class) because a Vue
 * ref unwraps class instances to a structural type that drops private members — a nominal
 * GTrackModel parameter would reject `model.value` at the call site.
 */
export interface GTrackFixTarget {
  isVoiceEditable(voiceId: number): boolean
  readonly schedule: GTrackSchedule
  edit(mutator: () => void, kind?: string): void
  insertPoint(voiceId: number, timeSec: number): number
  setPointFields(voiceId: number, index: number, patch: Partial<Record<GTrackPointField, number>>): void
  /** LP2.1 (LP-D7): нужен схлопыванию кластера. У модели метод есть с самого начала — просто не
   *  был объявлен здесь, потому что первым двум фиксам удалять было нечего. */
  removePoint(voiceId: number, index: number): void
}

/**
 * Fade a voice to silence at its very end (fixes 'end-click'), duration preserved.
 *  - long tail (> fade+0.01): insert a fade-start point 0.1s before the end, zero the last point;
 *  - short tail (>= 0.02): zero the last point — the fade IS the tail;
 *  - degenerate tail/cluster (< 0.02): walk back to the last REAL segment, borrow the fade from it
 *    and zero every point after (the bulk click-fix script's proven borrow).
 */
export function applyEndClickFix(m: GTrackFixTarget, voiceId: number): boolean {
  if (!m.isVoiceEditable(voiceId)) return false
  const voice = m.schedule.voices.find((v) => v.id === voiceId)
  if (voice === undefined || voice.points.length < 2) return false
  const pts = voice.points
  let r = pts.length - 1
  while (r >= 1 && pts[r]!.timeSec - pts[r - 1]!.timeSec < MIN_TAIL_SEC) r -= 1
  if (r === 0) return false // the whole voice is degenerate — nothing to fade over
  const segEnd = pts[r]!.timeSec
  const segDur = segEnd - pts[r - 1]!.timeSec
  try {
    m.edit(() => {
      let zeroFrom = r
      if (segDur > END_FADE_SEC + 0.01) {
        zeroFrom = m.insertPoint(voiceId, segEnd - END_FADE_SEC) + 1
      }
      const v = m.schedule.voices.find((x) => x.id === voiceId)
      if (v === undefined) throw new Error('gtrack: voice vanished during fix')
      for (let i = zeroFrom; i < v.points.length; i += 1) {
        m.setPointFields(voiceId, i, { volL: 0, volR: 0 })
      }
    }, 'lint-fix')
  } catch {
    return false
  }
  return true
}

/**
 * Выровнять шов цикла, подтянув КОНЕЦ к началу (чинит 'loop-click'): громкость эффективного конца
 * := громкость первой точки.
 *
 * LP3.1: пишем в effectiveEndIndex, а не в последнюю точку. Прежняя версия правила не удовлетворяла
 * (см. комментарий у помощника): на голосе со структурными терминалами она писала значение point[0]
 * поверх зеркала point[0] и не меняла ничего, кроме флага «грязная модель».
 */
export function applyLoopClickFix(m: GTrackFixTarget, voiceId: number, options: GTrackLintOptions = {}): boolean {
  if (!m.isVoiceEditable(voiceId)) return false
  const voice = m.schedule.voices.find((v) => v.id === voiceId)
  if (voice === undefined || voice.points.length < 2) return false
  const first = voice.points[0]!
  const eIdx = effectiveEndIndex(voice.points, options.zeroDurationEpsilon ?? DEFAULTS.zeroDurationEpsilon)
  if (eIdx === 0) return false // весь голос вырожден — шов выравнивать не на чем
  try {
    m.edit(() => m.setPointFields(voiceId, eIdx, { volL: first.volL, volR: first.volR }), 'lint-fix')
  } catch {
    return false
  }
  return true
}

/**
 * LP3.1 (LP-D8, бывший BK5-б) — зеркальный вариант того же шва: подтянуть НАЧАЛО к концу.
 * Первая точка получает громкость эффективного конца. Время и частоты не трогаются: спор идёт
 * только о громкости на стыке, а какой из двух уровней «правильный» — знает автор пресета, поэтому
 * оба направления предлагаются ему на выбор, а не решаются за него.
 */
export function applyLoopClickFixReverse(m: GTrackFixTarget, voiceId: number, options: GTrackLintOptions = {}): boolean {
  if (!m.isVoiceEditable(voiceId)) return false
  const voice = m.schedule.voices.find((v) => v.id === voiceId)
  if (voice === undefined || voice.points.length < 2) return false
  const eIdx = effectiveEndIndex(voice.points, options.zeroDurationEpsilon ?? DEFAULTS.zeroDurationEpsilon)
  if (eIdx === 0) return false
  const end = voice.points[eIdx]!
  try {
    m.edit(() => m.setPointFields(voiceId, 0, { volL: end.volL, volR: end.volR }), 'lint-fix')
  } catch {
    return false
  }
  return true
}

/**
 * LP2.1 (lint-problems-panel, LP-D7; бывший пункт бэклога BK4) — схлопнуть кластер «нулевых»
 * сегментов в ОДНУ точку (чинит 'zero-run').
 *
 * Что значит «нулевой». Не дубликат: в реальном пресете (Manatee's digress из DrivingTriplets)
 * это четыре РАЗНЫЕ точки с разным биением (58.9 → 39.3 → 29.5 → 24.5 Гц), уложенные в 8.5 мс.
 * Слышимого содержания в них нет, но значения у них разные, поэтому вопрос «чьи значения
 * выживают» решается явно: владелец (2026-09-05) выбрал ВРЕМЯ первой точки и ЗНАЧЕНИЯ последней —
 * то есть то, что реально звучит сразу после кластера. Времена соседей не двигаются, поэтому
 * длительность голоса сохраняется.
 *
 * Кластер пересчитывается ЗДЕСЬ, от pointIndex по текущему расписанию, а не берётся из параметров
 * сообщения: диагностики живут до следующего релинта, и доверять их числам после чужой правки
 * нельзя. Отказ (false): голос неправим; под указанным индексом кластера нет (< 2 нулевых
 * сегментов); кластер упирается в КОНЕЦ голоса — там распоряжаются end-click / degenerate-tail, а
 * последняя точка при cyclic вообще структурная (JF-D16/GT10.21), её трогать нельзя.
 */
export function applyZeroRunFix(m: GTrackFixTarget, voiceId: number, pointIndex: number, options: GTrackLintOptions = {}): boolean {
  if (!m.isVoiceEditable(voiceId)) return false
  const voice = m.schedule.voices.find((v) => v.id === voiceId)
  if (voice === undefined) return false
  const pts = voice.points
  if (pointIndex < 0 || pointIndex >= pts.length - 1) return false
  const eps = options.zeroDurationEpsilon ?? DEFAULTS.zeroDurationEpsilon
  let runEnd = pointIndex
  while (runEnd + 1 < pts.length && pts[runEnd + 1]!.timeSec - pts[runEnd]!.timeSec < eps) runEnd += 1
  // Тот же порог, что у правила: кластером считается ДВА и больше нулевых сегмента.
  if (runEnd - pointIndex < 2) return false
  if (runEnd === pts.length - 1) return false
  const survivor = pts[runEnd]!
  try {
    m.edit(() => {
      m.setPointFields(voiceId, pointIndex, {
        baseFreq: survivor.baseFreq,
        beatFreqHalf: survivor.beatFreqHalf,
        volL: survivor.volL,
        volR: survivor.volR,
        ...samDepthPart(survivor.samDepth),
      })
      // С конца к началу: удаление с головы сдвинуло бы ещё не удалённые индексы.
      for (let i = runEnd; i > pointIndex; i -= 1) m.removePoint(voiceId, i)
    }, 'lint-fix')
  } catch {
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// LP3.1 (LP-D10/LP-D11) — скрытые диагностики. Линт о них НЕ знает: правила остаются чистой
// функцией от расписания, а «эту проблему больше не показывать» — решение пользователя про
// конкретный файл, живущее в секции проекта. Здесь только вычитание.
// ---------------------------------------------------------------------------

/** Скрытие адресуется ГОЛОСОМ и ПРАВИЛОМ, а не точкой: индексы точек плавают на каждой правке. */
export interface GTrackLintIgnore {
  readonly voiceId: number
  readonly rule: GTrackLintRule
}

export function isDiagnosticIgnored(d: GTrackDiagnostic, ignores: readonly GTrackLintIgnore[]): boolean {
  return ignores.some((i) => i.voiceId === d.voiceId && i.rule === d.rule)
}

/** Диагностики за вычетом скрытых. Пустой список скрытий — тождество (тот же массив не гарантируется). */
export function filterIgnored(
  diags: readonly GTrackDiagnostic[],
  ignores: readonly GTrackLintIgnore[],
): GTrackDiagnostic[] {
  if (ignores.length === 0) return [...diags]
  return diags.filter((d) => !isDiagnosticIgnored(d, ignores))
}

/** NP-D7: порядок серьёзности как ЧИСЛО. Прежний компаратор был двоичным («error или нет») и с
 *  появлением третьего уровня начал врать: пара warning/info давала 1 в обе стороны, то есть
 *  «warning после info» и «info после warning» одновременно — несогласованный компаратор, от
 *  которого результат зависит уже от порядка сравнений внутри sort. */
const SEVERITY_ORDER: Readonly<Record<GTrackLintSeverity, number>> = { error: 0, warning: 1, info: 2 }

/** Run all lint rules over a schedule, returning diagnostics (errors first, then by voice). */
export function lintSchedule(schedule: GTrackSchedule, options: GTrackLintOptions = {}): GTrackDiagnostic[] {
  const opts = { ...DEFAULTS, ...options }
  const out: GTrackDiagnostic[] = []
  for (const voice of schedule.voices) lintVoice(voice, schedule, opts, out)
  // errors before warnings before info; stable otherwise (voice order preserved).
  return out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
}

// ---------------------------------------------------------------------------
// pcm-viz PCV2.2 (PCV-D7, owner п. 5) — «движок не загрузит файл» как диагностика.
//
// В панель «Проблемы» идёт ТОЛЬКО это: обрезки клипов (их десятки на настоящем проекте) остаются рваным
// краем на графике. Правило не живёт в `lintSchedule`: ответ приходит из стора сводок асинхронно, а
// синхронный линт от стора не зависит и не должен перезапускаться при каждом приходе сводки. Источник
// строится отдельно, читает записи стора и НИКОГДА не просит их (сводки просят дорожки, которые рисуют
// клипы, PCV-D14).
// ---------------------------------------------------------------------------

/** Что правилу нужно от записи стора сводок (ClipSummaryEntry совместима структурно, без импорта стора). */
export interface ClipEntryLike {
  readonly state: string
  readonly reason?: string
}

/** Что правилу нужно от голоса. */
export type ClipLintVoice = Pick<GTrackVoice, 'id' | 'description' | 'typeIndex' | 'audioFilePath'>

/**
 * `clip-unloadable` (error): по одной находке на PCM-голос, чей файл движок отказался загрузить
 * (`refused`). `loading`/`failed`/`ready`/нет записи — тишина: «не знаем» не повод для ошибки. Пустой путь —
 * дело `missing-audiofile`, не этого правила.
 */
export function clipUnloadableDiagnostics(
  voices: readonly ClipLintVoice[],
  entryOf: (path: string) => ClipEntryLike | undefined,
): GTrackDiagnostic[] {
  const out: GTrackDiagnostic[] = []
  for (const voice of voices) {
    if (voice.typeIndex !== PCM_TYPE_INDEX || voice.audioFilePath.trim() === '') continue
    const entry = entryOf(voice.audioFilePath)
    if (entry === undefined || entry.state !== 'refused') continue
    const name = voice.description.trim() !== '' ? voice.description : `#${voice.id}`
    const reason = entry.reason ?? ''
    out.push({ rule: 'clip-unloadable', severity: 'error', voiceId: voice.id, pointIndex: null, timeSec: null,
      message: `Voice "${name}": the engine will not load the audio file — ${reason}.`,
      messageKey: 'audio.lint_clip_unloadable', messageParams: { name, reason } })
  }
  return out
}

/** Синхронные находки + находки стора сводок: ошибки раньше предупреждений, внутри уровня порядок источников. */
export function mergeDiagnostics(
  sync: readonly GTrackDiagnostic[],
  extra: readonly GTrackDiagnostic[],
): GTrackDiagnostic[] {
  if (extra.length === 0) return [...sync]
  return [...sync, ...extra].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
}

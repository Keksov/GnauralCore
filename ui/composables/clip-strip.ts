// pcm-viz PCV2.9 (PCV-D15, «Полоса клипов») — ЧИСТАЯ ЧАСТЬ полосы клипов над стеком графиков дорожки.
//
// Полоса — по строке на каждый PCM-голос дорожки, в любом режиме; в строке блоки клипов, как в режиме «Клипы»
// (рисует ClipStripView.vue тем же кодом, pcm-clip-draw.ts), без кривой. Здесь — что решается без холста:
//   * какие голоса получают строку и какого цвета (индекс цвета — место голоса в ПОЛНОМ списке дорожки, как у
//     кривых GTrackView: цвет голоса не зависит от того, что рядом есть тональный голос);
//   * высота строки — из высоты строки текста подписи, а не подбирается (owner PCV-D15);
//   * раскладка строк и попадание «пиксель → строка → запуск».
//
// ВЫСОТА СТРОКИ. Строка несёт подпись (имя файла; с PCV-D23 — в левом поле оси, не на блоке) с отступом CLIP_LABEL_PAD_PX; строка ровно
// такая, чтобы подпись помещалась с отступом сверху и снизу: высота строки текста + 2 отступа. Высоту строки
// текста меряет холст (`fontBoundingBoxAscent + fontBoundingBoxDescent` того же шрифта, что у подписи) — сюда
// она приходит числом, поэтому функция не знает ни шрифта, ни холста.
import type { ClipSummaryEntry } from './clip-summary-store'
import type { GTrackVoice } from './gtrack-model'
import { clipShapeOf, pcmCapsuleHitAt, pcmHatchHitAt } from './pcm-clip-capsules'
import { pcmClipLaunches, type PcmClipPoint } from './pcm-clip-events'
import { pcmTimbreColor, type PcmTimbreScale } from './pcm-timbre'
import { PCM_TYPE_INDEX } from './voice-types'

/** Голос дорожки, получивший строку полосы, и его место в полном списке дорожки (индекс цвета). */
export interface ClipStripVoice<V extends Pick<GTrackVoice, 'typeIndex'> = GTrackVoice> {
  readonly voice: V
  readonly colorIndex: number
}

/** PCM-голоса дорожки в порядке дорожки — по строке на каждый (голос без файла тоже: строка пуста, но она есть). */
export function clipStripVoices<V extends Pick<GTrackVoice, 'typeIndex'>>(aVoices: readonly V[]): ClipStripVoice<V>[] {
  const out: ClipStripVoice<V>[] = []
  aVoices.forEach((voice, colorIndex) => {
    if (voice.typeIndex === PCM_TYPE_INDEX) out.push({ voice, colorIndex })
  })
  return out
}

/** Что холст знает о размерах текста (`TextMetrics`): поля, которых нет в браузере, — undefined. */
export interface ClipTextMetrics {
  readonly fontBoundingBoxAscent?: number
  readonly fontBoundingBoxDescent?: number
  readonly actualBoundingBoxAscent?: number
  readonly actualBoundingBoxDescent?: number
}

/**
 * Высота строки текста подписи, px: ящик ШРИФТА (`fontBoundingBox…`) — он не зависит от букв образца; нет его —
 * ящик самого образца; нет и его — кегль из строки шрифта (`aFontPx`, «10px sans-serif» → 10). Ничего не подбирается:
 * каждый шаг — то, что холст или сама подпись говорят о себе.
 */
export function clipTextHeightPx(aMetrics: ClipTextMetrics, aFontPx: number): number {
  const font = (aMetrics.fontBoundingBoxAscent ?? NaN) + (aMetrics.fontBoundingBoxDescent ?? NaN)
  if (Number.isFinite(font) && font > 0) return font
  const actual = (aMetrics.actualBoundingBoxAscent ?? NaN) + (aMetrics.actualBoundingBoxDescent ?? NaN)
  if (Number.isFinite(actual) && actual > 0) return actual
  return aFontPx
}

/** Высота строки: высота строки текста подписи + отступ сверху и снизу, целым числом пикселей. */
export function clipRowHeightPx(aTextHeightPx: number, aPadPx: number): number {
  return Math.ceil(aTextHeightPx + 2 * aPadPx)
}

export interface ClipStripRow {
  readonly index: number
  /** Верх строки и её высота в CSS-пикселях холста полосы. */
  readonly top: number
  readonly height: number
}

/** Строки одна под другой от верхнего края; пустой список — полосы нет. */
export function clipStripRows(aRowCount: number, aRowHeightPx: number): ClipStripRow[] {
  const out: ClipStripRow[] = []
  for (let i = 0; i < aRowCount; i += 1) out.push({ index: i, top: i * aRowHeightPx, height: aRowHeightPx })
  return out
}

/** Полная высота полосы: строки без зазоров, полоса без строк — нулевой высоты. */
export function clipStripHeightPx(aRowCount: number, aRowHeightPx: number): number {
  return Math.max(0, aRowCount) * aRowHeightPx
}

/** Строка, в которую попадает y (CSS-пиксели холста полосы), или null. */
export function clipStripRowAt(aRows: readonly ClipStripRow[], aY: number): ClipStripRow | null {
  return aRows.find((r) => aY >= r.top && aY < r.top + r.height) ?? null
}

/**
 * Цвет заливки блока клипа (PCV-D8): тембр клипа в шкале проекта; нет шкалы или сводка не готова — цвет
 * голоса. Один на полосу клипов и на партитуру (PCV3.2): «цвет значит одно во всех видах».
 */
export function clipFillColor(aScale: PcmTimbreScale | null, aEntry: ClipSummaryEntry | undefined, aVoiceColor: string): string {
  if (aScale === null || aEntry?.state !== 'ready') return aVoiceColor
  return pcmTimbreColor(aScale, aEntry.summary.centroidHz ?? null)
}

/** Запуск клипа под курсором строки: точка голоса и отказан ли файл (штриховка). */
export interface ClipStripHit {
  readonly pointIndex: number
  readonly refused: boolean
}

/**
 * Запуск голоса, чей блок (сводка готова) или штрихованный отрезок (файл отказан) лежит в момент `aSec`, или null.
 * Блок — во всю высоту строки, поэтому по вертикали выбирать нечего: строка уже выбрана, значение оси — любое
 * внутри 0..1. Чистое решение поверх модели запусков — как у `clipHitAtPixel` в GTrackView, но без оси значений.
 */
export function clipStripHitAt(
  aPoints: readonly PcmClipPoint[],
  aEntry: ClipSummaryEntry | undefined,
  aSec: number,
  aEndCapSec: number,
): ClipStripHit | null {
  if (aPoints.length === 0) return null
  if (aEntry?.state === 'ready') {
    const hit = pcmCapsuleHitAt(pcmClipLaunches(aPoints, clipShapeOf(aEntry.summary).durationSec), aSec, 0.5, true)
    return hit === null ? null : { pointIndex: hit.pointIndex, refused: false }
  }
  if (aEntry?.state === 'refused') {
    const hit = pcmHatchHitAt(pcmClipLaunches(aPoints, Infinity), aSec, 0.5, aEndCapSec, true)
    return hit === null ? null : { pointIndex: hit.pointIndex, refused: true }
  }
  return null
}

// pcm-viz PCV3.10 (PCV-D23, владелец пп. 21–22) — ИМЕНА ФАЙЛОВ КЛИПОВ В ЛЕВОМ ПОЛЕ ОСИ, чистая часть.
//
// Имя файла больше не пишется на блоке клипа: оно стоит слева от оси Y — в поле строки своего голоса («Полоса
// клипов», «Партитура») или столбиком вместо средней подписи громкости (режим «Клипы»). Поле общее у всех графиков
// (GTRACK_AXIS_MARGIN) и узкое, поэтому имя, которое не влезает, обрезается с «…», а полное показывает подсказка
// при наведении на обрезанное имя. Не влезают по высоте все имена дорожки — последняя строка «+N», и в её
// подсказке все непоказанные имена.
//
// Здесь — что решается без холста: обрезка по ширине (ширину текста меряет холст, сюда она приходит функцией),
// раскладка строк и попадание указателя в имя. Рисуют и спрашивают попадание GTrackView, ClipStripView и
// OverallScoreView — по одной раскладке, поэтому нарисованное и «наводимое» не расходятся.

/** Промежуток между правым краем имени и осью — тот же, что у подписей значений оси (GTrackView drawAxes). */
export const CLIP_NAME_GAP_PX = 5

/** Многоточие обрезанного имени. */
export const CLIP_NAME_ELLIPSIS = '…'

export interface FittedClipName {
  readonly text: string
  readonly truncated: boolean
}

/**
 * Имя в ширину `aMaxW`: целиком, если влезает; иначе самый длинный префикс + «…», который влезает (одно «…», если
 * не влезает ни одна буква). Ширину текста считает `aMeasure` — холст того шрифта, которым имя будет нарисовано.
 */
export function fitClipName(aFull: string, aMaxW: number, aMeasure: (aText: string) => number): FittedClipName {
  if (aMeasure(aFull) <= aMaxW) return { text: aFull, truncated: false }
  // Ширина префикса растёт с его длиной — ищем делением пополам самый длинный, что влезает вместе с «…».
  let lo = 0
  let hi = aFull.length - 1
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (aMeasure(aFull.slice(0, mid) + CLIP_NAME_ELLIPSIS) <= aMaxW) lo = mid
    else hi = mid - 1
  }
  return { text: aFull.slice(0, lo) + CLIP_NAME_ELLIPSIS, truncated: true }
}

/** Одна строка имени в левом поле: что написано, где (по вертикали), чьё и что показывает подсказка. */
export interface ClipNameLabel {
  readonly text: string
  /** Голос строки; null — строка «+N». */
  readonly voiceId: number | null
  /** Индекс цвета голоса (как у его кривой/блоков); у «+N» — null. */
  readonly colorIndex: number | null
  readonly top: number
  readonly bottom: number
  /** Строки подсказки при наведении: полное имя обрезанного, все непоказанные имена у «+N»; null — подсказки нет. */
  readonly tooltip: readonly string[] | null
}

/** Голос, чьё имя ставится в поле: полное имя файла и индекс цвета. */
export interface ClipNameSource {
  readonly voiceId: number
  readonly colorIndex: number
  readonly name: string
}

function labelOf(aSrc: ClipNameSource, aTop: number, aBottom: number, aMaxW: number, aMeasure: (aText: string) => number): ClipNameLabel {
  const fit = fitClipName(aSrc.name, aMaxW, aMeasure)
  return {
    text: fit.text, voiceId: aSrc.voiceId, colorIndex: aSrc.colorIndex, top: aTop, bottom: aBottom,
    tooltip: fit.truncated ? [aSrc.name] : null,
  }
}

/** «Полоса клипов» и «Партитура»: имя в поле своей строки — строка имени и есть строка голоса. */
export function rowClipNameLabels(
  aRows: readonly { readonly index: number; readonly top: number; readonly height: number }[],
  aSources: readonly ClipNameSource[],
  aMaxW: number,
  aMeasure: (aText: string) => number,
): ClipNameLabel[] {
  const out: ClipNameLabel[] = []
  for (const row of aRows) {
    const src = aSources[row.index]
    if (src !== undefined) out.push(labelOf(src, row.top, row.top + row.height, aMaxW, aMeasure))
  }
  return out
}

/**
 * Режим «Клипы»: имена столбиком по центру зоны [aZoneTop, aZoneBottom) — между верхней и нижней подписями
 * громкости — по строке высотой `aLineH`. Влезают все — все; не влезают — первые (вместимость − 1) и строка «+N»
 * с непоказанными именами в подсказке; в зону не влезает ни одной строки — ничего.
 */
export function clipLaneNameColumn(
  aSources: readonly ClipNameSource[],
  aZoneTop: number,
  aZoneBottom: number,
  aLineH: number,
  aMaxW: number,
  aMeasure: (aText: string) => number,
): ClipNameLabel[] {
  if (aSources.length === 0 || !(aLineH > 0)) return []
  const capacity = Math.floor((aZoneBottom - aZoneTop) / aLineH)
  if (capacity < 1) return []
  const overflow = aSources.length > capacity
  const shown = overflow ? aSources.slice(0, capacity - 1) : aSources
  const lines = shown.length + (overflow ? 1 : 0)
  const start = (aZoneTop + aZoneBottom) / 2 - (lines * aLineH) / 2
  const out = shown.map((src, i) => labelOf(src, start + i * aLineH, start + (i + 1) * aLineH, aMaxW, aMeasure))
  if (overflow) {
    const hidden = aSources.slice(shown.length)
    const top = start + shown.length * aLineH
    out.push({
      text: fitClipName(`+${hidden.length}`, aMaxW, aMeasure).text, voiceId: null, colorIndex: null,
      top, bottom: top + aLineH, tooltip: hidden.map((s) => s.name),
    })
  }
  return out
}

/** Строка имени под указателем: x в левом поле [0, aFieldRight), y в строке; null — мимо имён. */
export function clipNameLabelAt(aLabels: readonly ClipNameLabel[], aX: number, aY: number, aFieldRight: number): ClipNameLabel | null {
  if (!(aX >= 0 && aX < aFieldRight)) return null
  return aLabels.find((l) => aY >= l.top && aY < l.bottom) ?? null
}

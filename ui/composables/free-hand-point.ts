// new-project NP6.2 (NP-D14, требование владельца п.4 и п.12: «Добавлять точки на график можно в
// режиме Free Hand … одиночный клик = новая точка») — ЧИСТОЕ ПРАВИЛО режима: во что превращается
// одиночный клик по площади графика.
//
// Вопросов у жеста ровно два, и оба решаются здесь, без Vue, без модели и без канвы:
//
//   1. ПО КАКОЙ КРИВОЙ кликнули (`pickFreeHandTarget`). NP-D14: «цель — кривая под курсором, иначе
//      кривая единственного/первого голоса дорожки». Пиксели считает компонент — он один знает
//      геометрию канвы, — а ВЫБОР по посчитанным расстояниям стоит здесь: это и есть правило.
//
//   2. ЧТО С НЕЙ СДЕЛАТЬ (`planFreeHandPoint`). NP-D14: «время внутри сегмента → insertPoint …,
//      правее последней/в пустой → appendPoint, левее первой → отказ». Три исхода названы решением,
//      четвёртый — «в этом месте точка уже есть» — вынужден форматом: `insertPoint` требует время
//      СТРОГО внутри сегмента, а `appendPoint` — строго правее последней, так что время, в точности
//      равное времени существующей точки, не берёт ни та, ни другая. Он достижим не теоретически:
//      клик по самому левому пикселю графика при окне, начинающемся с нуля, даёт ровно `0` —
//      время первой точки любого голоса (первая точка в .gnaural стоит в нуле по построению).
//
// ЗНАЧЕНИЕ точки правилом НЕ решается: `insertPoint` уже умеет принять его третьим параметром
// (`Partial<GTrackPointValues>`, заведён NP1.1 ровно под этот шаг), а перевод «значение оси режима →
// поля точки» — это `valuePatchForMode` из gtrack-render, единственный в программе. Здесь только
// `curvePointAt`, которая отвечает, ОТ ЧЕГО этот перевод считать.
import { newPointId, type GTrackPoint } from './gtrack-model'

/**
 * Точка КРИВОЙ голоса в момент `timeSec` — то, что нарисовано на экране, а не то, что лежит в
 * наборе. Внутри отрезка — линейная интерполяция соседей (та же, какую делает `insertPoint`); за
 * пределами набора кривая ПЛОСКАЯ, то есть повторяет крайнюю точку. Плоские хвосты и есть «без
 * ограничения `[first,last]`» из NP-D14: попадание в кривую обязано отвечать и правее последней
 * точки (там жест добавляет точку в конец), и левее первой (там он отказывает) — иначе отказ
 * выродился бы в молчание.
 *
 * `null` — у голоса нет ни одной точки: кривой нет, интерполировать нечего, и значения новой точки
 * придут из умолчаний Настроек (NP-D16), а не отсюда.
 *
 * Возвращается ПОЛНАЯ точка, а не четвёрка значений, потому что оба потребителя (`pointValue` для
 * попадания и `valuePatchForMode` для перевода значения) принимают точку. В модель этот объект не
 * попадает никогда: точку туда кладут `insertPoint`/`appendPoint`, минтя и `id`, и `serial` сами
 * (BM-D2/PS-D2). Свежий `id` — чтобы случайно утёкший объект нельзя было принять за существующую
 * точку; `serial` не копируется по той же причине.
 */
export function curvePointAt(
  aPoints: readonly GTrackPoint[],
  aTimeSec: number,
): GTrackPoint | null {
  const count = aPoints.length
  if (count === 0) return null
  const at = (aPoint: GTrackPoint): GTrackPoint => ({
    id: newPointId(),
    timeSec: aTimeSec,
    baseFreq: aPoint.baseFreq,
    beatFreqHalf: aPoint.beatFreqHalf,
    volL: aPoint.volL,
    volR: aPoint.volR,
  })
  const first = aPoints[0]!
  if (aTimeSec <= first.timeSec) return at(first)
  const last = aPoints[count - 1]!
  if (aTimeSec >= last.timeSec) return at(last)
  for (let i = 0; i < count - 1; i += 1) {
    const a = aPoints[i]!
    const b = aPoints[i + 1]!
    if (aTimeSec < a.timeSec || aTimeSec > b.timeSec) continue
    const span = b.timeSec - a.timeSec
    const f = span > 0 ? (aTimeSec - a.timeSec) / span : 0
    const lerp = (x: number, y: number): number => x + f * (y - x)
    return {
      id: newPointId(),
      timeSec: aTimeSec,
      baseFreq: lerp(a.baseFreq, b.baseFreq),
      beatFreqHalf: lerp(a.beatFreqHalf, b.beatFreqHalf),
      volL: lerp(a.volL, b.volL),
      volR: lerp(a.volR, b.volR),
    }
  }
  // Недостижимо при упорядоченных по времени точках (модель держит их отсортированными), но
  // «вернуть что-нибудь» здесь было бы хуже отказа: пусть жест промолчит, а не нарисует наугад.
  return null
}

/** Один голос дорожки глазами правила выбора: его id и экранная ордината его кривой под курсором
 *  (`null` — кривой нет: у голоса нет точек). Пиксели считает компонент, выбирает — правило. */
export interface FreeHandCandidate {
  readonly voiceId: number
  readonly y: number | null
}

/**
 * NP-D14, первая половина правила: «цель — кривая под курсором, ИНАЧЕ кривая единственного/первого
 * голоса дорожки». Побеждает ближайшая по вертикали кривая в пределах `aHitPx`; при равенстве —
 * ПЕРВАЯ в порядке голосов дорожки (строгое `<`), чтобы у одного и того же клика не было двух
 * ответов в зависимости от порядка перебора.
 *
 * Запасной ответ — первый голос дорожки — не «на всякий случай»: клик по пустому месту полосы это в
 * режиме нормальный жест (владелец рисует новую точку далеко от нынешней кривой), и без запасного
 * ответа он молча не делал бы ничего.
 */
export function pickFreeHandTarget(
  aCandidates: readonly FreeHandCandidate[],
  aCursorY: number,
  aHitPx: number,
): number | null {
  let best: number | null = null
  let bestDist = aHitPx
  for (const candidate of aCandidates) {
    if (candidate.y === null) continue
    const dist = Math.abs(candidate.y - aCursorY)
    if (dist < bestDist) {
      bestDist = dist
      best = candidate.voiceId
    }
  }
  if (best !== null) return best
  return aCandidates[0]?.voiceId ?? null
}

/**
 * NP-D14, вторая половина правила: что делать с кликом по времени `aTimeSec` в голосе с набором
 * точек `aPoints`.
 *
 *  * `insert` — время строго внутри сегмента: значения интерполируются, кроме поля режима (NP-D14);
 *  * `append` — правее последней точки, либо голос пуст (тогда время ВСЕГДА `0`: первая точка
 *    .gnaural стоит в нуле по построению — формат хранит длительности, и `appendPoint` другого
 *    времени для пустого голоса не принимает);
 *  * `refuse` `before-first` — левее первой точки: точке там нет места в формате;
 *  * `refuse` `on-point` — ровно на времени существующей точки: добавлять нечего.
 *
 * `aTimeSec` обязано быть конечным: годность числа проверяет тот, кто его получил из пикселей
 * (живой оп), — правило про происхождение числа ничего не знает и своего исхода для «не число» не
 * имеет, а придуманный исход стал бы четвёртым правилом на ровном месте.
 */
export type FreeHandPlan =
  | { readonly kind: 'insert'; readonly timeSec: number }
  | { readonly kind: 'append'; readonly timeSec: number }
  | { readonly kind: 'refuse'; readonly reason: 'before-first' | 'on-point' }

export function planFreeHandPoint(
  aPoints: readonly GTrackPoint[],
  aTimeSec: number,
): FreeHandPlan {
  const count = aPoints.length
  if (count === 0) return { kind: 'append', timeSec: 0 }
  const first = aPoints[0]!
  const last = aPoints[count - 1]!
  if (aTimeSec > last.timeSec) return { kind: 'append', timeSec: aTimeSec }
  if (aTimeSec < first.timeSec) return { kind: 'refuse', reason: 'before-first' }
  if (aPoints.some((aPoint) => aPoint.timeSec === aTimeSec)) return { kind: 'refuse', reason: 'on-point' }
  return { kind: 'insert', timeSec: aTimeSec }
}

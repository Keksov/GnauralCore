// pcm-viz PCV2.1 (PCV-D5, PCV-D6): ЧТО РИСУЕТ КАПСУЛА КЛИПА на дорожке «Громкость» — чистые функции.
//
// Холст (GTrackView.vue) только переводит единицы в пиксели; всё, что можно спросить у капсулы числом —
// где она начинается, где кончается, где верх миниатюры, где кривая звучит, а где пунктир, — считается
// здесь, по модели запусков (pcm-clip-events.ts, сверенной с движком) и сводке клипа (PCV-D3).
//
// КАПСУЛА — запуск клипа в точке: от `startSec` шириной `playSec` (столько клип звучит, PCV-D1). Внутри —
// ЗЕРКАЛЬНАЯ миниатюра пиков клипа, умноженная на огибающую громкости: на оси «Громкость» 0..1 средняя
// линия миниатюры — половина огибающей V(t), размах — V(t)/2 · пик, так что верх миниатюры не выше
// кривой (V/2·(1+max) ≤ V при max ≤ 1), а низ не ниже нуля. Пики — СЫРЫЕ (п. 10 плана): клип со сдвигом
// нуля показывает сдвинутую волну. Огибающая — средняя громкость (L+R)/2, та же, что рисует кривая.
//
// ВЕДРО И ПИКСЕЛЬ. Столбец холста покрывает отрезок клипа; его пики — min/max по всем вёдрам сводки,
// которых столбец касается (min и max — по обоим каналам). Пока ведро (50 мс, п. 9) мельче столбца,
// миниатюра — честная огибающая пиков; при сильном зуме столбец уже ведра, и капсула идёт ступеньками
// по 50 мс — форму волны там показывает соло-волна дорожки.
//
// КРИВАЯ (п. 2 предложения): сплошная, где клип звучит, пунктирная, где громкость задана, а звука нет
// (клип короче отрезка). Отрезки кривой — `pcmCurveRuns`, по запускам; нулевых точек в них нет (у них
// нет отрезка), значение на стыке — линейная громкость отрезка в момент конца клипа.

import { CLIP_SUMMARY_PEAK_STRIDE, type AudioClipSummary } from '../protocol'
import { clipShapeFromSummary, pcmClipLaunches, pcmLaunchIndexAt, pcmVolumeAt, type PcmClipLaunch, type PcmClipPoint, type PcmClipShape } from './pcm-clip-events'

/** Декодированная форма — на объект сводки: base64 декодируется один раз, а не на каждый кадр. */
const shapeCache = new WeakMap<AudioClipSummary, PcmClipShape>()

export function clipShapeOf(aSummary: AudioClipSummary): PcmClipShape {
  let shape = shapeCache.get(aSummary)
  if (shape === undefined) {
    shape = clipShapeFromSummary(aSummary)
    shapeCache.set(aSummary, shape)
  }
  return shape
}

/**
 * PCV-D15, режим «Клипы»: модуль самого громкого пика клипа (по обоим каналам, min и max) — миниатюра блока
 * нормируется к нему. Тишина целиком — 0 (миниатюра остаётся линией посередине).
 */
const peakAbsCache = new WeakMap<PcmClipShape, number>()
export function clipPeakAbs(aShape: PcmClipShape): number {
  let peak = peakAbsCache.get(aShape)
  if (peak === undefined) {
    peak = 0
    const n = Math.floor(aShape.peaks.length / CLIP_SUMMARY_PEAK_STRIDE) * CLIP_SUMMARY_PEAK_STRIDE
    for (let o = 0; o < n; o += CLIP_SUMMARY_PEAK_STRIDE) {
      peak = Math.max(peak, Math.abs(aShape.peaks[o]!), Math.abs(aShape.peaks[o + 1]!), Math.abs(aShape.peaks[o + 3]!), Math.abs(aShape.peaks[o + 4]!))
    }
    peakAbsCache.set(aShape, peak)
  }
  return peak
}

/** Окно времени графика и ширина области построения в пикселях. */
export interface PcmCapsuleView {
  readonly startSec: number
  readonly endSec: number
  readonly plotW: number
  /**
   * PCV-D15, режим «Клипы»: БЛОК во всю высоту оси вместо капсулы под огибающей — огибающая 1, миниатюра
   * нормирована к пику клипа (`clipPeakAbs`): громкость там показывает линия поверх, а не высота капсулы.
   */
  readonly block?: boolean
}

/** Одна капсула в окне: столбцы от `col0` (целый столбец области построения) подряд. */
export interface PcmCapsule {
  readonly launch: PcmClipLaunch
  /** Края звучания в пикселях от левого края области построения (дробные, обрезаны окном). */
  readonly startPx: number
  readonly endPx: number
  /** Запуск виден (его начало внутри окна) — по нему рисуется метка старта. */
  readonly startVisible: boolean
  /**
   * PCV2.2: правый край рваный — запуск обрезан следующей точкой (`launch.truncated`), и этот край (момент
   * обрыва = следующая точка) виден в окне. Край, ушедший за правую границу окна, не нарисуешь — его нет.
   */
  readonly tornEdge: boolean
  readonly col0: number
  /** На столбец, в единицах оси 0..1: огибающая V, верх и низ миниатюры (0 ≤ низ ≤ верх ≤ V). */
  readonly envelope: Float32Array
  readonly top: Float32Array
  readonly bottom: Float32Array
}

const meanVolumeAt = (aLaunch: PcmClipLaunch, aSec: number): number => {
  const v = pcmVolumeAt(aLaunch, aSec)
  return (v.l + v.r) / 2
}

/** Капсулы запусков, видимые в окне. Пустой список — окно пусто, клип пуст или голос без точек. */
export function pcmCapsules(
  aPoints: readonly PcmClipPoint[],
  aShape: PcmClipShape,
  aView: PcmCapsuleView,
): PcmCapsule[] {
  const span = aView.endSec - aView.startSec
  const plotW = Math.max(1, Math.floor(aView.plotW))
  const bucketCount = Math.floor(aShape.peaks.length / CLIP_SUMMARY_PEAK_STRIDE)
  if (!(span > 0) || bucketCount === 0 || !(aShape.bucketSec > 0)) return []
  const secPerPx = span / plotW
  const toPx = (aSec: number): number => ((aSec - aView.startSec) / span) * plotW
  const block = aView.block === true
  const peak = block ? clipPeakAbs(aShape) : 1
  const gain = peak > 0 ? 1 / peak : 0
  const out: PcmCapsule[] = []
  for (const launch of pcmClipLaunches(aPoints, aShape.durationSec)) {
    const soundEnd = launch.startSec + launch.playSec
    const t0 = Math.max(launch.startSec, aView.startSec)
    const t1 = Math.min(soundEnd, aView.endSec)
    if (!(t1 > t0)) continue
    const startPx = toPx(t0)
    const endPx = toPx(t1)
    const col0 = Math.max(0, Math.floor(startPx))
    const col1 = Math.min(plotW, Math.ceil(endPx)) // исключая
    const n = Math.max(1, col1 - col0)
    const envelope = new Float32Array(n)
    const top = new Float32Array(n)
    const bottom = new Float32Array(n)
    for (let i = 0; i < n; i += 1) {
      // Отрезок времени столбца, обрезанный звучанием запуска.
      const ca = Math.max(t0, aView.startSec + (col0 + i) * secPerPx)
      const cb = Math.min(t1, aView.startSec + (col0 + i + 1) * secPerPx)
      const pos0 = Math.max(0, ca - launch.startSec)
      const pos1 = Math.max(pos0, cb - launch.startSec)
      const b0 = Math.min(bucketCount - 1, Math.floor(pos0 / aShape.bucketSec))
      const b1 = Math.min(bucketCount - 1, Math.max(b0, Math.ceil(pos1 / aShape.bucketSec) - 1))
      let lo = Infinity
      let hi = -Infinity
      for (let b = b0; b <= b1; b += 1) {
        const o = b * CLIP_SUMMARY_PEAK_STRIDE
        lo = Math.min(lo, aShape.peaks[o]!, aShape.peaks[o + 3]!)
        hi = Math.max(hi, aShape.peaks[o + 1]!, aShape.peaks[o + 4]!)
      }
      const v = block ? 1 : Math.max(0, meanVolumeAt(launch, (ca + cb) / 2))
      const mx = Math.max(-1, Math.min(1, hi * gain))
      const mn = Math.max(-1, Math.min(mx, lo * gain))
      envelope[i] = v
      top[i] = (v * (1 + mx)) / 2
      bottom[i] = (v * (1 + mn)) / 2
    }
    out.push({
      launch,
      startPx,
      endPx,
      startVisible: launch.startSec >= aView.startSec,
      tornEdge: launch.truncated && soundEnd <= aView.endSec,
      col0,
      envelope,
      top,
      bottom,
    })
  }
  return out
}

// ---- РВАНЫЙ КРАЙ (PCV2.2, PCV-D6: «обрезанный клип — рваный правый край») -------------------------------------
//
// Форма края — функция ПИКСЕЛЯ ПО ВЕРТИКАЛИ, а не капсулы: зубец привязан к абсолютной координате y, поэтому
// заливка огибающей (от нуля) и заливка пиков (внутри неё) рвутся по одной линии, и пики не вылезают за
// край заливки. Треугольная волна: на кратных половине зуба — край на месте (смещение 0), между ними —
// втянут внутрь капсулы на TORN_DEPTH_PX. Наружу край не выходит никогда: правее него — уже следующий запуск.

/** Шаг зубца по вертикали, px. */
export const TORN_TOOTH_PX = 8
/** Насколько зубец втянут внутрь капсулы (влево от настоящего края), px. */
export const TORN_DEPTH_PX = 4

/** Смещение рваного края по x на высоте y: от −TORN_DEPTH_PX до 0 (влево от настоящего края). */
export function tornEdgeOffsetPx(aY: number): number {
  const half = TORN_TOOTH_PX / 2
  const phase = (((aY / half) % 2) + 2) % 2 // 0..2, треугольная волна: 0→1→0
  return -TORN_DEPTH_PX * (phase <= 1 ? phase : 2 - phase)
}

export interface PxPoint {
  readonly x: number
  readonly y: number
}

/** Ломаная рваного края на настоящем краю `aX`, от `aYFrom` до `aYTo` (в любую сторону): вершины — на изломах. */
export function tornEdgePolyline(aX: number, aYFrom: number, aYTo: number): PxPoint[] {
  const half = TORN_TOOTH_PX / 2
  const at = (aY: number): PxPoint => ({ x: aX + tornEdgeOffsetPx(aY), y: aY })
  const out: PxPoint[] = [at(aYFrom)]
  if (aYFrom === aYTo) return out
  const dir = aYTo > aYFrom ? 1 : -1
  // Изломы — на кратных half, строго между концами.
  let k = dir > 0 ? Math.floor(aYFrom / half) + 1 : Math.ceil(aYFrom / half) - 1
  for (let guard = 0; guard < 10000; guard += 1, k += dir) {
    const y = k * half
    if (dir > 0 ? y >= aYTo : y <= aYTo) break
    out.push(at(y))
  }
  out.push(at(aYTo))
  return out
}

// ---- ШТРИХОВКА НЕЗАГРУЖАЕМОГО КЛИПА (PCV2.2, PCV-D6) ---------------------------------------------------------
//
// Движок отказал в файле (`refused`) — голос молчит ВЕСЬ отрезок каждого запуска. Длина отрезка известна без
// сводки (запуски считаются при бесконечном клипе), поэтому штриховка не ждёт ничего, кроме отказа.

/** Один отрезок под штриховку: от начала запуска на весь его отрезок, обрезан окном; громкость по краям. */
export interface PcmHatchSpan {
  readonly launch: PcmClipLaunch
  readonly startPx: number
  readonly endPx: number
  /** Средняя громкость (L+R)/2 на краях, в единицах оси 0..1 — по ним рисуется область «под кривой». */
  readonly vStart: number
  readonly vEnd: number
}

/**
 * Отрезки под штриховку голоса, видимые в окне. Статичный голос (`entrySec = Infinity`) — всё окно, но не
 * дальше `aEndCapSec` (длина расписания: окно может уходить за конец, Free Hand).
 */
export function pcmHatchSpans(
  aPoints: readonly PcmClipPoint[],
  aView: PcmCapsuleView,
  aEndCapSec: number = Infinity,
): PcmHatchSpan[] {
  const span = aView.endSec - aView.startSec
  const plotW = Math.max(1, Math.floor(aView.plotW))
  if (!(span > 0)) return []
  const toPx = (aSec: number): number => ((aSec - aView.startSec) / span) * plotW
  const out: PcmHatchSpan[] = []
  for (const launch of pcmClipLaunches(aPoints, Infinity)) {
    const t0 = Math.max(launch.startSec, aView.startSec)
    const t1 = Math.min(launch.startSec + launch.entrySec, aView.endSec, aEndCapSec)
    if (!(t1 > t0)) continue
    out.push({
      launch,
      startPx: toPx(t0),
      endPx: toPx(t1),
      vStart: Math.max(0, meanVolumeAt(launch, t0)),
      vEnd: Math.max(0, meanVolumeAt(launch, t1)),
    })
  }
  return out
}

/** Прямоугольник штриховки в пикселях (область зажата вызывающим через clip). */
export interface HatchSegment {
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number
}

/** Диагональные штрихи (45°, снизу-слева вверх-вправо) поверх прямоугольника [x0,x1]×[yTop,yBottom]. */
export function hatchSegments(
  aX0: number,
  aX1: number,
  aYTop: number,
  aYBottom: number,
  aSpacingPx: number,
): HatchSegment[] {
  const h = aYBottom - aYTop
  if (!(aX1 > aX0) || !(h > 0) || !(aSpacingPx > 0)) return []
  const out: HatchSegment[] = []
  // Штрих, начавшийся левее на h, ещё задевает прямоугольник: идём с (x0 − h) до x1.
  for (let x = Math.ceil((aX0 - h) / aSpacingPx) * aSpacingPx; x < aX1; x += aSpacingPx) {
    out.push({ x0: x, y0: aYBottom, x1: x + h, y1: aYTop })
  }
  return out
}

// ---- ПОДСКАЗКА НАД КАПСУЛОЙ (PCV2.2) ---------------------------------------------------------------------------

/**
 * Запуск, под чьей капсулой лежит точка графика (время `aSec`, значение оси `aValue`), или null: капсула —
 * от нуля до огибающей V(t) = (L+R)/2 и только там, где клип звучит (`playSec`). Работает по запускам, без
 * столбцов: вызывается на каждое движение мыши.
 */
export function pcmCapsuleHitAt(aLaunches: readonly PcmClipLaunch[], aSec: number, aValue: number, aBlock = false): PcmClipLaunch | null {
  const i = pcmLaunchIndexAt(aLaunches, aSec)
  if (i < 0) return null
  const launch = aLaunches[i]!
  if (!(aSec < launch.startSec + launch.playSec)) return null
  return aValue >= 0 && aValue <= (aBlock ? 1 : Math.max(0, meanVolumeAt(launch, aSec))) ? launch : null
}

/** То же для штрихованного отрезка: весь отрезок запуска (`entrySec`), не дальше `aEndCapSec`. */
export function pcmHatchHitAt(
  aLaunches: readonly PcmClipLaunch[],
  aSec: number,
  aValue: number,
  aEndCapSec: number = Infinity,
  aBlock = false,
): PcmClipLaunch | null {
  if (!(aSec < aEndCapSec)) return null
  const i = pcmLaunchIndexAt(aLaunches, aSec)
  if (i < 0) return null
  const launch = aLaunches[i]!
  return aValue >= 0 && aValue <= (aBlock ? 1 : Math.max(0, meanVolumeAt(launch, aSec))) ? launch : null
}

/** Секунды для подсказки: до сотых, без хвоста нулей («10», «2.35»). */
export function formatClipSec(aSec: number): string {
  return String(Math.round(aSec * 100) / 100)
}

/** Кусок кривой громкости: прямая (ось линейная) от (t0, v0) до (t1, v1); `sounding` — сплошной. */
export interface PcmCurveRun {
  readonly t0: number
  readonly v0: number
  readonly t1: number
  readonly v1: number
  readonly sounding: boolean
}

/**
 * Кривая громкости PCM-голоса — та же ломаная по точкам, что у любого голоса, разрезанная на куски: на
 * каждом отрезке звучащий кусок до конца клипа и тихий до следующей точки (клип короче отрезка). Точка
 * нулевой длительности даёт вертикальный скачок, как и в обычной кривой; он рисуется сплошным (клипа на
 * нём нет, но и тишины — тоже: это мгновение). Статичный голос — одни такие скачки (или ни одного).
 */
export function pcmCurveRuns(aPoints: readonly PcmClipPoint[], aClipSec: number): PcmCurveRun[] {
  const clipSec = Math.max(0, aClipSec)
  const runs: PcmCurveRun[] = []
  for (let k = 0; k + 1 < aPoints.length; k += 1) {
    const a = aPoints[k]!
    const b = aPoints[k + 1]!
    const va = (a.volL + a.volR) / 2
    const vb = (b.volL + b.volR) / 2
    const entrySec = b.timeSec - a.timeSec
    if (!(entrySec > 0)) {
      runs.push({ t0: a.timeSec, v0: va, t1: b.timeSec, v1: vb, sounding: true })
      continue
    }
    const playSec = Math.min(clipSec, entrySec)
    const soundEnd = a.timeSec + playSec
    const vSoundEnd = va + (vb - va) * (playSec / entrySec)
    if (playSec > 0) runs.push({ t0: a.timeSec, v0: va, t1: soundEnd, v1: vSoundEnd, sounding: true })
    if (playSec < entrySec) runs.push({ t0: soundEnd, v0: vSoundEnd, t1: b.timeSec, v1: vb, sounding: false })
  }
  return runs
}

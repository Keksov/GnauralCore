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
import { clipShapeFromSummary, pcmClipLaunches, pcmVolumeAt, type PcmClipLaunch, type PcmClipPoint, type PcmClipShape } from './pcm-clip-events'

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

/** Окно времени графика и ширина области построения в пикселях. */
export interface PcmCapsuleView {
  readonly startSec: number
  readonly endSec: number
  readonly plotW: number
}

/** Одна капсула в окне: столбцы от `col0` (целый столбец области построения) подряд. */
export interface PcmCapsule {
  readonly launch: PcmClipLaunch
  /** Края звучания в пикселях от левого края области построения (дробные, обрезаны окном). */
  readonly startPx: number
  readonly endPx: number
  /** Запуск виден (его начало внутри окна) — по нему рисуется метка старта. */
  readonly startVisible: boolean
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
      const v = Math.max(0, meanVolumeAt(launch, (ca + cb) / 2))
      const mx = Math.max(-1, Math.min(1, hi))
      const mn = Math.max(-1, Math.min(mx, lo))
      envelope[i] = v
      top[i] = (v * (1 + mx)) / 2
      bottom[i] = (v * (1 + mn)) / 2
    }
    out.push({ launch, startPx, endPx, startVisible: launch.startSec >= aView.startSec, col0, envelope, top, bottom })
  }
  return out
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

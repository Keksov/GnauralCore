// pcm-viz PCV3.4 (PCV-D11) — ЧИСТАЯ ЧАСТЬ «ГРОМКОСТИ ПО ГОЛОСАМ»: общего графика-«потока» уровней PCM-голосов.
//
// Что рисует график: верхний контур — суммарный уровень PCM-слоя в dBFS, под ним — слои голосов, толщиной по доле
// мощности голоса в сумме. Откуда уровни: из МОДЕЛИ запусков (pcm-clip-events.ts, PCV-D4), которую замок
// соответствия сверил с рендером движка, — не из анализа и не из отдельного рендера.
//
// ЧТО ТАКОЕ УРОВЕНЬ ГОЛОСА. `pcmLevelAt` даёт по каналам слышимый RMS ведра клипа × огибающую громкости запуска.
// Каналы сводятся так же, как в сводке клипа и в ручке `solo-levels`: `sqrt((rmsL² + rmsR²) / 2)`, то есть МОЩНОСТЬ
// голоса — `p = (l² + r²) / 2`. К каналам добавлена общая громкость расписания (`overallVolL/R`, при `stereoSwap` —
// наоборот): её умножает движок на выходе (так её учитывает и замок PCV1.3), поэтому dBFS графика — это dBFS выхода.
//
// СУММА. Голоса — разные источники, их сложение НЕКОГЕРЕНТНОЕ: мощности складываются, `P = Σ p_v`, а уровень
// суммы — `10·lg P`. Два голоса равного уровня дают +3,01 дБ над одним. Настоящий микс отличается от этой суммы
// перекрёстными членами коррелированных клипов; насколько — меряет проба PCV3.4 против `solo-levels`.
//
// СЕТКА ВРЕМЕНИ — столбец холста, как у `scoreLevelColumns`. Столбец может охватывать много вёдер сводки, поэтому
// брать одну точку в его центре нельзя: короткий громкий клип между центрами пропал бы. Время режется на отсчёты
// шагом `dt = min(ширина столбца, ведро клипа)`: при `dt` не больше ведра в каждое ведро каждого запуска попадает
// хотя бы один отсчёт, а столбец принимает отсчёт с наибольшей СУММОЙ (громчайшее место столбца, не среднее). Слои
// столбца — доли голосов В ТОТ ЖЕ момент, поэтому толщина и контур согласованы. Когда столбец уже ведра,
// `dt` = ширина столбца, и отсчёт — ровно в его центре.
//
// НИЖНЯЯ ГРАНИЦА ШКАЛЫ — вывод, не константа: `voiceLevelsFloorDb` берёт самый тихий ЗВУЧАЩИЙ отсчёт суммы по всему
// проекту (сетка ведра, не зависящая от окна просмотра, чтобы высота графика не прыгала при прокрутке) и отдаёт его
// `scoreLevelsFloorDb` партитуры: вниз до кратного 10 дБ, но не ниже шага квантования 16-битного выхода. Единица оси
// та же: строка (`SCORE_DB_PER_ROW`) на каждые 10 дБ.
//
// Не учтено (как и в pcm-clip-events.ts): голос с `mono` движок сводит в (L+R)/2 — его уровень из RMS каналов не
// выводится; в Forest моно-голосов нет.
import { pcmClipLaunches, pcmLaunchIndexAt, pcmLevelAt, type PcmClipLaunch, type PcmClipPoint, type PcmClipShape } from './pcm-clip-events'
import { scoreLevelsFloorDb } from './pcm-score'
import type { TimeWindow } from './spectrogram-viewport'

/** Что графику нужно от голоса: точки (запуски) и форма клипа из ГОТОВОЙ сводки. Остальное — голос не входит. */
export interface VoiceLevelSource {
  readonly voiceId: number
  readonly points: readonly PcmClipPoint[]
  readonly shape: PcmClipShape
}

/** Общая громкость выхода по каналам (после учёта `stereoSwap`). */
export interface VoiceLevelMaster {
  readonly l: number
  readonly r: number
}
export const UNIT_MASTER: VoiceLevelMaster = { l: 1, r: 1 }

/** Общая громкость расписания как её применяет движок (замок PCV1.3): `stereoSwap` меняет каналы местами. */
export function voiceLevelMaster(aMeta: { readonly overallVolL: number; readonly overallVolR: number; readonly stereoSwap: boolean } | null): VoiceLevelMaster {
  if (aMeta === null) return UNIT_MASTER
  return aMeta.stereoSwap ? { l: aMeta.overallVolR, r: aMeta.overallVolL } : { l: aMeta.overallVolL, r: aMeta.overallVolR }
}

/** Мощность голоса по уровням каналов: `(l²·mL² + r²·mR²) / 2` — как `sqrt((rmsL² + rmsR²) / 2)` в сводке и в `solo-levels`. */
export function voicePower(aLevel: { readonly l: number; readonly r: number }, aMaster: VoiceLevelMaster = UNIT_MASTER): number {
  const l = aLevel.l * aMaster.l
  const r = aLevel.r * aMaster.r
  return (l * l + r * r) / 2
}

/** Мощность → дБ полной шкалы; тишина — −∞. */
export function powerDb(aPower: number): number {
  return aPower > 0 ? 10 * Math.log10(aPower) : Number.NEGATIVE_INFINITY
}

/** Запуски голоса и мощность в момент t — одно место, где модель PCV-D4 превращается в мощность голоса. */
interface PreparedSource {
  readonly voiceId: number
  readonly launches: readonly PcmClipLaunch[]
  readonly shape: PcmClipShape
}
const prepare = (aSources: readonly VoiceLevelSource[]): PreparedSource[] =>
  aSources.map((s) => ({ voiceId: s.voiceId, launches: pcmClipLaunches(s.points, s.shape.durationSec), shape: s.shape }))

/** Шаг отсчётов: не шире столбца и не шире самого мелкого ведра (см. шапку). */
function sampleStep(aSources: readonly PreparedSource[], aColSpan: number): number {
  let bucket = Number.POSITIVE_INFINITY
  for (const s of aSources) if (s.shape.bucketSec > 0) bucket = Math.min(bucket, s.shape.bucketSec)
  return Math.min(aColSpan, bucket)
}

interface Scan {
  /** Наибольшая суммарная мощность по отсчётам каждого столбца; 0 — в столбце тишина. */
  readonly total: Float64Array
  /** Время отсчёта с этой мощностью (середина столбца там, где отсчётов нет). */
  readonly peakSec: Float64Array
}

/** Первый проход: суммарная мощность по отсчётам и её максимум по столбцам. Идёт по запускам, а не по отсчётам: бинарного поиска на отсчёт нет. */
function scan(aSources: readonly PreparedSource[], aWin: TimeWindow, aColumns: number, aMaster: VoiceLevelMaster): Scan {
  const columns = Math.max(0, Math.floor(aColumns))
  const total = new Float64Array(columns)
  const peakSec = new Float64Array(columns)
  const span = aWin.endSec - aWin.startSec
  if (columns === 0 || !(span > 0)) return { total, peakSec }
  const colSpan = span / columns
  for (let c = 0; c < columns; c += 1) peakSec[c] = aWin.startSec + (c + 0.5) * colSpan
  const dt = sampleStep(aSources, colSpan)
  if (!Number.isFinite(dt) || !(dt > 0)) return { total, peakSec }
  const n = Math.max(1, Math.ceil(span / dt - 1e-9))
  const sampleTotal = new Float64Array(n)
  const timeOf = (aI: number): number => aWin.startSec + (aI + 0.5) * dt
  for (const source of aSources) {
    for (const launch of source.launches) {
      if (!(launch.playSec > 0)) continue
      const iFrom = Math.max(0, Math.floor((launch.startSec - aWin.startSec) / dt - 0.5))
      const iTo = Math.min(n - 1, Math.ceil((launch.startSec + launch.playSec - aWin.startSec) / dt - 0.5) + 1)
      if (iTo < iFrom) continue
      const one = [launch] // pcmLevelAt по одному запуску: те же правила, что по всем, без поиска запуска на отсчёт
      for (let i = iFrom; i <= iTo; i += 1) {
        const level = pcmLevelAt(one, source.shape, timeOf(i))
        if (level.l > 0 || level.r > 0) sampleTotal[i]! += voicePower(level, aMaster)
      }
    }
  }
  const best = new Float64Array(columns)
  for (let i = 0; i < n; i += 1) {
    const p = sampleTotal[i]!
    if (!(p > 0)) continue
    const t = timeOf(i)
    const c = Math.min(columns - 1, Math.max(0, Math.floor((t - aWin.startSec) / colSpan)))
    if (p > best[c]!) {
      best[c] = p
      total[c] = p
      peakSec[c] = t
    }
  }
  return { total, peakSec }
}

/** Столбцы потока: контур и слои. Все массивы длиной `columns` (слои — по голосу). */
export interface VoiceLevelColumns {
  readonly columns: number
  readonly voiceIds: readonly number[]
  /** Суммарная мощность в громчайшем отсчёте столбца; 0 — тишина. */
  readonly total: Float64Array
  /** Мощность каждого голоса в ТОМ ЖЕ отсчёте (по порядку `voiceIds`); сумма по голосам = `total`. */
  readonly voice: readonly Float64Array[]
  /** Время этого отсчёта, с. */
  readonly peakSec: Float64Array
}

/**
 * Поток на `aColumns` столбцов окна: суммарная мощность (макс. по столбцу) и мощности голосов в том же отсчёте.
 * `aSources` — только голоса, которые слышны и чья сводка готова (решает хозяин: приглушённые и исключённые из микса
 * в звуке нет).
 */
export function voiceLevelColumns(
  aSources: readonly VoiceLevelSource[],
  aWin: TimeWindow,
  aColumns: number,
  aMaster: VoiceLevelMaster = UNIT_MASTER,
): VoiceLevelColumns {
  const prepared = prepare(aSources)
  const { total, peakSec } = scan(prepared, aWin, aColumns, aMaster)
  const voice = prepared.map((source) => {
    const out = new Float64Array(total.length)
    for (let c = 0; c < total.length; c += 1) {
      if (!(total[c]! > 0)) continue
      out[c] = voicePower(pcmLevelAt(source.launches, source.shape, peakSec[c]!), aMaster)
    }
    return out
  })
  return { columns: total.length, voiceIds: prepared.map((s) => s.voiceId), total, voice, peakSec }
}

/** Только суммарная мощность по столбцам (без слоёв): для нижней границы шкалы и для сверки с `solo-levels`. */
export function voiceTotalPower(
  aSources: readonly VoiceLevelSource[],
  aWin: TimeWindow,
  aColumns: number,
  aMaster: VoiceLevelMaster = UNIT_MASTER,
): Float64Array {
  return scan(prepare(aSources), aWin, aColumns, aMaster).total
}

/** Мельчайшее ведро среди голосов — сетка проекта для нижней границы (0 — голосов нет). */
export function voiceLevelsBucketSec(aSources: readonly VoiceLevelSource[]): number {
  let bucket = Number.POSITIVE_INFINITY
  for (const s of aSources) if (s.shape.bucketSec > 0) bucket = Math.min(bucket, s.shape.bucketSec)
  return Number.isFinite(bucket) ? bucket : 0
}

/**
 * Нижняя граница шкалы дБ — ВЫВОД шага (PCV-D11), не константа: самый тихий звучащий отсчёт суммы на сетке ведра по
 * всей длине расписания, вниз до кратного 10 дБ и не ниже шага квантования 16 бит (`scoreLevelsFloorDb` партитуры —
 * тот же вывод, та же единица оси). null — звука нет вовсе (графика нет).
 */
export function voiceLevelsFloorDb(
  aSources: readonly VoiceLevelSource[],
  aDurationSec: number,
  aMaster: VoiceLevelMaster = UNIT_MASTER,
): number | null {
  const bucket = voiceLevelsBucketSec(aSources)
  if (!(aDurationSec > 0) || bucket <= 0) return null
  const columns = Math.max(1, Math.ceil(aDurationSec / bucket - 1e-9))
  // endSec = columns · ведро: столбец ровно в ведро, отсчёт — в его центре (та же сетка 50 мс, что у `solo-levels`).
  const power = voiceTotalPower(aSources, { startSec: 0, endSec: columns * bucket }, columns, aMaster)
  return scoreLevelsFloorDb([Float32Array.from(power, (p) => Math.sqrt(p))])
}

/** Высота контура 0..1 на оси дБ: 1 — 0 дБ (верх), 0 — нижняя граница и тише. Тишина — 0. */
export function voiceLevelUnit(aPower: number, aFloorDb: number): number {
  const db = powerDb(aPower)
  return Number.isFinite(db) ? Math.max(0, Math.min(1, 1 - db / aFloorDb)) : 0
}

/** Доля голоса в мощности столбца (0, когда в столбце тишина). */
export function voiceShare(aCols: VoiceLevelColumns, aVoiceIndex: number, aColumn: number): number {
  const total = aCols.total[aColumn] ?? 0
  return total > 0 ? (aCols.voice[aVoiceIndex]?.[aColumn] ?? 0) / total : 0
}

/**
 * Слой под точкой столбца: `aFraction` — положение внутри потока от контура (0) вниз до дна (1). Слои уложены от контура
 * вниз в порядке голосов расписания, толщина — доля мощности. Индекс голоса в `voiceIds` или −1 (тишина, вне потока).
 */
export function voiceLayerAt(aCols: VoiceLevelColumns, aColumn: number, aFraction: number): number {
  if (!((aCols.total[aColumn] ?? 0) > 0) || aFraction < 0 || aFraction > 1) return -1
  let upTo = 0
  let last = -1
  for (let v = 0; v < aCols.voiceIds.length; v += 1) {
    const share = voiceShare(aCols, v, aColumn)
    if (!(share > 0)) continue
    last = v
    upTo += share
    if (aFraction < upTo) return v
  }
  return last // fraction == 1 (или хвост от округления) — нижний слой
}

/** Запуск голоса, чей отрезок содержит момент t (точка запуска, которую открывает клик); null — вне голоса. */
export function voiceLaunchPointAt(aPoints: readonly PcmClipPoint[], aClipSec: number, aSec: number): number | null {
  const launches = pcmClipLaunches(aPoints, aClipSec)
  const i = pcmLaunchIndexAt(launches, aSec)
  return i < 0 ? null : launches[i]!.pointIndex
}

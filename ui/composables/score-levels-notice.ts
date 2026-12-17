// score-levels-wait SLW-D8 (F-0144): строка внизу партитуры — что с уровнями слоёв, пока их ждут.
//
// Правило одно на оба слоя (клипы — PCM-голоса микса, прочие — остальные голоса микса):
//   * первая загрузка набора (кривых слоя ещё нет) — ход: фаза («рендер» / «чтение») и доля, если сервер знает «всего»;
//     сервер без хода (SLW1.1/1.2, SLW-D4) — фаза неизвестна, без процента;
//   * пересчёт после правки при прежних кривых — молча (треб. 5): высота партитуры меняется только на первом приходе;
//   * застой («рендер завис, повтор №N», SLW-D9) и «остановлено» (SLW-D13) — показываются ВСЕГДА, и при прежних кривых:
//     текстом, без кнопок (кнопки — только в едином диалоге, SLW-D15).
// Слой, о котором сказать нечего, в строку не входит; строка без слоёв не показывается.
import type { WorkProgress } from '../protocol'
import type { SoloLevelsEntry, SoloLevelsWork } from './solo-levels-store'

export type ScoreLevelsLayer = 'pcm' | 'others'

export interface ScoreLevelsLayerNotice {
  readonly layer: ScoreLevelsLayer
  /** `progress` — ход первой загрузки; `stall` — рендер завис, идёт повтор; `stopped` — остановлено пользователем. */
  readonly kind: 'progress' | 'stall' | 'stopped'
  /** Фаза работы; `null` — сервер хода не шлёт (или «остановлено»). */
  readonly phase: WorkProgress['phase'] | null
  /** Доля, целые проценты 0–100; `null` — «всего» неизвестно. */
  readonly percent: number | null
  /** Застой: номер повтора (= номер зависшей попытки) и где стоял движок. */
  readonly retry: number | null
  readonly what: string | null
}

/** Доля сделанного, целыми процентами вниз (100 — только когда сделано всё). */
export const workPercent = (aProgress: WorkProgress | null): number | null => {
  if (aProgress === null || aProgress.done === null || aProgress.total === null || aProgress.total <= 0) return null
  return Math.max(0, Math.min(100, Math.floor((aProgress.done / aProgress.total) * 100)))
}

/** Что сказать о слое (SLW-D8); `null` — ничего (готово, не ждём, или пересчёт идёт молча при прежних кривых). */
export function scoreLevelsLayerNotice(
  aLayer: ScoreLevelsLayer,
  aEntry: SoloLevelsEntry | undefined,
  aWork: SoloLevelsWork | undefined,
): ScoreLevelsLayerNotice | null {
  if (aWork === undefined) return null
  if (aWork.state === 'stopped') return { layer: aLayer, kind: 'stopped', phase: null, percent: null, retry: null, what: null }
  const progress = aWork.progress
  const base = { layer: aLayer, phase: progress?.phase ?? null, percent: workPercent(progress) }
  if (progress?.stall != null) return { ...base, kind: 'stall', retry: progress.stall.attempt, what: progress.stall.what }
  // Пересчёт при прежних кривых — молча.
  if (aEntry?.state === 'ready') return null
  return { ...base, kind: 'progress', retry: null, what: null }
}

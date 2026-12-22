// score-levels-wait SLW-D8 (F-0144): строка внизу партитуры — что с уровнями слоёв, пока их ждут.
//
// Правило одно на оба слоя (клипы — PCM-голоса микса, прочие — остальные голоса микса):
//   * первая загрузка набора (кривых слоя ещё нет) — ход: фаза («рендер» / «чтение») и доля, если сервер знает «всего»;
//     сервер без хода (SLW1.1/1.2, SLW-D4) — фаза неизвестна, без процента; рендер стоит, потому что ему не дают
//     процессор, — «ждёт процессор» вместо фазы и доли, пока не пойдёт (load-aware-deadlines LAD-D10);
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
  /** LAD-D10: рендер стоит без процессора — это и показывается вместо фазы и доли. */
  readonly waitsForCpu?: boolean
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
  return { ...base, kind: 'progress', retry: null, what: null, ...(progress?.waitsForCpu === true ? { waitsForCpu: true } : {}) }
}

type Translate = (aKey: string, aParams?: Record<string, unknown>) => string

/** Часть строки об одном слое — «клипы — рендер 43 %», «прочие — рендер завис, повтор №1 (…)», «клипы — ждёт процессор». */
export function scoreLevelsNoticeText(aNotice: ScoreLevelsLayerNotice, t: Translate): string {
  const layer = aNotice.layer === 'pcm' ? t('audio.scoreLevelsWaitLayerPcm') : t('audio.scoreLevelsWaitLayerOthers')
  return t('audio.scoreLevelsWaitItem', { layer, state: noticeStateText(aNotice, t) })
}

function noticeStateText(aNotice: ScoreLevelsLayerNotice, t: Translate): string {
  if (aNotice.kind === 'stopped') return t('audio.scoreLevelsWaitStopped')
  if (aNotice.kind === 'stall') {
    const retry = aNotice.retry ?? 1
    return aNotice.what !== null && aNotice.what !== ''
      ? t('audio.scoreLevelsWaitStallAt', { retry, what: aNotice.what })
      : t('audio.scoreLevelsWaitStall', { retry })
  }
  if (aNotice.waitsForCpu === true) return t('audio.scoreLevelsWaitCpu')
  const phase = aNotice.phase === 'rendering'
    ? t('audio.scoreLevelsWaitRendering')
    : aNotice.phase === 'reading' ? t('audio.scoreLevelsWaitReading') : t('audio.scoreLevelsWaitPending')
  return aNotice.percent !== null ? t('audio.scoreLevelsWaitPercent', { phase, percent: aNotice.percent }) : phase
}

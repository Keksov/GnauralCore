// pcm-viz PCV2.2 (PCV-D6), PCV2.9 (PCV-D15) — ТЕКСТ ПОДСКАЗКИ НАД БЛОКОМ/КАПСУЛОЙ КЛИПА, общий у двух холстов.
//
// Вынесен из GTrackView.vue без изменения: ту же подсказку даёт и полоса клипов (ClipStripView.vue), поэтому
// слов в ней два экземпляра быть не должно. Читает запись стора ПРИ КАЖДОМ вызове — сводка, пришедшая под
// неподвижным курсором, меняет текст.
import type { GTrackVoice } from './gtrack-model'
import type { ClipSummaryEntry } from './clip-summary-store'
import { clipShapeOf, formatClipSec } from './pcm-clip-capsules'
import { pcmClipLaunches } from './pcm-clip-events'
import { formatCentroidHz } from './pcm-timbre'
import type { UiTranslate } from '../i18n'

export interface ClipTooltipRow {
  readonly label: string
  readonly value: string
}
export interface ClipTooltip {
  readonly name: string
  readonly rows: ClipTooltipRow[]
}

/** The voice's name in a tooltip: its description, else «#id» — one rule for the clip tooltip and the voice-levels tooltip (PCV3.4). */
export function pcmClipVoiceName(aVoice: Pick<GTrackVoice, 'id' | 'description'>): string {
  return aVoice.description.trim() !== '' ? aVoice.description : `#${aVoice.id}`
}

/**
 * The tooltip over a clip capsule/block — file, launch, how long it sounds of how long the segment is,
 * truncated or not, volume L/R at the launch, the clip's centroid (PCV2.3). Over a hatched segment — the
 * engine's refusal and its reason. null: no file, or the summary is not in yet.
 */
export function pcmClipTooltip(
  aVoice: Pick<GTrackVoice, 'id' | 'description' | 'audioFilePath' | 'points'>,
  aPointIndex: number,
  aEntry: ClipSummaryEntry | undefined,
  t: UiTranslate,
): ClipTooltip | null {
  const voice = aVoice
  if (voice.audioFilePath === '') return null
  const entry = aEntry
  const name = pcmClipVoiceName(voice)
  const fileRow: ClipTooltipRow = { label: t('audio.gtrackClipFile'), value: voice.audioFilePath.split(/[\\/]/).pop() ?? voice.audioFilePath }
  const pointRow: ClipTooltipRow = { label: t('audio.gtrackPointLabel'), value: `${aPointIndex + 1}/${voice.points.length}` }
  if (entry?.state === 'refused') {
    return { name, rows: [fileRow, pointRow, { label: t('audio.gtrackClipLabel'), value: t('audio.gtrackClipRefusedValue', { reason: entry.reason }) }] }
  }
  if (entry?.state !== 'ready') return null
  const clipSec = clipShapeOf(entry.summary).durationSec
  const launch = pcmClipLaunches(voice.points, clipSec).find((l) => l.pointIndex === aPointIndex)
  if (launch === undefined) return null
  const play = formatClipSec(launch.playSec)
  const sounds = Number.isFinite(launch.entrySec)
    ? t('audio.gtrackClipSoundsOf', { play, entry: formatClipSec(launch.entrySec) })
    : t('audio.gtrackClipSoundsToEnd', { play })
  return {
    name,
    rows: [
      fileRow,
      pointRow,
      { label: t('audio.gtrackClipSounds'), value: sounds },
      {
        label: t('audio.gtrackClipTruncated'),
        value: launch.truncated ? t('audio.gtrackClipTruncatedYes', { clip: formatClipSec(clipSec) }) : t('audio.gtrackClipTruncatedNo'),
      },
      { label: 'L/R', value: `${launch.volLStart.toFixed(3)} / ${launch.volRStart.toFixed(3)}` },
      // PCV2.3 (PCV-D6, PCV-D8): the clip's centroid — the number behind the fill colour; null = silence.
      {
        label: t('audio.gtrackClipCentroid'),
        value: entry.summary.centroidHz === null || entry.summary.centroidHz === undefined
          ? t('audio.gtrackClipSilence')
          : t('audio.gtrackClipCentroidValue', { hz: formatCentroidHz(entry.summary.centroidHz) }),
      },
    ],
  }
}

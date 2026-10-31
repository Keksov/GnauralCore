// pcm-viz PCV2.15 (PCV-D20, владелец п. 17) — СВЕДЕНИЕ О ТОЧКЕ КЛИПА для «Свойств точки».
//
// «Сверху — имя файла, длина клипа и сколько он звучит до следующей точки (обрезан ли).» Считается той же
// моделью запусков (`pcmClipLaunches`, PCV-D4), что рисует блоки и пишет подсказку над ними
// (`pcm-clip-tooltip.ts`): форма, назвавшая другое число, чем блок на графике, была бы хуже, чем никакая.
// Модуль чистый: запись стора сводок приходит аргументом, слова подбирает форма.
import type { ClipSummaryEntry } from './clip-summary-store'
import type { PointClipInfo } from './point-inspector-model'
import { clipShapeOf } from './pcm-clip-capsules'
import { pcmClipLaunches, type PcmClipPoint } from './pcm-clip-events'

/** Имя файла клипа без папки — так его называют подсказка и подпись блока. */
export function clipFileName(aPath: string): string {
  return aPath.split(/[\\/]/).pop() ?? aPath
}

/**
 * Сведение о точке `aPointIndex` PCM-голоса. Порядок вопросов — от того, что известно без сводки, к тому,
 * что требует её: файла нет → точка не запускает клип (нулевой отрезок; это видно и без длины клипа) →
 * движок файл не загрузит → сводки ещё нет → звучит.
 */
export function pcmClipPointInfo(
  aVoice: { readonly audioFilePath: string; readonly points: readonly PcmClipPoint[] },
  aPointIndex: number,
  aEntry: ClipSummaryEntry | undefined,
): PointClipInfo {
  if (aVoice.audioFilePath === '') return { kind: 'no-file' }
  const file = clipFileName(aVoice.audioFilePath)
  if (!pcmClipLaunches(aVoice.points, Infinity).some((l) => l.pointIndex === aPointIndex)) return { kind: 'no-launch', file }
  if (aEntry?.state === 'refused') return { kind: 'refused', file, reason: aEntry.reason }
  if (aEntry?.state !== 'ready') return { kind: 'unknown', file }
  const clipSec = clipShapeOf(aEntry.summary).durationSec
  const launch = pcmClipLaunches(aVoice.points, clipSec).find((l) => l.pointIndex === aPointIndex)
  if (launch === undefined) return { kind: 'no-launch', file }
  return {
    kind: 'sounds',
    file,
    clipSec,
    playSec: launch.playSec,
    entrySec: Number.isFinite(launch.entrySec) ? launch.entrySec : null,
    truncated: launch.truncated,
  }
}

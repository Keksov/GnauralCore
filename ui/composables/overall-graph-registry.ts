// pcm-viz PCV3.1 (PCV-D9) — РЕЕСТР ОБЩИХ ГРАФИКОВ.
//
// До этого шага общих графиков было ровно два, и каждое место, которое о них знало, знало их по
// имени: порядок блоков стопки, точки фокуса клавиатуры, выпадашка скрытых, «свернуть всё», состояние
// проекта — около десятка мест в TracksPanel.vue. Третий график (партитура PCM-голосов, PCV-D10) по
// старой схеме стал бы правкой во всех десяти, и пропущенное место молча оставило бы его без фокуса
// или без строки в выпадашке. Поэтому сначала два существующих графика становятся ЗАПИСЯМИ одного
// списка — при неизменном поведении, — а новые графики потом добавляются одной записью.
//
// Что запись НЕ несёт: разметку. У волны и спектра она своя и большая (каналы, ручки, шестерёнки), и
// переписывать её в общий компонент ради однообразия значило бы менять поведение. Блок графика в
// TracksPanel выбирается по `id` записи; новые графики получат общий вид блока, когда появятся.
//
// Модуль чистый: ни Vue, ни хранилища — его правила запираются юнитом.
import {
  OVERALL_SCORE_BLOCK,
  OVERALL_SPECTRUM_BLOCK,
  OVERALL_STEREO_MAP_BLOCK,
  OVERALL_VOICE_LEVELS_BLOCK,
  OVERALL_WAVE_BLOCK,
  type BlockId,
} from './graph-order'
import type { OverallGraphFlags, OverallGraphsSnapshot } from './overall-graphs-state'

export interface OverallGraphDescriptor {
  /** Имя графика в состоянии проекта (`overallGraphs`). */
  readonly id: string
  /** Блок стопки — то, что переставляет владелец (graph-order). */
  readonly blockId: BlockId
  /** Точка фокуса клавиатуры (AH2.4) — она же ключ строки в выпадашке скрытых. */
  readonly focusStop: string
  /** Подпись: заголовок блока и строка выпадашки скрытых. */
  readonly labelKey: string
  /** Скрыт ли график в документе, о котором ничего не записано (PCV-D9: новые — скрыты). */
  readonly defaultHidden: boolean
}

export const OVERALL_WAVE_GRAPH: OverallGraphDescriptor = {
  id: 'wave',
  blockId: OVERALL_WAVE_BLOCK,
  focusStop: 'overall:wave',
  labelKey: 'audio.tracksOverallWave',
  defaultHidden: false,
}
export const OVERALL_SPECTRUM_GRAPH: OverallGraphDescriptor = {
  id: 'spectrum',
  blockId: OVERALL_SPECTRUM_BLOCK,
  focusStop: 'overall:spectrum',
  labelKey: 'audio.tracksOverallSpectrum',
  defaultHidden: false,
}

/**
 * pcm-viz PCV3.2 (PCV-D9, PCV-D10): «Партитура» — строка на PCM-голос. Существует, только если в расписании
 * есть PCM-голос (это решает TracksPanel, реестр о расписании не знает), и скрыта, пока владелец её не
 * включил из списка скрытых.
 */
export const OVERALL_SCORE_GRAPH: OverallGraphDescriptor = {
  id: 'score',
  blockId: OVERALL_SCORE_BLOCK,
  focusStop: 'overall:score',
  labelKey: 'audio.tracksOverallScore',
  defaultHidden: true,
}

/**
 * pcm-viz PCV3.4 (PCV-D9, PCV-D11): «Громкость по голосам» — поток уровней PCM-голосов в dBFS. Те же правила, что у
 * партитуры: существует, только если в расписании есть PCM-голос (решает TracksPanel), скрыт, пока владелец его не
 * включил из списка скрытых.
 */
export const OVERALL_VOICE_LEVELS_GRAPH: OverallGraphDescriptor = {
  id: 'voice-levels',
  blockId: OVERALL_VOICE_LEVELS_BLOCK,
  focusStop: 'overall:voice-levels',
  labelKey: 'audio.tracksOverallVoiceLevels',
  defaultHidden: true,
}

/**
 * pcm-viz PCV3.5 (PCV-D9, PCV-D12): «Стерео-карта» — время × фактический баланс запуска, кружок на запуск. Третий из
 * трёх новых графиков: те же правила (существует, только если в расписании есть PCM-голос — решает TracksPanel; скрыт,
 * пока владелец не включил из списка скрытых).
 */
export const OVERALL_STEREO_MAP_GRAPH: OverallGraphDescriptor = {
  id: 'stereo-map',
  blockId: OVERALL_STEREO_MAP_BLOCK,
  focusStop: 'overall:stereo-map',
  labelKey: 'audio.tracksOverallStereoMap',
  defaultHidden: true,
}

/** Все общие графики в каноническом порядке стопки (до перетаскивания блоков). */
export const OVERALL_GRAPHS: readonly OverallGraphDescriptor[] = [
  OVERALL_WAVE_GRAPH,
  OVERALL_SPECTRUM_GRAPH,
  OVERALL_SCORE_GRAPH,
  OVERALL_VOICE_LEVELS_GRAPH,
  OVERALL_STEREO_MAP_GRAPH,
]

export function overallGraphById(aId: string): OverallGraphDescriptor | undefined {
  return OVERALL_GRAPHS.find((d) => d.id === aId)
}
export function overallGraphByBlock(aBlockId: BlockId): OverallGraphDescriptor | undefined {
  return OVERALL_GRAPHS.find((d) => d.blockId === aBlockId)
}

/**
 * Флаги графика в снимке. Волна и спектр живут в четырёх полях, которые лежат в проектах и в
 * localStorage с PW5.4/PW5.8 (`wave`/`spectrum` — свёрнут, `waveHidden`/`spectrumHidden` — убран), и
 * там же остаются: старое состояние читается как есть, без перевода, — значит и без потерь. Прочие
 * графики — в карте `graphs`; графика, о котором карта молчит, нет в записи — у него умолчание записи
 * реестра.
 */
export function overallGraphFlags(aSnapshot: OverallGraphsSnapshot, aGraph: OverallGraphDescriptor): OverallGraphFlags {
  if (aGraph.id === OVERALL_WAVE_GRAPH.id) return { folded: aSnapshot.wave, hidden: aSnapshot.waveHidden }
  if (aGraph.id === OVERALL_SPECTRUM_GRAPH.id) return { folded: aSnapshot.spectrum, hidden: aSnapshot.spectrumHidden }
  return aSnapshot.graphs?.[aGraph.id] ?? { folded: false, hidden: aGraph.defaultHidden }
}

/** Снимок с новыми флагами одного графика; остальное — как было (в том числе чужие записи карты). */
export function withOverallGraphFlags(
  aSnapshot: OverallGraphsSnapshot,
  aGraph: OverallGraphDescriptor,
  aFlags: OverallGraphFlags,
): OverallGraphsSnapshot {
  if (aGraph.id === OVERALL_WAVE_GRAPH.id) return { ...aSnapshot, wave: aFlags.folded, waveHidden: aFlags.hidden }
  if (aGraph.id === OVERALL_SPECTRUM_GRAPH.id) return { ...aSnapshot, spectrum: aFlags.folded, spectrumHidden: aFlags.hidden }
  return { ...aSnapshot, graphs: { ...aSnapshot.graphs, [aGraph.id]: { folded: aFlags.folded, hidden: aFlags.hidden } } }
}

// ЗАМОК pcm-viz PCV3.1 (PCV-D9): реестр общих графиков при неизменном поведении.
//
// Что запирается:
//   * две записи реестра называют ровно то, что называл код до шага: блоки стопки (graph-order),
//     точки фокуса 'overall:wave' / 'overall:spectrum' (это и ключи строк выпадашки скрытых), подписи;
//   * старое состояние — четыре булевых PW5.4/PW5.8 — читается без перевода и без потерь, а запись без
//     прочих графиков остаётся побайтно прежней (поля `graphs` нет);
//   * карта прочих графиков: неизвестные id сохраняются (их могла записать более новая сборка),
//     запись не того вида пропускается одна, не ломая ни карту, ни снимок;
//   * флаги графика, о котором запись молчит, — умолчание его записи реестра (новые графики скрыты).
import { describe, expect, test } from 'bun:test'

import { OVERALL_SPECTRUM_BLOCK, OVERALL_WAVE_BLOCK } from './graph-order'
import {
  OVERALL_GRAPHS,
  OVERALL_SPECTRUM_GRAPH,
  OVERALL_WAVE_GRAPH,
  overallGraphByBlock,
  overallGraphById,
  overallGraphFlags,
  withOverallGraphFlags,
  type OverallGraphDescriptor,
} from './overall-graph-registry'
import { decideOverallGraphs, parseOverallGraphs, parseOverallGraphsJson, type OverallGraphsSnapshot } from './overall-graphs-state'

const LEGACY: OverallGraphsSnapshot = { wave: true, spectrum: false, waveHidden: false, spectrumHidden: true }
/** Запись реестра, которой в реестре нет — так проверяется ветка «прочих» графиков, не дожидаясь PCV3.2. */
const SCORE: OverallGraphDescriptor = { id: 'score', blockId: 'overall-score', focusStop: 'overall:score', labelKey: 'x', defaultHidden: true }

describe('PCV-D9: реестр общих графиков', () => {
  test('две записи называют прежние блоки, точки фокуса и подписи, в прежнем порядке', () => {
    expect(OVERALL_GRAPHS.map((g) => [g.id, g.blockId, g.focusStop, g.labelKey, g.defaultHidden])).toEqual([
      ['wave', OVERALL_WAVE_BLOCK, 'overall:wave', 'audio.tracksOverallWave', false],
      ['spectrum', OVERALL_SPECTRUM_BLOCK, 'overall:spectrum', 'audio.tracksOverallSpectrum', false],
    ])
    expect(overallGraphByBlock(OVERALL_SPECTRUM_BLOCK)).toBe(OVERALL_SPECTRUM_GRAPH)
    expect(overallGraphByBlock('lane:3')).toBeUndefined()
    expect(overallGraphById('wave')).toBe(OVERALL_WAVE_GRAPH)
  })

  test('старое состояние читается без перевода: флаги волны и спектра — из четырёх полей', () => {
    const parsed = parseOverallGraphsJson(JSON.stringify(LEGACY))!
    expect(parsed).toEqual(LEGACY) // и никакого поля graphs
    expect('graphs' in parsed).toBe(false)
    expect(overallGraphFlags(parsed, OVERALL_WAVE_GRAPH)).toEqual({ folded: true, hidden: false })
    expect(overallGraphFlags(parsed, OVERALL_SPECTRUM_GRAPH)).toEqual({ folded: false, hidden: true })
  })

  test('запись флагов волны и спектра пишет те же четыре поля — без карты', () => {
    const next = withOverallGraphFlags(LEGACY, OVERALL_SPECTRUM_GRAPH, { folded: true, hidden: false })
    expect(next).toEqual({ wave: true, spectrum: true, waveHidden: false, spectrumHidden: false })
    expect('graphs' in next).toBe(false)
  })

  test('прочий график: без записи — умолчание реестра; запись идёт в карту, четыре поля не трогаются', () => {
    expect(overallGraphFlags(LEGACY, SCORE)).toEqual({ folded: false, hidden: true })
    const shown = withOverallGraphFlags(LEGACY, SCORE, { folded: false, hidden: false })
    expect(shown).toEqual({ ...LEGACY, graphs: { score: { folded: false, hidden: false } } })
    expect(overallGraphFlags(shown, SCORE)).toEqual({ folded: false, hidden: false })
    expect(overallGraphFlags(shown, OVERALL_WAVE_GRAPH)).toEqual({ folded: true, hidden: false })
  })

  test('неизвестные записи карты сохраняются, запись не того вида пропускается одна', () => {
    const parsed = parseOverallGraphs({
      ...LEGACY,
      graphs: { future: { folded: true, hidden: false, extra: 7 }, broken: 'yes', list: [1], score: { hidden: true } },
    })!
    expect(parsed).toEqual({ ...LEGACY, graphs: { future: { folded: true, hidden: false }, score: { folded: false, hidden: true } } })
    // Правка одного графика не теряет чужую запись.
    const next = withOverallGraphFlags(parsed, SCORE, { folded: true, hidden: false })
    expect(next.graphs).toEqual({ future: { folded: true, hidden: false }, score: { folded: true, hidden: false } })
  })

  test('карта не того вида (массив, строка, пустой объект) — «карты нет», снимок цел', () => {
    for (const graphs of [[{ folded: true }], 'x', {}, null]) {
      const parsed = parseOverallGraphs({ ...LEGACY, graphs })!
      expect(parsed).toEqual(LEGACY)
      expect('graphs' in parsed).toBe(false)
    }
  })

  test('секция с картой побеждает и переносится решением как есть', () => {
    const section = { ...LEGACY, graphs: { score: { folded: false, hidden: false } } }
    const decision = decideOverallGraphs({ section, stored: null, template: null })
    expect(decision.source).toBe('project')
    expect(decision.state).toEqual(section)
  })
})

// pcm-viz PCV2.8 (PCV-D16, owner п. 14) — УМОЛЧАНИЕ ВИДА ДЛЯ PCM-ГОЛОСА.
//
// Слово владельца: «Новая дорожка с PCM-голосом открывается сразу блоками-клипами; на дорожке с тональным
// голосом режимы не меняются». Решение: дорожка, которую редактор СОЗДАЁТ САМ для PCM-голоса (показ из
// панели голосов, «по дорожке на голос», раскладка по умолчанию расписания из одних PCM-голосов), получает
// «Клипы» вместо «Громкости»; массовые раскладки «все режимы» дают PCM «Клипы/Громкость/Баланс» (без
// частотных), остальным — четыре режима БЕЗ «Клипов»; добавление PCM на дорожку с другими голосами режимов
// не меняет; СОХРАНЁННЫЕ раскладки читаются как записаны (старая PCM-дорожка в «Громкости» остаётся).
//
// ОСНАСТКА — СВОЙ экземпляр композабла в своём effectScope (образец np14-voice-lanes.test.ts): синглтон
// дорожек один на весь прогон bun, и замок на нём зависел бы от файла-соседа. Подменён один шов — fetch
// (общий для набора, возвращается в afterAll). Расписание — через `scheduleRef`, правок модели нет, поэтому
// журнала отмены этот файл не пишет.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { GTRACK_MODES } from './gtrack-render'
import {
  allModesForVoice,
  defaultModeForVoices,
  mapStoredLane,
  useGtrackLanes,
  type StoredLane,
} from './use-gtrack-lanes'
import type { GTrackVoice } from './gtrack-model'
import { PCM_TYPE_INDEX, voiceTypeIndexByName } from './voice-types'

const FILE = 'C:/probe/pcm-lane-defaults.gnaural'

type Kind = 'binaural' | 'pink_noise' | 'pcm'
/** Голос расписания по виду: тональный — с несущей, шум и PCM — без (baseFreq 0), как в настоящих файлах. */
function voiceFixture(aId: number, aKind: Kind): unknown {
  const base = aKind === 'binaural' ? 200 + aId : 0
  return {
    id: aId,
    type: aKind,
    typeIndex: voiceTypeIndexByName(aKind),
    description: aKind === 'pcm' ? `C:/probe/clip-${aId}.wav` : `voice ${aId}`,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: aKind === 'pcm' ? `C:/probe/clip-${aId}.wav` : '',
    totalDurationSec: 30,
    entryCount: 2,
    entries: [0, 1].map((aIndex) => ({
      startSec: aIndex * 15,
      endSec: (aIndex + 1) * 15,
      durationSec: 15,
      baseFreqStart: base,
      baseFreqEnd: base,
      beatFreqHalfStart: aKind === 'binaural' ? 5 : 0,
      beatFreqHalfEnd: aKind === 'binaural' ? 5 : 0,
      volLStart: 1,
      volLEnd: 1,
      volRStart: 1,
      volREnd: 1,
    })),
  }
}
const scheduleFixture = (aKinds: readonly Kind[]): GnauralScheduleData =>
  ({
    title: 'pcv28',
    author: 'pcv28',
    description: 'pcm lane defaults',
    totalTimeSec: 30,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: aKinds.length,
    voices: aKinds.map((aKind, aId) => voiceFixture(aId, aKind)),
  }) as unknown as GnauralScheduleData

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, а не текст */ }
  console.warn = () => { /* деградация транспортов до «без персистентности» — не предмет замка */ }
  // Ни одна ручка здесь не нужна по существу: раскладка идёт из расписания, а запись секции проекта
  // (persist) получает пустой ответ и деградирует молча.
  globalThis.fetch = (async () => json({})) as unknown as typeof fetch
})
afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

const until = async (aCond: () => boolean, aWhat: string, aMs = 6000): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aCond()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${aMs} мс: ${aWhat}`)
    await new Promise((aResolve) => setTimeout(aResolve, 20))
  }
}

const makeHarness = async (aKinds: readonly Kind[]) => {
  setActivePinia(createPinia())
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  pathRef.value = FILE
  scheduleRef.value = scheduleFixture(aKinds)
  await nextTick()
  await until(() => gtracks.model.value !== null && gtracks.lanes.value.length > 0, 'модель и раскладка собраны')
  const modesOf = (aVoiceId: number): string[][] =>
    gtracks.lanes.value.filter((l) => l.voiceIds.includes(aVoiceId)).map((l) => l.modes.slice())
  return { gtracks, modesOf, stop: () => scope.stop() }
}

const TONAL = 0
const NOISE = 1
const PCM = 2
const MIXED: readonly Kind[] = ['binaural', 'pink_noise', 'pcm']

describe('PCV-D16: чистые правила', () => {
  const voice = (aKind: Kind): GTrackVoice => {
    const v = voiceFixture(0, aKind) as { typeIndex: number }
    const tonal = aKind === 'binaural'
    return { id: 0, type: aKind, typeIndex: v.typeIndex, description: '', mono: false, color: null, audioFilePath: '', preparse: false,
      points: [{ timeSec: 0, baseFreq: tonal ? 200 : 0, beatFreqHalf: 0, volL: 1, volR: 1 }] } as unknown as GTrackVoice
  }

  test('defaultModeForVoices: PCM-только -> clips; тональный первым -> base; шум и смесь -> volume', () => {
    expect(defaultModeForVoices([voice('pcm')])).toBe('clips')
    expect(defaultModeForVoices([voice('pcm'), voice('pcm')])).toBe('clips')
    expect(defaultModeForVoices([voice('binaural')])).toBe('base')
    expect(defaultModeForVoices([voice('pink_noise')])).toBe('volume')
    expect(defaultModeForVoices([voice('pcm'), voice('pink_noise')])).toBe('volume')
    expect(defaultModeForVoices([voice('pcm'), voice('binaural')])).toBe('volume')
    expect(defaultModeForVoices([])).toBe('volume')
    expect(defaultModeForVoices([undefined])).toBe('volume')
  })

  test('allModesForVoice: PCM — clips/volume/balance, остальные — четыре режима без clips, порядок канонический', () => {
    expect(allModesForVoice({ typeIndex: PCM_TYPE_INDEX })).toEqual(['clips', 'volume', 'balance'])
    for (const kind of ['binaural', 'pink_noise'] as const) {
      expect(allModesForVoice({ typeIndex: voiceTypeIndexByName(kind) })).toEqual(['base', 'beat', 'volume', 'balance'])
    }
    // Канонический порядок — подпоследовательность GTRACK_MODES.
    expect(GTRACK_MODES.filter((m) => allModesForVoice({ typeIndex: PCM_TYPE_INDEX }).includes(m))).toEqual(allModesForVoice({ typeIndex: PCM_TYPE_INDEX }))
  })
})

describe('PCV-D16: дорожка, которую редактор создаёт сам', () => {
  test('показ голоса из панели голосов (setVoiceVisible): PCM -> clips, тональный -> base, шум -> volume', async () => {
    const h = await makeHarness(MIXED)
    const g = h.gtracks
    // Раскладка по умолчанию — только тональный (GT-D13): у шума и PCM дорожки ещё нет.
    expect(h.modesOf(NOISE)).toEqual([])
    expect(h.modesOf(PCM)).toEqual([])
    g.setVoiceVisible(PCM, true)
    g.setVoiceVisible(NOISE, true)
    expect(h.modesOf(PCM)).toEqual([['clips']])
    expect(h.modesOf(NOISE)).toEqual([['volume']])
    expect(h.modesOf(TONAL)).toEqual([['base']])
    h.stop()
  })

  test('голос, у которого дорожка УЖЕ есть, режимы не меняет (показ — только глаз)', async () => {
    const h = await makeHarness(MIXED)
    const g = h.gtracks
    g.setVoiceMode(PCM, 'volume') // явный выбор владельца
    g.setVoiceVisible(PCM, false)
    g.setVoiceVisible(PCM, true)
    expect(h.modesOf(PCM)).toEqual([['volume']])
    h.stop()
  })

  test('«по дорожке на голос» (spreadPerVoiceLanes / laneForVoice): PCM -> clips, тональный -> base, шум -> volume', async () => {
    const h = await makeHarness(MIXED)
    h.gtracks.spreadPerVoiceLanes()
    expect(h.modesOf(TONAL)).toEqual([['base']])
    expect(h.modesOf(NOISE)).toEqual([['volume']])
    expect(h.modesOf(PCM)).toEqual([['clips']])
    h.stop()
  })

  test('«все режимы» — дорожка на (голос x режим): PCM -> clips,volume,balance; прочие без clips', async () => {
    const h = await makeHarness(MIXED)
    h.gtracks.showAllModesPerVoice()
    expect(h.modesOf(PCM)).toEqual([['clips'], ['volume'], ['balance']])
    expect(h.modesOf(TONAL)).toEqual([['base'], ['beat'], ['volume'], ['balance']])
    expect(h.modesOf(NOISE)).toEqual([['base'], ['beat'], ['volume'], ['balance']])
    h.stop()
  })

  test('«все режимы» — одна дорожка на голос (allModesOneLanePerVoice)', async () => {
    const h = await makeHarness(MIXED)
    h.gtracks.allModesOneLanePerVoice()
    expect(h.modesOf(PCM)).toEqual([['clips', 'volume', 'balance']])
    expect(h.modesOf(TONAL)).toEqual([['base', 'beat', 'volume', 'balance']])
    expect(h.modesOf(NOISE)).toEqual([['base', 'beat', 'volume', 'balance']])
    h.stop()
  })

  test('расписание из одних PCM-голосов: раскладка по умолчанию — одна дорожка в clips', async () => {
    const h = await makeHarness(['pcm', 'pcm'])
    expect(h.gtracks.lanes.value).toHaveLength(1)
    expect(h.gtracks.lanes.value[0]!.voiceIds).toEqual([0, 1])
    expect(h.gtracks.lanes.value[0]!.modes).toEqual(['clips'])
    h.stop()
  })

  test('расписание без тональных, но не из одних PCM (шум + PCM): по умолчанию остаётся volume', async () => {
    const h = await makeHarness(['pink_noise', 'pcm'])
    expect(h.gtracks.lanes.value).toHaveLength(1)
    expect(h.gtracks.lanes.value[0]!.modes).toEqual(['volume'])
    h.stop()
  })

  test('расписание из одного шума: по умолчанию volume', async () => {
    const h = await makeHarness(['pink_noise'])
    expect(h.gtracks.lanes.value.map((l) => l.modes)).toEqual([['volume']])
    h.stop()
  })

  test('добавление PCM-голоса на дорожку с тональным режимов дорожки не меняет', async () => {
    const h = await makeHarness(MIXED)
    const g = h.gtracks
    const laneId = g.lanes.value[0]!.id
    g.toggleLaneVoice(laneId, PCM)
    const lane = g.lanes.value.find((l) => l.id === laneId)!
    expect(lane.voiceIds).toEqual([TONAL, PCM])
    expect(lane.modes).toEqual(['base'])
    h.stop()
  })

  test('снятие всех режимов и возврат глазом: дорожка PCM -> clips; смешанная с PCM первым -> volume', async () => {
    const h = await makeHarness(MIXED)
    const g = h.gtracks
    g.setVoiceVisible(PCM, true)
    const pcmLane = g.lanes.value.find((l) => l.voiceIds.includes(PCM))!
    g.toggleLaneMode(pcmLane.id, 'clips', false)
    expect(g.lanes.value.find((l) => l.id === pcmLane.id)!.modes).toEqual([])
    g.setLaneHidden(pcmLane.id, false)
    expect(g.lanes.value.find((l) => l.id === pcmLane.id)!.modes).toEqual(['clips'])

    // Смесь «PCM первым, шум вторым»: клипов шуму не нарисовать — «Громкость».
    g.toggleLaneVoice(pcmLane.id, NOISE)
    g.toggleLaneMode(pcmLane.id, 'clips', false)
    g.setLaneHidden(pcmLane.id, false)
    expect(g.lanes.value.find((l) => l.id === pcmLane.id)!.modes).toEqual(['volume'])
    h.stop()
  })

  test('явный выбор владельца не трогается: setVoiceMode / setAllLanesMode ставят ровно то, что просят', async () => {
    const h = await makeHarness(MIXED)
    const g = h.gtracks
    g.setVoiceMode(PCM, 'volume')
    expect(h.modesOf(PCM)).toEqual([['volume']])
    g.setAllLanesMode('base')
    expect(g.lanes.value.every((l) => l.modes.length === 1 && l.modes[0] === 'base')).toBeTrue()
    h.stop()
  })
})

describe('PCV-D16: сохранённые раскладки не переписываются', () => {
  const stored = (over: Partial<StoredLane> = {}): StoredLane => ({ id: 1, voiceIds: [0], mode: 'volume', hidden: false, ...over })

  test('сохранённая PCM-дорожка в «Громкости» читается как записана (legacy `mode`)', () => {
    expect(mapStoredLane(stored(), new Set([0])).modes).toEqual(['volume'])
  })

  test('сохранённый список `modes` читается как записан, в том числе без clips и с ним', () => {
    expect(mapStoredLane(stored({ modes: ['volume', 'balance'] }), new Set([0])).modes).toEqual(['volume', 'balance'])
    expect(mapStoredLane(stored({ modes: ['clips', 'volume'] }), new Set([0])).modes).toEqual(['clips', 'volume'])
  })
})

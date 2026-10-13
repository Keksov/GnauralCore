import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { gnauralExeLocksEnabled } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'

import { GTrackModel, type GTrackPoint, type GTrackVoice } from './gtrack-model'
import {
  GTrackXmlError,
  extractVoiceBlock,
  findPreparseVoiceIds,
  formatXmlNumber,
  patchGnauralXml,
  replaceVoiceBlock,
  serializeVoiceBlock,
  serializeVoiceEntries,
  voiceBlockId,
} from './gtrack-xml'
import { PCM_TYPE_INDEX, VOICE_TYPES } from './voice-types'

const STANDARD_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!-- keep me: a comment that must survive the patch -->
<gnaural>
  <title>RT Test</title>
  <author>test</author>
  <schedule_description>round-trip</schedule_description>
  <loops>1</loops>
  <overallvolume_left>0.85</overallvolume_left>
  <overallvolume_right>0.85</overallvolume_right>
  <stereoswap>0</stereoswap>
  <voice>
    <id>1</id>
    <type>0</type>
    <description>carrier</description>
    <voice_mute>0</voice_mute>
    <voice_mono>0</voice_mono>
    <mindwave_unknown_field>preserve-me</mindwave_unknown_field>
    <mindwave_color>#88c0d0</mindwave_color>
    <entries>
      <entry duration="8" basefreq="144" beatfreq="24" volume_left="0.00" volume_right="0.00"/>
      <entry duration="12" basefreq="144" beatfreq="22" volume_left="0.45" volume_right="0.45"/>
      <entry duration="20" basefreq="140" beatfreq="18" volume_left="0.55" volume_right="0.55"/>
    </entries>
  </voice>
  <voice>
    <id>2</id>
    <type>1</type>
    <description>noise</description>
    <voice_mute>0</voice_mute>
    <voice_mono>1</voice_mono>
    <mindwave_color>#4c566a</mindwave_color>
    <entries>
      <entry duration="10" basefreq="0" beatfreq="0" volume_left="0.00" volume_right="0.00"/>
      <entry duration="40" basefreq="0" beatfreq="0" volume_left="0.12" volume_right="0.12"/>
    </entries>
  </voice>
</gnaural>
`

const PREPARSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>Preparse</title>
  <loops>1</loops>
  <voice>
    <id>0</id>
    <type>0</type>
    <description>gen</description>
    <entries>
      <entry type="preparse" generator="circle.exe" steps="60" duration="60"/>
    </entries>
  </voice>
</gnaural>
`

describe('formatXmlNumber (GT1.2)', () => {
  test('integers plain, decimals trimmed, no exponent', () => {
    expect(formatXmlNumber(144)).toBe('144')
    expect(formatXmlNumber(0)).toBe('0')
    expect(formatXmlNumber(0.45)).toBe('0.45')
    expect(formatXmlNumber(0.5)).toBe('0.5')
    expect(formatXmlNumber(0.1)).toBe('0.1')
    expect(formatXmlNumber(1e-7)).toBe('0') // below 6-dp precision -> 0
    expect(() => formatXmlNumber(Number.NaN)).toThrow(GTrackXmlError)
  })
})

/** NP1.1 helpers: drive a model down to the two point counts NP-D7 made legal. Both are written as
 *  loops from the END so the indices of the points still to go do not shift under them. */
function emptyVoice(model: GTrackModel, voiceId: number): void {
  const voice = model.schedule.voices.find((v) => v.id === voiceId)!
  for (let i = voice.points.length - 1; i >= 0; i -= 1) model.removePoint(voiceId, i)
}
function keepFirstPointOnly(model: GTrackModel, voiceId: number): void {
  const voice = model.schedule.voices.find((v) => v.id === voiceId)!
  for (let i = voice.points.length - 1; i >= 1; i -= 1) model.removePoint(voiceId, i)
}
/** The first `<voice>` block of a patched document, for asserting about one voice at a time. */
function firstVoiceBlock(xml: string): string {
  return xml.slice(xml.indexOf('<voice>'), xml.indexOf('</voice>'))
}

/** NP1.1: a bare GTrackVoice with the given points — the model refuses no length any more (NP-D7),
 *  so the serializer has to be asked about 0 and 1 directly. */
function shortVoice(points: readonly Omit<GTrackPoint, 'id'>[]): GTrackVoice {
  return {
    id: 1, type: 'tone', typeIndex: 0, description: '', mono: false, color: null, audioFilePath: '',
    preparse: false, points: points.map((p, i) => ({ ...p, id: `sp${i}` })),
  }
}

describe('serializeVoiceEntries (GT1.2)', () => {
  test('M+1 points -> M entries; beatfreq = 2*half', () => {
    const model = new GTrackModel({
      title: '', author: '', description: '', totalTimeSec: 20, loopCount: 1,
      overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
      voices: [{
        id: 1, type: 'tone', typeIndex: 0, description: '', hidden: false, muted: false,
        mono: false, color: null, audioFilePath: '', totalDurationSec: 20, entryCount: 2,
        entries: [
          { startSec: 0, endSec: 8, durationSec: 8, baseFreqStart: 144, baseFreqEnd: 144, beatFreqHalfStart: 12, beatFreqHalfEnd: 11, volLStart: 0, volLEnd: 0.45, volRStart: 0, volREnd: 0.45 },
          { startSec: 8, endSec: 20, durationSec: 12, baseFreqStart: 144, baseFreqEnd: 140, beatFreqHalfStart: 11, beatFreqHalfEnd: 9, volLStart: 0.45, volLEnd: 0.55, volRStart: 0.45, volREnd: 0.55 },
        ],
      }],
    })
    const voice = model.schedule.voices[0]!
    expect(voice.points.length).toBe(3)
    const xml = serializeVoiceEntries(voice, '  ')
    const lines = xml.split('\n')
    expect(lines.length).toBe(2) // 3 points -> 2 entries
    expect(lines[0]).toBe('  <entry duration="8" basefreq="144" beatfreq="24" volume_left="0" volume_right="0"/>')
    expect(lines[1]).toBe('  <entry duration="12" basefreq="144" beatfreq="22" volume_left="0.45" volume_right="0.45"/>')
  })

  // new-project NP-D7 (owner п. 7): 0 and 1 points are legal states of the model now, so what the
  // FILE does with them stops being a theoretical question. These pin the format's own limits —
  // the numbers below are read off the engine, not chosen (see the round-trip block at the bottom).
  test('NP-D21: 2 and 3 points are written exactly as before — the rule reaches only a LONE point', () => {
    // The text below is the pre-NP1.6 output, spelled out rather than recomputed: the point of this
    // lock is that the new branch (`pts.length === 1`) cannot leak into any voice that has a segment.
    // The corpus and every golden hash downstream (gnaural-no-duration's CONTROL_SHA256, NP1.3's
    // «ни байта») rest on this staying true.
    const a = { timeSec: 0, baseFreq: 100, beatFreqHalf: 4, volL: 0.3, volR: 0.3 }
    const b = { timeSec: 10, baseFreq: 200, beatFreqHalf: 5, volL: 0.6, volR: 0.6 }
    const c = { timeSec: 25, baseFreq: 100, beatFreqHalf: 4, volL: 0.3, volR: 0.3 }
    const eA10 = '  <entry duration="10" basefreq="100" beatfreq="8" volume_left="0.3" volume_right="0.3"/>'
    const eB15 = '  <entry duration="15" basefreq="200" beatfreq="10" volume_left="0.6" volume_right="0.6"/>'
    const termA = '  <entry duration="0" basefreq="100" beatfreq="8" volume_left="0.3" volume_right="0.3"/>'
    const termB = '  <entry duration="0" basefreq="200" beatfreq="10" volume_left="0.6" volume_right="0.6"/>'

    expect(serializeVoiceEntries(shortVoice([a, b]), '  ', true)).toBe(eA10)
    expect(serializeVoiceEntries(shortVoice([a, b]), '  ', false)).toBe([eA10, termB].join('\n'))
    expect(serializeVoiceEntries(shortVoice([a, b, c]), '  ', true)).toBe([eA10, eB15].join('\n'))
    expect(serializeVoiceEntries(shortVoice([a, b, c]), '  ', false)).toBe([eA10, eB15, termA].join('\n'))
  })

  test('NP-D7: a voice with NO points serializes to nothing, under the wrap and without it', () => {
    const voice = shortVoice([])
    expect(serializeVoiceEntries(voice, '  ', true)).toBe('')
    expect(serializeVoiceEntries(voice, '  ', false)).toBe('')
  })

  test('NP-D21: ONE point is ONE terminal entry duration="0" — the same in both wrap modes', () => {
    const voice = shortVoice([{ timeSec: 0, baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }])
    const expected = '  <entry duration="0" basefreq="333" beatfreq="14" volume_left="0.25" volume_right="0.75"/>'
    // NP1.1 pinned the other answer here: under the wrap M+1 points make M entries, so a lone point
    // made NONE and its values were lost on save. That was a measurement of the ENGINE's limits, and
    // the engine moved: NP-D19 (NP1.5) taught it to hold a lone zero-duration entry's values for the
    // whole schedule instead of ending the schedule at zero. NP-D21 (owner п. 17: «одна точка при
    // cyclic=true может означать, что это ровный тон по всей длине записи») is the reading that
    // follows — so the wrap no longer decides whether a point survives being saved.
    expect(serializeVoiceEntries(voice, '  ', false)).toBe(expected)
    expect(serializeVoiceEntries(voice, '  ', true)).toBe(expected)
  })
})

describe('findPreparseVoiceIds (GT1.3 / GT-D9)', () => {
  test('detects voices whose entries use a preparse generator', () => {
    expect([...findPreparseVoiceIds(PREPARSE_XML)]).toEqual([0])
    expect([...findPreparseVoiceIds(STANDARD_XML)]).toEqual([]) // none
  })
})

describe('patchGnauralXml (GT1.2)', () => {
  test('replaces only <entries>; preserves comment, metadata, unknown fields, untouched voices', () => {
    const model = new GTrackModel(standardXmlAsDump())
    // Edit voice 1: change P1 base 144 -> 150.
    model.edit(() => model.setPointField(1, 1, 'baseFreq', 150))
    const out = patchGnauralXml(STANDARD_XML, model.schedule)

    expect(out).toContain('<!-- keep me: a comment that must survive the patch -->')
    expect(out).toContain('<mindwave_unknown_field>preserve-me</mindwave_unknown_field>')
    expect(out).toContain('<title>RT Test</title>')
    // Voice 1, entry 2 now has basefreq 150.
    expect(out).toContain('basefreq="150"')
    // Voice 2 (untouched) still has its original noise entries.
    expect(out).toContain('duration="40" basefreq="0" beatfreq="0" volume_left="0.12" volume_right="0.12"')
    // Structure remains valid-ish: two voices, two <entries> blocks.
    expect(out.match(/<entries>/g)?.length).toBe(2)
  })

  test('JF8.1: правка точки не трогает теги расписания (сервер сравнивает их дословно)', () => {
    // Измерено в песочнице 2026-08-04: patchGnauralXml переписывал <overallvolume_left>1.0 в 1 —
    // то же значение, другая запись. Серверный computeChangedRange сравнивает глобальные теги ТЕКСТОМ
    // и отвечал «schedule-level tags changed», отказываясь от локального патча: весь график шёл на
    // полную перерисовку с обнулением кеша плиток. Проверяем ровно то, что сравнивает сервер.
    const globals = (aXml: string): string => aXml.replace(/<voice\b[^>]*>[\s\S]*?<\/voice>/g, '')
    const xml = STANDARD_XML
      .replace('<overallvolume_left>0.85</overallvolume_left>', '<overallvolume_left>0.850</overallvolume_left>')
      .replace('<overallvolume_right>0.85</overallvolume_right>', '<overallvolume_right>0.8500</overallvolume_right>')
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setPointField(1, 1, 'baseFreq', 150))
    const out = patchGnauralXml(xml, model.schedule)
    expect(out).toContain('basefreq="150"') // правка точки записана…
    expect(globals(out)).toBe(globals(xml)) // …а теги расписания не тронуты ни на байт

    // Проверка может упасть: настоящая правка свойства всё так же доходит до файла.
    model.edit(() => model.setScheduleMeta({ overallVolL: 0.5 }), 'schedule-props')
    const edited = patchGnauralXml(xml, model.schedule)
    expect(edited).toContain('<overallvolume_left>0.5</overallvolume_left>')
    expect(edited).toContain('<overallvolume_right>0.8500</overallvolume_right>') // соседний — нет
  })

  test('bakes a preparse voice into concrete per-point entries', () => {
    // Hand-build a 2-point model for voice 0 (preparse has no usable dump here).
    const model = new GTrackModel({
      title: '', author: '', description: '', totalTimeSec: 60, loopCount: 1,
      overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
      voices: [{
        id: 0, type: 'tone', typeIndex: 0, description: 'gen', hidden: false, muted: false,
        mono: false, color: null, audioFilePath: '', totalDurationSec: 60, entryCount: 2,
        entries: [
          { startSec: 0, endSec: 30, durationSec: 30, baseFreqStart: 100, baseFreqEnd: 200, beatFreqHalfStart: 2, beatFreqHalfEnd: 3, volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5 },
          { startSec: 30, endSec: 60, durationSec: 30, baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 3, beatFreqHalfEnd: 3, volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5 },
        ],
      }],
    })
    const out = patchGnauralXml(PREPARSE_XML, model.schedule)
    expect(out).not.toContain('type="preparse"')
    expect(out).toContain('basefreq="100"')
    expect(out).toContain('beatfreq="4"') // 2*2
    expect(out.match(/<entry /g)?.length).toBe(2) // 3 points -> 2 concrete entries
  })

  test('leaves a still-preparse voice untouched (keeps its generator node)', () => {
    // A preparse-flagged (locked) voice 0 must NOT be baked by the patch.
    const pre = new GTrackModel({
      title: '', author: '', description: '', totalTimeSec: 60, loopCount: 1,
      overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
      voices: [{
        id: 0, type: 'tone', typeIndex: 0, description: 'gen', hidden: false, muted: false,
        mono: false, color: null, audioFilePath: '', totalDurationSec: 60, entryCount: 2,
        entries: [
          { startSec: 0, endSec: 30, durationSec: 30, baseFreqStart: 100, baseFreqEnd: 200, beatFreqHalfStart: 2, beatFreqHalfEnd: 3, volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5 },
          { startSec: 30, endSec: 60, durationSec: 30, baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 3, beatFreqHalfEnd: 3, volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5 },
        ],
      }],
    }, [0]) // mark voice 0 preparse
    const out = patchGnauralXml(PREPARSE_XML, pre.schedule)
    expect(out).toContain('type="preparse"') // generator node preserved
    expect(out).not.toContain('basefreq="100"') // not baked
  })

  test('preserveVoiceIds keeps a voice untouched even when edited (GT3.4 generator safety)', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setPointField(1, 1, 'baseFreq', 150))
    // Voice 1 would normally be rewritten (basefreq 150); preserving it keeps the source entries.
    const out = patchGnauralXml(STANDARD_XML, model.schedule, { preserveVoiceIds: new Set([1]) })
    expect(out).toContain('basefreq="144"') // voice 1 original entries kept
    expect(out).not.toContain('basefreq="150"') // the edit was not written back
    expect(out.match(/<entries>/g)?.length).toBe(2) // voice 2 still patched normally
  })

  // NP1.3 (NP-D6): ЭТОТ ЗАМОК ПЕРЕПИСАН. Он держал бросок «voice N from the schedule was not found
  // in the source XML»: модель не умела заводить голоса (UC-D1), поэтому расхождение множеств могло
  // быть только ошибкой вызывающего. addVoice/removeVoice (NP1.2) сделали его обычным состоянием, и
  // расхождение теперь означает работу, а не отказ. Эта модель показывает обе стороны правила сразу:
  // голоса 999 в документе нет — его блок создаётся; голосов 1 и 2 нет в модели — их блоки уходят.
  test('NP-D6: голос модели, которого нет в XML, СОЗДАЁТСЯ (прежде был бросок)', () => {
    const model = new GTrackModel({
      title: '', author: '', description: '', totalTimeSec: 1, loopCount: 1,
      overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
      voices: [{
        id: 999, type: 'tone', typeIndex: 0, description: '', hidden: false, muted: false,
        mono: false, color: null, audioFilePath: '', totalDurationSec: 1, entryCount: 1,
        entries: [{ startSec: 0, endSec: 1, durationSec: 1, baseFreqStart: 1, baseFreqEnd: 1, beatFreqHalfStart: 0, beatFreqHalfEnd: 0, volLStart: 0, volLEnd: 0, volRStart: 0, volREnd: 0 }],
      }],
    })
    const out = patchGnauralXml(STANDARD_XML, model.schedule)
    expect(voiceBlockId(extractVoiceBlock(out, 999) ?? '')).toBe(999)
    expect(extractVoiceBlock(out, 1)).toBeNull()
    expect(extractVoiceBlock(out, 2)).toBeNull()
    // Всё, что не голос, по-прежнему цело: патчер не переписывает документ, он его правит.
    // (Теги расписания приходят из модели, а она здесь собрана вручную и пуста — это JF6.4,
    // а не жизненный цикл голосов.)
    expect(out).toContain('<!-- keep me: a comment that must survive the patch -->')
    expect(out).toContain('<loops>1</loops>')
  })

  // --- VNC3.2 (F-0027): voice-level поля доезжают до файла --------------------------------------
  // До 2026-08-20 патчер писал только <entries>: переименование и mono НИКОГДА не попадали в файл,
  // дамп нашей же записи нёс старые значения, и post-save REBASE молча их воскрешал (механизм
  // F-0027, снят пробником probe-voice-name-commit).

  /** Оболочка голоса — то, что серверный computeChangedRange сравнивает ДОСЛОВНО. */
  const shellOf = (aXml: string, aVoiceId: number): string =>
    (extractVoiceBlock(aXml, aVoiceId) ?? '').replace(/<entries\b[\s\S]*?<\/entries>|<entries\b[^>]*\/>/, '<entries/>')

  test('VNC3.2: переименование голоса записывается в его <description> (с экранированием), чужой голос не тронут', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setVoiceDescription(1, 'renamed & <checked>'), 'voice-name')
    const out = patchGnauralXml(STANDARD_XML, model.schedule)
    expect(extractVoiceBlock(out, 1)).toContain('<description>renamed &amp; &lt;checked&gt;</description>')
    expect(extractVoiceBlock(out, 2)).toContain('<description>noise</description>') // сосед не тронут
    expect(out).toContain('<schedule_description>round-trip</schedule_description>') // тег расписания цел
  })

  test('VNC3.2: тумблер mono записывается в <voice_mono>', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setVoiceMono(1, true), 'voice-mono')
    const out = patchGnauralXml(STANDARD_XML, model.schedule)
    expect(extractVoiceBlock(out, 1)).toContain('<voice_mono>1</voice_mono>')
    expect(extractVoiceBlock(out, 2)).toContain('<voice_mono>1</voice_mono>') // у соседа так и было
  })

  test('VNC3.2: правка точки не трогает оболочку голоса ни на байт (дисциплина JF8.1 для голосов)', () => {
    // computeChangedRange сравнивает оболочку голоса текстом: no-op-перезапись <description> или
    // <voice_mono> объявила бы «settings outside the entries changed» и уронила кэши плиток.
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setPointField(1, 1, 'baseFreq', 150))
    const out = patchGnauralXml(STANDARD_XML, model.schedule)
    expect(shellOf(out, 1)).toBe(shellOf(STANDARD_XML, 1))
    expect(shellOf(out, 2)).toBe(shellOf(STANDARD_XML, 2))
  })
})

// --- PVF1.1 (F-0036): имя PCM-голоса — ССЫЛКА НА ФАЙЛ, а не подпись -----------------------------
//
// У голоса `vtPCM` (`<type>2</type>`) тег <description> — адрес wav: GnauralSchedule.pas:790-802
// превращает его в voice.AudioFilePath (абсолютный проверяется FileExists, относительный
// разворачивается от baseDir и обязан остаться под ним). Шаг VNC3.2 научил патчер писать
// <description> — и набранное в поле «Название голоса» имя стало затирать путь к звуку (F-0036,
// регресс e39b598). Замок стоит там, где байт теряется: в самом патчере.
//
// Фикстура — настоящей формы корпуса ForestMeditation: корень <schedule>, <description> ПЕРЕД
// <id>/<type>, без отступов. Форма важна: правило читается из XML-тела голоса, а порядок тегов и
// отступы в нём не такие, как в STANDARD_XML.

const PCM_XML = `<!-- See http://gnaural.sourceforge.net -->
<schedule>
<gnauralfile_version>1.20101006</gnauralfile_version>
<title>Forest Sounds</title>
<schedule_description>Meditation beats mixed with forest sounds</schedule_description>
<author>Gnaural</author>
<totaltime>60</totaltime>
<voicecount>2</voicecount>
<loops>1</loops>
<overallvolume_left>1</overallvolume_left>
<overallvolume_right>1</overallvolume_right>
<stereoswap>0</stereoswap>
<voice>
<description>Meditative voice</description>
<id>0</id>
<type>0</type>
<voice_state>1</voice_state>
<voice_hide>0</voice_hide>
<voice_mute>0</voice_mute>
<voice_mono>0</voice_mono>
<entrycount>2</entrycount>
<entries>
<entry duration="30" basefreq="262" beatfreq="8" volume_left="0.7" volume_right="0.7"/>
<entry duration="30" basefreq="262" beatfreq="8" volume_left="0.7" volume_right="0.7"/>
</entries>
</voice>
<voice>
<description>00Nature.wav</description>
<id>1</id>
<type>2</type>
<voice_state>0</voice_state>
<voice_hide>0</voice_hide>
<voice_mute>0</voice_mute>
<voice_mono>0</voice_mono>
<entrycount>2</entrycount>
<entries>
<entry duration="30" basefreq="0" beatfreq="0" volume_left="0.1" volume_right="0.1"/>
<entry duration="30" basefreq="0" beatfreq="0" volume_left="0.1" volume_right="0.1"/>
</entries>
</voice>
</schedule>
`

/** Дамп PCM_XML — ровно то, что отдаёт Gnaural.exe --dump-schedule: у PCM-голоса `typeIndex` 2,
 *  `type` 'pcm' (GnauralSchedule.pas:186), а `audioFilePath` — разрешённый парсером путь к wav. */
function pcmXmlAsDump(): GnauralScheduleData {
  const flat = (aStart: number, aBase: number, aHalf: number, aVol: number): GnauralScheduleEntry => ({
    startSec: aStart, endSec: aStart + 30, durationSec: 30,
    baseFreqStart: aBase, baseFreqEnd: aBase, beatFreqHalfStart: aHalf, beatFreqHalfEnd: aHalf,
    volLStart: aVol, volLEnd: aVol, volRStart: aVol, volREnd: aVol,
  })
  return {
    title: 'Forest Sounds', author: 'Gnaural', description: 'Meditation beats mixed with forest sounds',
    totalTimeSec: 60, loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 2,
    voices: [
      {
        id: 0, type: 'binaural', typeIndex: 0, description: 'Meditative voice', hidden: false,
        muted: false, mono: false, color: null, audioFilePath: '', totalDurationSec: 60,
        entryCount: 2, entries: [flat(0, 262, 4, 0.7), flat(30, 262, 4, 0.7)],
      },
      {
        id: 1, type: 'pcm', typeIndex: 2, description: '00Nature.wav', hidden: false,
        muted: false, mono: false, color: null,
        audioFilePath: 'C:\\corpus\\ForestMeditation\\00Nature.wav', totalDurationSec: 60,
        entryCount: 2, entries: [flat(0, 0, 0, 0.1), flat(30, 0, 0, 0.1)],
      },
    ],
  }
}

/** Тот же дамп, но парсер НЕ распознал тип второго голоса (нечитаемый/отсутствующий <type>):
 *  он приходит обычным binaural. PVF-D7: решает консервативная сторона — XML-тело голоса. */
function pcmDumpWithVoice1Type(aType: string, aTypeIndex: number): GnauralScheduleData {
  const base = pcmXmlAsDump()
  return {
    ...base,
    voices: base.voices.map((v) => (v.id === 1 ? { ...v, type: aType, typeIndex: aTypeIndex, audioFilePath: '' } : v)),
  }
}

describe('PCM-голос: <description> — путь к wav, переименование его не трогает (PVF1.1, F-0036)', () => {
  test('набранное имя НЕ затирает путь к wav', () => {
    const model = new GTrackModel(pcmXmlAsDump())
    model.edit(() => model.setVoiceDescription(1, 'Лес'), 'voice-name')
    const out = patchGnauralXml(PCM_XML, model.schedule)
    const block = extractVoiceBlock(out, 1) ?? ''
    expect(block).toContain('<description>00Nature.wav</description>') // путь цел
    expect(block).not.toContain('Лес') // подписи в этом теге не бывает
  })

  test('PVF-D7: <type> отсутствует — голос считается PCM (не дать переименовать дешевле, чем потерять путь)', () => {
    const xml = PCM_XML.replace('<type>2</type>\n', '')
    const model = new GTrackModel(pcmDumpWithVoice1Type('binaural', 0))
    model.edit(() => model.setVoiceDescription(1, 'Лес'), 'voice-name')
    const block = extractVoiceBlock(patchGnauralXml(xml, model.schedule), 1) ?? ''
    expect(block).toContain('<description>00Nature.wav</description>')
    expect(block).not.toContain('Лес')
  })

  test('PVF-D7: <type> нечитаем — тоже PCM', () => {
    const xml = PCM_XML.replace('<type>2</type>', '<type>corrupted</type>')
    const model = new GTrackModel(pcmDumpWithVoice1Type('binaural', 0))
    model.edit(() => model.setVoiceDescription(1, 'Лес'), 'voice-name')
    const block = extractVoiceBlock(patchGnauralXml(xml, model.schedule), 1) ?? ''
    expect(block).toContain('<description>00Nature.wav</description>')
    expect(block).not.toContain('Лес')
  })

  test('не-PCM переименовывается по-прежнему (VNC3.2 не отменяется)', () => {
    const model = new GTrackModel(pcmXmlAsDump())
    model.edit(() => model.setVoiceDescription(0, 'Другое имя'), 'voice-name')
    const block = extractVoiceBlock(patchGnauralXml(PCM_XML, model.schedule), 0) ?? ''
    expect(block).toContain('<description>Другое имя</description>')
  })

  test('PVF4.2: ПЕРЕУКАЗАНИЕ на другой файл доезжает — ссылка, подкреплённая разрешённым путём', () => {
    // Законная половина вердикта владельца: «переименовать можно, если есть файл с новым именем».
    // Ворота (applyAudioFileRef) фиксируют ссылку ВМЕСТЕ с путём, который вернул парсер, — и патчер
    // отличает такую пару от набранной подписи, у которой разрешённого пути нет.
    const model = new GTrackModel(pcmXmlAsDump())
    model.edit(
      () => model.setVoiceAudioRef(1, '01Nature.wav', 'C:\\corpus\\ForestMeditation\\01Nature.wav'),
      'voice-name',
    )
    const block = extractVoiceBlock(patchGnauralXml(PCM_XML, model.schedule), 1) ?? ''
    expect(block).toContain('<description>01Nature.wav</description>')
  })

  test('PVF4.2: пара, которая НЕ сходится, не пишется — подпись рядом со старым путём', () => {
    // Тот самый F-0036 через чёрный ход: имя сменили, а разрешённый путь остался от ПРЕЖНЕГО файла.
    const model = new GTrackModel(pcmXmlAsDump())
    model.edit(() => model.setVoiceDescription(1, 'Лес'), 'voice-name')
    const block = extractVoiceBlock(patchGnauralXml(PCM_XML, model.schedule), 1) ?? ''
    expect(block).toContain('<description>00Nature.wav</description>')
  })

  test('у PCM-голоса mono и точки доезжают до файла — заперт ровно один тег', () => {
    const model = new GTrackModel(pcmXmlAsDump())
    model.edit(() => model.setVoiceMono(1, true), 'voice-mono')
    model.edit(() => model.setPointField(1, 1, 'volL', 0.4))
    const block = extractVoiceBlock(patchGnauralXml(PCM_XML, model.schedule), 1) ?? ''
    expect(block).toContain('<voice_mono>1</voice_mono>')
    expect(block).toContain('volume_left="0.4"')
    expect(block).toContain('<description>00Nature.wav</description>')
  })
})

// --- Integration round-trip through the real Gnaural.exe (no exe: red; GNAURAL_EXE_LOCKS=skip) ---

const EXE = resolveGnauralExecutablePath().gnauralExePath
const HAS_EXE = gnauralExeLocksEnabled('gtrack-xml.test.ts')

/** NP7.8: явный срок каждого теста с exe — та же граница, что у соседних exe-наборов
 *  (gnaural-no-duration, gnaural-cyclic, server/gnaural-rand-jump: 60 с на вызов движка). Работы
 *  в этих тестах на десятки–сотни миллисекунд, но каждый — это запуск процессов, а под нагрузкой
 *  полного прогона запуск стоит секунды: соседний тест того же рода (gnaural-no-duration, четыре
 *  запуска) 2026-09-26 в полном `bun test ui` упал по умолчательным 5 с bun. Граница — отказ, а не
 *  ожидание: дольше висит только дефект, а не медленная машина. */
const EXE_TEST_TIMEOUT_MS = 60_000

function dumpFile(filePath: string): GnauralScheduleData {
  const proc = Bun.spawnSync([EXE, '--dump-schedule', filePath], { cwd: dirname(EXE) })
  if (proc.exitCode !== 0) {
    throw new Error(`dump failed (${proc.exitCode}): ${proc.stderr.toString()}`)
  }
  return JSON.parse(proc.stdout.toString()) as GnauralScheduleData
}

/** NP1.1: `--validate-strict` on a document — the SAME check the XML hatch runs through the server
 *  (use-track-editor.askGnaural). The editor stopped judging a voice by its point count (NP-D7) and
 *  defers to this, so what it reports is now part of the contract and belongs in a test. */
interface StrictIssue { readonly voiceId: number; readonly entryIndex: number; readonly code: string }
function validateFile(filePath: string): { ok: boolean; issues: StrictIssue[] } {
  const proc = Bun.spawnSync([EXE, '--validate-strict', filePath], { cwd: dirname(EXE) })
  if (proc.exitCode !== 0 && proc.stdout.toString().trim() === '') {
    throw new Error(`validate failed (${proc.exitCode}): ${proc.stderr.toString()}`)
  }
  return JSON.parse(proc.stdout.toString()) as { ok: boolean; issues: StrictIssue[] }
}

// Hand-built dump equal to what Gnaural.exe --dump-schedule yields for STANDARD_XML, so the pure
// (exe-free) tests can build a model without spawning the binary. The integration block below uses
// the REAL dump instead.
function standardXmlAsDump(): GnauralScheduleData {
  return {
    title: 'RT Test', author: 'test', description: 'round-trip', totalTimeSec: 40, loopCount: 1,
    overallVolL: 0.85, overallVolR: 0.85, stereoSwap: false, voiceCount: 2,
    voices: [
      {
        id: 1, type: 'binaural', typeIndex: 0, description: 'carrier', hidden: false, muted: false,
        mono: false, color: '#88c0d0', audioFilePath: '', totalDurationSec: 40, entryCount: 3,
        entries: [
          { startSec: 0, endSec: 8, durationSec: 8, baseFreqStart: 144, baseFreqEnd: 144, beatFreqHalfStart: 12, beatFreqHalfEnd: 11, volLStart: 0, volLEnd: 0.45, volRStart: 0, volREnd: 0.45 },
          { startSec: 8, endSec: 20, durationSec: 12, baseFreqStart: 144, baseFreqEnd: 140, beatFreqHalfStart: 11, beatFreqHalfEnd: 9, volLStart: 0.45, volLEnd: 0.55, volRStart: 0.45, volREnd: 0.55 },
          { startSec: 20, endSec: 40, durationSec: 20, baseFreqStart: 140, baseFreqEnd: 140, beatFreqHalfStart: 9, beatFreqHalfEnd: 9, volLStart: 0.55, volLEnd: 0.55, volRStart: 0.55, volREnd: 0.55 },
        ],
      },
      {
        id: 2, type: 'pink_noise', typeIndex: 1, description: 'noise', hidden: false, muted: false,
        mono: true, color: '#4c566a', audioFilePath: '', totalDurationSec: 50, entryCount: 2,
        entries: [
          { startSec: 0, endSec: 10, durationSec: 10, baseFreqStart: 0, baseFreqEnd: 0, beatFreqHalfStart: 0, beatFreqHalfEnd: 0, volLStart: 0, volLEnd: 0.12, volRStart: 0, volREnd: 0.12 },
          { startSec: 10, endSec: 50, durationSec: 40, baseFreqStart: 0, baseFreqEnd: 0, beatFreqHalfStart: 0, beatFreqHalfEnd: 0, volLStart: 0.12, volLEnd: 0, volRStart: 0.12, volREnd: 0 },
        ],
      },
    ],
  }
}

describe.if(HAS_EXE)('patchGnauralXml round-trip via Gnaural.exe (GT1.2 gate)', () => {
  test('edit -> patch -> dump reproduces the edited model within tolerance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-rt-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)

      // Establish the model from the REAL dump of the source.
      const model = new GTrackModel(dumpFile(srcPath))

      // Edit voice 1: move P1 in time (8 -> 6) and change its base freq (144 -> 150).
      model.edit(() => {
        model.movePoint(1, 1, 6)
        model.setPointField(1, 1, 'baseFreq', 150)
      })
      const edited = model.schedule

      // Patch the original XML from the edited model and re-dump.
      const patched = patchGnauralXml(STANDARD_XML, edited)
      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patched)
      const reModel = new GTrackModel(dumpFile(outPath))

      // Compare every voice's points field-by-field.
      expect(reModel.schedule.voices.length).toBe(edited.voices.length)
      for (let vi = 0; vi < edited.voices.length; vi += 1) {
        const a = edited.voices[vi]!
        const b = reModel.schedule.voices[vi]!
        expect(b.id).toBe(a.id)
        expect(b.points.length).toBe(a.points.length)
        for (let pi = 0; pi < a.points.length; pi += 1) {
          const pa = a.points[pi]!
          const pb = b.points[pi]!
          expect(pb.timeSec).toBeCloseTo(pa.timeSec, 3)
          expect(pb.baseFreq).toBeCloseTo(pa.baseFreq, 3)
          expect(pb.beatFreqHalf).toBeCloseTo(pa.beatFreqHalf, 3)
          expect(pb.volL).toBeCloseTo(pa.volL, 3)
          expect(pb.volR).toBeCloseTo(pa.volR, 3)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('add/remove nodes survive the round-trip (GT1.3)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-rt2-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))

      // Voice 1 starts with 4 points (t=0,8,20,40). Insert a real kink at t=4, then remove the
      // original t=8 point (now index 2). Removing a NON-tail point keeps the flat-tail invariant
      // (last point mirrors the second-to-last) so the round-trip is exact.
      model.edit(() => {
        const idx = model.insertPoint(1, 4) // strictly inside the first segment (0..8) -> index 1
        model.setPointField(1, idx, 'baseFreq', 500) // make it a genuine vertex
      })
      model.edit(() => model.removePoint(1, 2))
      const edited = model.schedule.voices.find((v) => v.id === 1)!

      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))
      const re = new GTrackModel(dumpFile(outPath)).schedule.voices.find((v) => v.id === 1)!

      expect(re.points.length).toBe(edited.points.length)
      for (let i = 0; i < edited.points.length; i += 1) {
        expect(re.points[i]!.timeSec).toBeCloseTo(edited.points[i]!.timeSec, 3)
        expect(re.points[i]!.baseFreq).toBeCloseTo(edited.points[i]!.baseFreq, 3)
        expect(re.points[i]!.beatFreqHalf).toBeCloseTo(edited.points[i]!.beatFreqHalf, 3)
        expect(re.points[i]!.volL).toBeCloseTo(edited.points[i]!.volL, 3)
        expect(re.points[i]!.volR).toBeCloseTo(edited.points[i]!.volR, 3)
      }
      // The inserted vertex (base 500) is present.
      expect(re.points.some((p) => Math.abs(p.baseFreq - 500) < 1e-3)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  // -- new-project NP1.1/NP1.6 (NP-D7, NP-D21): what "round-trip" MEANS for 0 and 1 points --------
  //
  // A voice may now hold 0, 1 or N points, so the file has to be asked — not assumed — what it can
  // carry. Re-measured with the NP1.5 exe on 2026-09-16; every number below is read off a dump:
  //   0 points, either wrap  -> <entries></entries> -> entryCount 0, entries [] -> 0 points back.
  //   1 point,  either wrap  -> one entry duration="0" carrying the values -> 1 point back, at t=0.
  // The second line USED to have two halves: under the wrap nothing was written and the values were
  // lost. That was not a preference, it was the engine's limit — a voice whose absoluteEnd is zero
  // declared the schedule over — and NP1.5 removed it (NP-D19): such an entry is now held as a flat
  // tone for the whole schedule. NP-D21 is the owner's reading of the state that limit had made
  // unrepresentable (п. 17: «одна точка при cyclic=true может означать, что это ровный тон по всей
  // длине записи»), so the two wrap modes now write and read a lone point identically. What the
  // dump itself says about such an entry is the same in both modes too (endSec = 0, *End = *Start),
  // which is exactly why the reader may not synthesize the wrap's tail point for it.

  test('NP-D7: a voice emptied to ZERO points survives the round-trip as an empty voice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np11-empty-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      model.edit(() => emptyVoice(model, 1))
      expect(model.schedule.voices.find((v) => v.id === 1)!.points).toEqual([])

      const patched = patchGnauralXml(STANDARD_XML, model.schedule)
      expect(patched).toContain('<entries></entries>')
      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patched)

      const re = new GTrackModel(dumpFile(outPath))
      expect(re.schedule.voices.find((v) => v.id === 1)!.points).toEqual([])
      // The neighbouring voice is untouched by its neighbour's emptiness.
      const v2 = re.schedule.voices.find((v) => v.id === 2)!
      expect(v2.points.map((p) => p.timeSec)).toEqual(
        model.schedule.voices.find((v) => v.id === 2)!.points.map((p) => p.timeSec),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('NP-D19: an empty voice is VALID — the engine no longer calls it `no-entry`', () => {
    // NP1.1 wrote this lock the other way round: `<entries></entries>` was a finding (`no-entry`),
    // and use-track-editor leaned on that refusal after dropping its own `< 2 points` rule. NP-D19
    // (owner 2026-09-16: «Пустой голос не должен ронять движок») reverses the engine's answer — an
    // empty voice is a legitimate state, the state a new project starts from, and the synth simply
    // keeps it silent. The CONTRACT the lock guards is unchanged: what --validate-strict says about
    // an emptied voice is exactly what the XML hatch will accept. Only the answer moved.
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np11-val-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      model.edit(() => emptyVoice(model, 1))
      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))

      const report = validateFile(outPath)
      expect(report.ok).toBe(true)
      expect(report.issues).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('NP-D7 + JF-D16: ONE point round-trips with the wrap OFF — its own values, at t=0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np11-one-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      model.edit(() => model.setCyclic(false))
      model.edit(() => model.setPointFields(1, 0, { baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }))
      model.edit(() => keepFirstPointOnly(model, 1))
      expect(model.schedule.voices.find((v) => v.id === 1)!.points.length).toBe(1)

      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))
      // The engine accepts it — a zero-duration terminal entry is not a finding (JF-D16).
      expect(validateFile(outPath).issues.some((i) => i.voiceId === 1)).toBe(false)

      const re = new GTrackModel(dumpFile(outPath))
      expect(re.schedule.cyclic).toBe(false)
      const pts = re.schedule.voices.find((v) => v.id === 1)!.points
      expect(pts.length).toBe(1)
      // Times are DURATIONS in the file, so the lone point is at 0 whatever it was — the same
      // reason appendPoint refuses a point before the first one (NP-D7).
      expect(pts[0]!.timeSec).toBe(0)
      expect(pts[0]!.baseFreq).toBeCloseTo(333, 3)
      expect(pts[0]!.beatFreqHalf).toBeCloseTo(7, 3)
      expect(pts[0]!.volL).toBeCloseTo(0.25, 3)
      expect(pts[0]!.volR).toBeCloseTo(0.75, 3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('NP-D21: ONE point UNDER the wrap round-trips too — the same entry, the same values, t=0', () => {
    // The lock NP1.1 wrote here said the opposite: the patch produced `<entries></entries>` and the
    // point read back as none. Both halves moved, and in this order — NP1.5 taught the ENGINE to
    // hold such a voice (NP-D19), and only then did NP-D21 let the editor write one. The assertions
    // are deliberately the twin of the wrap-OFF test above: if the two modes ever diverge again for
    // a lone point, one of this pair goes red.
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np16-onecyc-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      model.edit(() => model.setPointFields(1, 0, { baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }))
      model.edit(() => keepFirstPointOnly(model, 1)) // wrap left ON
      const kept = model.schedule.voices.find((v) => v.id === 1)!.points
      expect(kept.length).toBe(1)
      // JF7.6's mirror needs a tail to mirror; a lone point keeps its own values through commit.
      expect(kept[0]!.baseFreq).toBe(333)

      const patched = patchGnauralXml(STANDARD_XML, model.schedule)
      expect(patched).not.toContain('<entries></entries>')
      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patched)
      // The engine accepts it, exactly as it accepts the wrap-off form (NP1.5).
      expect(validateFile(outPath).issues.some((i) => i.voiceId === 1)).toBe(false)

      const re = new GTrackModel(dumpFile(outPath))
      expect(re.schedule.cyclic).toBe(true) // still an ordinary cyclic file — no flag tag was added
      const pts = re.schedule.voices.find((v) => v.id === 1)!.points
      // ONE point, not two: the dump reports endSec = 0 with *End = *Start for a lone zero-duration
      // entry, so synthesizing the wrap's tail point would put a twin on top of it.
      expect(pts.length).toBe(1)
      expect(pts[0]!.timeSec).toBe(0)
      expect(pts[0]!.baseFreq).toBeCloseTo(333, 3)
      expect(pts[0]!.beatFreqHalf).toBeCloseTo(7, 3)
      expect(pts[0]!.volL).toBeCloseTo(0.25, 3)
      expect(pts[0]!.volR).toBeCloseTo(0.75, 3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('NP-D21 end to end: appendPoint into an EMPTY voice under the wrap keeps its values', () => {
    // The gesture a new project starts from (NP-D7: `appendPoint(voiceId, 0, values)`), run in the
    // mode a new project is in — the wrap ON. Two places could eat the values and neither shows up
    // in a serializer unit test: commitEdit's mirrorCyclicTail (it must leave a lone point alone),
    // and the save, which until NP-D21 wrote no entry at all.
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np16-append-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      model.edit(() => emptyVoice(model, 1))
      model.edit(() => model.appendPoint(1, 0, { baseFreq: 210, beatFreqHalf: 6, volL: 0.4, volR: 0.6 }))
      const made = model.schedule.voices.find((v) => v.id === 1)!.points
      expect(made.length).toBe(1)
      expect(made[0]!.baseFreq).toBe(210)
      expect(made[0]!.volL).toBe(0.4)
      expect(made[0]!.volR).toBe(0.6)

      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))
      expect(validateFile(outPath).issues.some((i) => i.voiceId === 1)).toBe(false)

      const pts = new GTrackModel(dumpFile(outPath)).schedule.voices.find((v) => v.id === 1)!.points
      expect(pts.map((p) => p.timeSec)).toEqual([0])
      expect(pts[0]!.baseFreq).toBeCloseTo(210, 3)
      expect(pts[0]!.beatFreqHalf).toBeCloseTo(6, 3)
      expect(pts[0]!.volL).toBeCloseTo(0.4, 3)
      expect(pts[0]!.volR).toBeCloseTo(0.6, 3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('NP-D7 end to end: empty a voice, appendPoint it back, and the file agrees', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np11-append-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      // Wrap off first: the second point is the tail, and under the wrap a tail cannot keep its own
      // values (JF7.6) — that would be measuring the mirror, not the append.
      model.edit(() => model.setCyclic(false))
      model.edit(() => emptyVoice(model, 1))
      // The first point of an empty voice may only be at 0; the second may only be after it.
      model.edit(() => model.appendPoint(1, 0, { baseFreq: 210, beatFreqHalf: 6, volL: 0.4, volR: 0.6 }))
      model.edit(() => model.appendPoint(1, 30, { baseFreq: 190, beatFreqHalf: 4, volL: 0.1, volR: 0.2 }))

      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))
      expect(validateFile(outPath).issues.some((i) => i.voiceId === 1)).toBe(false)

      const pts = new GTrackModel(dumpFile(outPath)).schedule.voices.find((v) => v.id === 1)!.points
      expect(pts.map((p) => p.timeSec)).toEqual([0, 30])
      expect(pts[0]!.baseFreq).toBeCloseTo(210, 3)
      expect(pts[0]!.beatFreqHalf).toBeCloseTo(6, 3)
      expect(pts[0]!.volL).toBeCloseTo(0.4, 3)
      expect(pts[0]!.volR).toBeCloseTo(0.6, 3)
      expect(pts[1]!.baseFreq).toBeCloseTo(190, 3)
      expect(pts[1]!.beatFreqHalf).toBeCloseTo(4, 3)
      expect(pts[1]!.volL).toBeCloseTo(0.1, 3)
      expect(pts[1]!.volR).toBeCloseTo(0.2, 3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)
})

// track-editor TE5.1 (TE-D12): the per-voice XML escape hatch. The rule the owner stated is that only
// the CURRENT voice's XML takes part — so these pin both halves: what is shown is one voice's block,
// and what is accepted must still be that same voice.
// TE5.5 (owner: «entrycount… должен формироваться автоматически при сохранении файла»). Measured on
// the owner's presets: 11 of 12 agree with their entries, and the one that does not is the file this
// editor had been saving — because the patch rewrote <entries> and left the count behind.
describe('entrycount follows the entries it counts (TE5.5)', () => {
  // STANDARD_XML carries no <entrycount>, so the fixture adds one that is deliberately WRONG — the
  // state the owner's file was in: a voice whose entries had grown under a stale count.
  const withStaleCount = STANDARD_XML.replace('<entries>', '<entrycount>1</entrycount>\n    <entries>')

  test('the tag is rewritten to the number of entries actually written', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setPointField(1, 1, 'baseFreq', 150))
    const patched = patchGnauralXml(withStaleCount, model.schedule)
    const voiceOne = patched.slice(patched.indexOf('<voice>'), patched.indexOf('</voice>'))
    expect(voiceOne.match(/<entry /gu)?.length).toBe(3)
    expect(voiceOne).toContain('<entrycount>3</entrycount>')
    expect(voiceOne).not.toContain('<entrycount>1</entrycount>')
  })

  test('a voice without the tag does not gain one — this repairs, it does not add', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setPointField(1, 1, 'baseFreq', 150))
    expect(patchGnauralXml(STANDARD_XML, model.schedule)).not.toContain('<entrycount>')
  })

  // NP-D7: the count is derived (points minus the wrap), so the two new point counts need no new
  // rule — but they are exactly where an off-by-one would hide, so they are pinned.
  test('NP-D7: an emptied voice writes <entries></entries> and a count of 0', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => emptyVoice(model, 1))
    expect(model.schedule.voices[0]!.points).toEqual([])
    const voiceOne = firstVoiceBlock(patchGnauralXml(withStaleCount, model.schedule))
    expect(voiceOne).toContain('<entries></entries>')
    expect(voiceOne.match(/<entry /gu)).toBeNull()
    expect(voiceOne).toContain('<entrycount>0</entrycount>')
  })

  test('NP-D7 + JF-D16: one point with the wrap OFF is one terminal entry, count 1', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setCyclic(false))
    model.edit(() => model.setPointFields(1, 0, { baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }))
    model.edit(() => keepFirstPointOnly(model, 1))
    const voiceOne = firstVoiceBlock(patchGnauralXml(withStaleCount, model.schedule))
    expect(voiceOne.match(/<entry /gu)?.length).toBe(1)
    expect(voiceOne).toContain('duration="0"')
    expect(voiceOne).toContain('<entrycount>1</entrycount>')
  })

  test('NP-D21: one point UNDER the wrap is that same entry and that same count 1', () => {
    // The stale tag in this fixture says 1, and 1 is the right answer here — so the count is read
    // off the entries the patch actually wrote, not off the tag that happened to agree: the entry
    // itself is asserted alongside it. (Under the old formula — points minus the wrap — this voice
    // counted 0 while writing 1, which is the off-by-one the derivation removes.)
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.setPointFields(1, 0, { baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }))
    model.edit(() => keepFirstPointOnly(model, 1))
    const voiceOne = firstVoiceBlock(patchGnauralXml(withStaleCount, model.schedule))
    expect(voiceOne.match(/<entry /gu)?.length).toBe(1)
    expect(voiceOne).toContain(
      '<entry duration="0" basefreq="333" beatfreq="14" volume_left="0.25" volume_right="0.75"/>',
    )
    expect(voiceOne).toContain('<entrycount>1</entrycount>')
  })
})

describe('voice blocks (TE5.1)', () => {
  test('extracts one voice with its tags, and nothing else', () => {
    const block = extractVoiceBlock(STANDARD_XML, 1)
    expect(block).not.toBeNull()
    expect(block!.startsWith('<voice')).toBe(true)
    expect(block!.endsWith('</voice>')).toBe(true)
    expect(block).toContain('<id>1</id>')
    // A neighbouring voice's content must not leak in.
    expect(block).not.toContain('<id>2</id>')
    // Unknown fields are inside the block, which is what makes hand-editing worth offering.
    expect(block).toContain('mindwave_unknown_field')
  })

  test('an absent voice is reported, not invented', () => {
    expect(extractVoiceBlock(STANDARD_XML, 777)).toBeNull()
    expect(replaceVoiceBlock(STANDARD_XML, 777, '<voice><id>777</id></voice>')).toBeNull()
  })

  test('reads the id out of a pasted block — the check that it is still this voice', () => {
    expect(voiceBlockId(extractVoiceBlock(STANDARD_XML, 1)!)).toBe(1)
    expect(voiceBlockId('  <voice>\n<id>42</id>\n</voice>  ')).toBe(42)
    expect(voiceBlockId('<entries></entries>')).toBeNull()
    expect(voiceBlockId('<voice><description>no id</description></voice>')).toBeNull()
  })

  test('replacing swaps that block and leaves every other byte alone', () => {
    const before = extractVoiceBlock(STANDARD_XML, 1)!
    const edited = before.replace('<description>carrier</description>', '<description>edited</description>')
    const next = replaceVoiceBlock(STANDARD_XML, 1, edited)!
    expect(next).toContain('<description>edited</description>')
    expect(next).not.toContain('<description>carrier</description>')
    // The rest of the document is byte-identical: same length delta as the block, nothing else moved.
    expect(next.length - STANDARD_XML.length).toBe(edited.length - before.length)
    expect(next).toContain('keep me: a comment that must survive the patch')
    expect(extractVoiceBlock(next, 2)).toBe(extractVoiceBlock(STANDARD_XML, 2))
  })
})

// --- new-project NP1.3 (NP-D6/NP-D8/NP-D17): ЖИЗНЕННЫЙ ЦИКЛ ГОЛОСА В ФАЙЛЕ ---------------------
//
// NP1.2 научил модель заводить и удалять голоса; файл этого не умел — блок мог только измениться.
// Здесь заперты обе новые операции и таблица типов, которой они пользуются.

/** Путь к исходнику движка — от каталога этого файла (исходник лежит в git; exe выше — через резолвер сервера). */
const PASCAL_SCHEDULE = resolve(import.meta.dir, '..', '..', 'cli', 'core', 'GnauralSchedule.pas')

/**
 * NP-D8: те же семь типов, но прочитанные из ПАСКАЛЯ — из перечисления `TVoiceType` (номера) и из
 * `voiceTypeToJsonName` (имена). Это и есть замок: TS-константа VOICE_TYPES — копия факта, который
 * живёт в движке, и правка движка без правки копии обязана краснеть здесь, а не проявляться
 * молчаливым откатом типа к binaural (GnauralSchedule.pas:765-769).
 */
function pascalVoiceTypeFacts(): {
  table: { index: number; name: string }[]
  acceptedRange: { min: number; max: number }
} {
  const src = readFileSync(PASCAL_SCHEDULE, 'utf8')
  const enumBlock = /TVoiceType\s*=\s*\(([\s\S]*?)\)\s*;/.exec(src)
  if (enumBlock === null) throw new Error('TVoiceType enum not found in GnauralSchedule.pas')
  const indexBySymbol = new Map<string, number>()
  for (const m of (enumBlock[1] ?? '').matchAll(/(vt\w+)\s*=\s*(\d+)/g)) {
    indexBySymbol.set(m[1]!, Number(m[2]))
  }
  const fn = /function voiceTypeToJsonName[\s\S]*?\bend;/.exec(src)
  if (fn === null) throw new Error('voiceTypeToJsonName not found in GnauralSchedule.pas')
  const table: { index: number; name: string }[] = []
  // Ветка `else Result := 'unknown'` сюда не попадает: у неё нет метки `vtX:` — и не должна,
  // это не тип, а ответ на его отсутствие.
  for (const m of fn[0].matchAll(/(vt\w+)\s*:\s*\r?\n?\s*Result\s*:=\s*'([^']*)'/g)) {
    const index = indexBySymbol.get(m[1]!)
    if (index === undefined) throw new Error(`voiceTypeToJsonName names ${m[1]}, the enum does not`)
    table.push({ index, name: m[2]! })
  }
  // Читатель принимает ровно этот диапазон, всё вне него молча становится binaural (:765-769).
  const range = /typeInt\s*>=\s*Ord\((vt\w+)\)\)\s*and\s*\(typeInt\s*<=\s*Ord\((vt\w+)\)/.exec(src)
  if (range === null) throw new Error('the <type> range check was not found in parseVoiceNode')
  const min = indexBySymbol.get(range[1]!)
  const max = indexBySymbol.get(range[2]!)
  if (min === undefined || max === undefined) throw new Error('the <type> range names an unknown symbol')
  return { table, acceptedRange: { min, max } }
}

describe('VOICE_TYPES синхронна с GnauralSchedule.pas (NP-D8)', () => {
  test('семь типов: номера и имена — те же, что у движка, и в том же порядке', () => {
    const facts = pascalVoiceTypeFacts()
    expect(facts.table.length).toBe(7) // если движок завёл восьмой — это не «поправить число»
    expect(VOICE_TYPES.map((t) => ({ index: t.index, name: t.name }))).toEqual(facts.table)
  })

  test('позиция в таблице ЕСТЬ номер типа — на этом стоит адресация по индексу', () => {
    VOICE_TYPES.forEach((t, i) => expect(t.index).toBe(i))
  })

  test('таблица покрывает ровно тот диапазон <type>, который принимает читатель', () => {
    const { acceptedRange } = pascalVoiceTypeFacts()
    expect(VOICE_TYPES[0]!.index).toBe(acceptedRange.min)
    expect(VOICE_TYPES[VOICE_TYPES.length - 1]!.index).toBe(acceptedRange.max)
  })

  test('PCM_TYPE_INDEX выведен из таблицы, а не написан рядом', () => {
    expect(VOICE_TYPES[PCM_TYPE_INDEX]!.name).toBe('pcm')
  })
})

/** Голос «как из модели»: поля по умолчанию плюс то, что нужно тесту. */
function madeVoice(over: Partial<GTrackVoice>): GTrackVoice {
  return {
    id: 7, type: 'binaural', typeIndex: 0, description: '', mono: false, color: null,
    audioFilePath: '', preparse: false, points: [], ...over,
  }
}

/** Точки с идентификаторами — модель их чеканит сама, а прямой вызов сериализатора нет. */
function pts(list: readonly Omit<GTrackPoint, 'id'>[]): GTrackPoint[] {
  return list.map((p, i) => ({ ...p, id: `np13-${i}` }))
}

/**
 * NP1.3: три точки, ЗАМКНУТЫЕ в петлю — значения последней равны значениям первой.
 *
 * Не подгонка под допуск, а форма, которую формат умеет хранить под обёрткой: `calibrateVoice`
 * (GnauralSchedule.pas:720-730) берёт конец последней записи из НАЧАЛА первой, поэтому у незамкнутого
 * голоса дамп вернёт последнюю точку со значениями первой. Измерено этим же exe на STANDARD_XML:
 * последняя запись (`basefreq="140"`) приходит из дампа с `baseFreqEnd: 144` — значением нулевой.
 */
function loopPoints(base: number, half: number, vol: number): Omit<GTrackPoint, 'id' | 'serial'>[] {
  return [
    { timeSec: 0, baseFreq: base, beatFreqHalf: half, volL: vol, volR: vol },
    { timeSec: 10, baseFreq: base + 20, beatFreqHalf: half + 1, volL: vol / 2, volR: vol / 2 },
    { timeSec: 20, baseFreq: base, beatFreqHalf: half, volL: vol, volR: vol },
  ]
}

/** Порядок голосов в ФАЙЛЕ — он же порядок дампа, он же адресация mute (NP-D17). */
function voiceIdsInFile(xml: string): number[] {
  return [...xml.matchAll(/<voice\b[^>]*>([\s\S]*?)<\/voice>/g)]
    .map((m) => /<id>\s*(-?\d+)\s*<\/id>/.exec(m[1] ?? ''))
    .map((m) => (m === null ? Number.NaN : Number(m[1])))
}

/** Спецификация нового голоса для model.addVoice — всё поле за полем, умолчаний модель не имеет. */
function addSpec(description: string, typeIndex = 0, mono = false, color: string | null = null) {
  return {
    type: VOICE_TYPES[typeIndex]!.name, typeIndex, description, mono, color, audioFilePath: '',
    points: loopPoints(120, 5, 0.4),
  }
}

const EMPTY_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>Empty</title>
  <author>test</author>
  <loops>1</loops>
</gnaural>
`

function emptyXmlAsDump(): GnauralScheduleData {
  return {
    title: 'Empty', author: 'test', description: '', totalTimeSec: 0, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 0, voices: [],
  }
}

describe('serializeVoiceBlock (NP1.3, NP-D6)', () => {
  test('порядок тегов и отступы — как в файле, который писали руками', () => {
    const voice = madeVoice({
      id: 7, type: 'pink_noise', typeIndex: 1, description: 'шум & <x>', mono: true, color: '#4c566a',
      points: pts([
        { timeSec: 0, baseFreq: 100, beatFreqHalf: 4, volL: 0.3, volR: 0.3 },
        { timeSec: 10, baseFreq: 100, beatFreqHalf: 4, volL: 0.3, volR: 0.3 },
      ]),
    })
    // Отступ `<voice>` — это и есть один шаг: голос лежит прямым ребёнком корня. STANDARD_XML: 2/4/6.
    expect(serializeVoiceBlock(voice, true, '  ')).toBe([
      '<voice>',
      '    <id>7</id>',
      '    <type>1</type>',
      '    <description>шум &amp; &lt;x&gt;</description>',
      '    <voice_mute>0</voice_mute>',
      '    <voice_mono>1</voice_mono>',
      '    <mindwave_color>#4c566a</mindwave_color>',
      '    <entries>',
      '      <entry duration="10" basefreq="100" beatfreq="8" volume_left="0.3" volume_right="0.3"/>',
      '    </entries>',
      '  </voice>',
    ].join('\n'))
  })

  test('без цвета тега нет (пустой тег дамп прочитал бы как цвет), без точек — <entries></entries>', () => {
    const block = serializeVoiceBlock(madeVoice({ id: 0 }), true, '')
    expect(block).not.toContain('mindwave_color')
    expect(block).toContain('<entries></entries>')
    // Отступа в документе нет — и в блоке его нет: шаг берётся из документа, а не выдумывается.
    expect(block).toBe('<voice>\n<id>0</id>\n<type>0</type>\n<description></description>\n' +
      '<voice_mute>0</voice_mute>\n<voice_mono>0</voice_mono>\n<entries></entries>\n</voice>')
  })

  test('TE5.5: <entrycount> новому блоку не пишется — патчер чинит тег, а не заводит его', () => {
    expect(serializeVoiceBlock(madeVoice({ points: pts(loopPoints(100, 4, 0.5).map((p) => p)) }), true, '  '))
      .not.toContain('entrycount')
  })

  test('JF-D16: без обёртки у последней точки своя терминальная запись', () => {
    const voice = madeVoice({
      points: pts([
        { timeSec: 0, baseFreq: 100, beatFreqHalf: 4, volL: 0.3, volR: 0.3 },
        { timeSec: 10, baseFreq: 200, beatFreqHalf: 5, volL: 0.6, volR: 0.6 },
      ]),
    })
    expect(serializeVoiceBlock(voice, false, '  ').match(/<entry /gu)?.length).toBe(2)
    expect(serializeVoiceBlock(voice, true, '  ').match(/<entry /gu)?.length).toBe(1)
  })

  test('NP-D21: у ОДНОТОЧЕЧНОГО голоса запись есть в обеих обёртках — блок правила не заводит', () => {
    // Блок не решает про точки ничего сам (см. комментарий в serializeVoiceBlock), и этот замок
    // существует, чтобы так и осталось: голос, который владелец только что завёл и поставил ему
    // одну точку, обязан приехать в НОВЫЙ блок со своими значениями, а не пустым <entries>.
    const voice = madeVoice({
      id: 9, points: pts([{ timeSec: 0, baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }]),
    })
    const entry = '      <entry duration="0" basefreq="333" beatfreq="14" volume_left="0.25" volume_right="0.75"/>'
    for (const cyclic of [true, false]) {
      const block = serializeVoiceBlock(voice, cyclic, '  ')
      expect(block.match(/<entry /gu)?.length).toBe(1)
      expect(block).toContain(entry)
      expect(block).not.toContain('<entries></entries>')
    }
    // А голос БЕЗ точек по-прежнему пишет пустой тег — правило NP-D21 про одну точку, не про ноль.
    expect(serializeVoiceBlock(madeVoice({ id: 9 }), true, '  ')).toContain('<entries></entries>')
  })

  test('PVF (F-0036): у PCM-голоса <description> — адрес wav, а не подпись', () => {
    // Ссылка, подкреплённая разрешённым путём: пишется она (относительная — расписание переносимо).
    const backed = madeVoice({
      typeIndex: PCM_TYPE_INDEX, type: 'pcm', description: '00Nature.wav',
      audioFilePath: 'C:\\corpus\\ForestMeditation\\00Nature.wav',
    })
    expect(serializeVoiceBlock(backed, true, '  ')).toContain('<description>00Nature.wav</description>')
    // Разрешённого пути нет — писать нечего, кроме самой ссылки.
    const bare = madeVoice({ typeIndex: PCM_TYPE_INDEX, type: 'pcm', description: 'sound\\bell.wav' })
    expect(serializeVoiceBlock(bare, true, '  ')).toContain('<description>sound\\bell.wav</description>')
    // Пара НЕ сходится (подпись рядом с чужим путём): в новом блоке нечего беречь, и молчащий
    // голос хуже неудобного имени — пишется путь, который точно ведёт к звуку.
    const mismatched = madeVoice({
      typeIndex: PCM_TYPE_INDEX, type: 'pcm', description: 'Лес',
      audioFilePath: 'C:\\corpus\\ForestMeditation\\00Nature.wav',
    })
    expect(serializeVoiceBlock(mismatched, true, '  '))
      .toContain('<description>C:\\corpus\\ForestMeditation\\00Nature.wav</description>')
  })
})

describe('patchGnauralXml: добавление и удаление блоков (NP1.3, NP-D6/NP-D17)', () => {
  test('NP-D17: новый голос встаёт в файле на ту же позицию, что в модели', () => {
    const front = new GTrackModel(standardXmlAsDump())
    front.edit(() => front.addVoice(addSpec('первым', 0), 0), 'voice-add')
    expect(voiceIdsInFile(patchGnauralXml(STANDARD_XML, front.schedule))).toEqual([3, 1, 2])

    const middle = new GTrackModel(standardXmlAsDump())
    middle.edit(() => middle.addVoice(addSpec('в середину', 0), 1), 'voice-add')
    expect(voiceIdsInFile(patchGnauralXml(STANDARD_XML, middle.schedule))).toEqual([1, 3, 2])

    const tail = new GTrackModel(standardXmlAsDump())
    tail.edit(() => tail.addVoice(addSpec('в конец', 0)), 'voice-add')
    expect(voiceIdsInFile(patchGnauralXml(STANDARD_XML, tail.schedule))).toEqual([1, 2, 3])
  })

  test('несколько новых голосов подряд ложатся в порядке модели', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.addVoice(addSpec('A'), 0), 'voice-add') // id 3 -> [3,1,2]
    model.edit(() => model.addVoice(addSpec('B'), 2), 'voice-add') // id 4 -> [3,1,4,2]
    model.edit(() => model.addVoice(addSpec('C')), 'voice-add')    // id 5 -> [3,1,4,2,5]
    expect(model.schedule.voices.map((v) => v.id)).toEqual([3, 1, 4, 2, 5])
    expect(voiceIdsInFile(patchGnauralXml(STANDARD_XML, model.schedule))).toEqual([3, 1, 4, 2, 5])
  })

  test('новый блок вписан отступом соседа и читается люком XML (TE5.1)', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.addVoice(addSpec('новый', 3, true, '#a3be8c'), 1), 'voice-add')
    const out = patchGnauralXml(STANDARD_XML, model.schedule)
    const block = extractVoiceBlock(out, 3)
    expect(block).not.toBeNull()
    expect(voiceBlockId(block!)).toBe(3)
    expect(block).toContain('<type>3</type>')
    expect(block).toContain('<description>новый</description>')
    expect(block).toContain('<voice_mono>1</voice_mono>')
    expect(block).toContain('<mindwave_color>#a3be8c</mindwave_color>')
    // Отступ соседей: `<voice>` на двух пробелах, теги на четырёх, записи на шести.
    expect(out).toContain('\n  <voice>\n    <id>3</id>\n')
    expect(out).toContain('\n      <entry duration="10" basefreq="120"')
    // Соседи не тронуты ни на байт — сравнение с ТЕМ ЖЕ патчем без добавления, чтобы мерить
    // жизненный цикл, а не обычную перезапись <entries> (она переписывает 0.00 в 0 и всегда так
    // делала: замок на это — «правка точки не трогает оболочку голоса», выше).
    const baseline = patchGnauralXml(STANDARD_XML, new GTrackModel(standardXmlAsDump()).schedule)
    expect(extractVoiceBlock(out, 1)).toBe(extractVoiceBlock(baseline, 1))
    expect(extractVoiceBlock(out, 2)).toBe(extractVoiceBlock(baseline, 2))
  })

  test('NP-D6: удалённый голос уносит свой блок — и ни строкой больше', () => {
    // Меряется РАЗНИЦА, которую вносит удаление: точка отсчёта — тот же патч без него.
    const baseline = patchGnauralXml(STANDARD_XML, new GTrackModel(standardXmlAsDump()).schedule)
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.removeVoice(1), 'voice-remove')
    const out = patchGnauralXml(STANDARD_XML, model.schedule)

    const block = extractVoiceBlock(baseline, 1)!
    const at = baseline.indexOf(block)
    const lineStart = baseline.lastIndexOf('\n', at) + 1
    // Ожидаемое считается из документа: строки блока целиком, вместе с отступом и переводом строки.
    // Пустой строки-сироты на их месте не остаётся — это и проверяет сравнение файла целиком.
    expect(out).toBe(baseline.slice(0, lineStart) + baseline.slice(at + block.length + 1))
    expect(extractVoiceBlock(out, 1)).toBeNull()
    expect(extractVoiceBlock(out, 2)).toBe(extractVoiceBlock(baseline, 2))
  })

  test('preserveVoiceIds означает «не переписывать записи», а не «не удалять»', () => {
    const model = new GTrackModel(standardXmlAsDump())
    model.edit(() => model.removeVoice(1), 'voice-remove')
    const out = patchGnauralXml(STANDARD_XML, model.schedule, { preserveVoiceIds: new Set([1]) })
    expect(extractVoiceBlock(out, 1)).toBeNull()
  })

  test('GT-D9: удалённый ГЕНЕРАТОРНЫЙ голос тоже уходит из файла вместе со своим узлом', () => {
    // Модель строится руками: дамп PREPARSE_XML запустил бы circle.exe, которого рядом нет.
    const model = new GTrackModel({
      title: 'Preparse', author: '', description: '', totalTimeSec: 60, loopCount: 1,
      overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
      voices: [{
        id: 0, type: 'binaural', typeIndex: 0, description: 'gen', hidden: false, muted: false,
        mono: false, color: null, audioFilePath: '', totalDurationSec: 60, entryCount: 1,
        entries: [{ startSec: 0, endSec: 60, durationSec: 60, baseFreqStart: 100, baseFreqEnd: 100, beatFreqHalfStart: 2, beatFreqHalfEnd: 2, volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5 }],
      }],
    }, [0]) // голос помечен preparse
    model.edit(() => model.removeVoice(0), 'voice-remove')
    const out = patchGnauralXml(PREPARSE_XML, model.schedule, { preserveVoiceIds: findPreparseVoiceIds(PREPARSE_XML) })
    expect(out).not.toContain('type="preparse"')
    expect(out).not.toContain('<voice>')
    expect(out).toContain('<title>Preparse</title>') // остальной документ цел
  })

  test('первый голос ПУСТОГО документа встаёт перед закрывающим тегом корня', () => {
    const model = new GTrackModel(emptyXmlAsDump())
    model.edit(() => model.addVoice(addSpec('единственный')), 'voice-add')
    expect(model.schedule.voices[0]!.id).toBe(0) // NP-D6: пустое расписание начинает с нуля
    const out = patchGnauralXml(EMPTY_XML, model.schedule)
    expect(voiceIdsInFile(out)).toEqual([0])
    // Отступ взят у соседей по корню (<title> на двух пробелах), блок стоит последним ребёнком.
    expect(out).toContain('  <loops>1</loops>\n  <voice>\n    <id>0</id>\n')
    expect(out.endsWith('  </voice>\n</gnaural>\n')).toBe(true)
  })

  test('JF-D16: в пустом документе без обёртки тег <mindwave_cyclic> встаёт над новым голосом', () => {
    // Порядок проходов — содержание, а не стиль: applyCyclicTag ищет ПЕРВЫЙ <voice>, а в новом
    // документе он появляется только что, на шаге вставки.
    const model = new GTrackModel(emptyXmlAsDump())
    model.edit(() => model.setCyclic(false))
    model.edit(() => model.addVoice(addSpec('единственный')), 'voice-add')
    const out = patchGnauralXml(EMPTY_XML, model.schedule)
    expect(out).toContain('  <mindwave_cyclic>0</mindwave_cyclic>\n  <voice>\n')
  })

  test('JF8.1: когда множества голосов совпадают, жизненный цикл не трогает ни байта', () => {
    // Оба новых прохода обязаны быть невидимы на обычной правке: серверный computeChangedRange
    // сравнивает документ текстом, и лишний байт стоил бы полной перерисовки с обнулением кешей.
    const model = new GTrackModel(standardXmlAsDump())
    const untouched = patchGnauralXml(STANDARD_XML, model.schedule)
    model.edit(() => model.setPointField(1, 1, 'baseFreq', 150))
    const edited = patchGnauralXml(STANDARD_XML, model.schedule)
    expect(untouched.match(/<voice\b/gu)?.length).toBe(2)
    expect(edited.match(/<voice\b/gu)?.length).toBe(2)
    expect(edited).toBe(untouched.replace('basefreq="144" beatfreq="22"', 'basefreq="150" beatfreq="22"'))
  })

  test('блок без читаемого <id> — это голос 0 парсера: ни удаления, ни второго блока', () => {
    // GnauralSchedule.pas:763 — StrToIntDef(..., 0). Такой блок попадает в дамп голосом 0, значит
    // он ЕСТЬ в модели; спросить иначе — значит дописывать ему двойника на каждом сохранении.
    const idless = STANDARD_XML.replace('    <id>1</id>\n', '')
    const dump = standardXmlAsDump()
    const model = new GTrackModel({
      ...dump,
      voices: [{ ...dump.voices[0]!, id: 0 }, dump.voices[1]!],
    })
    const out = patchGnauralXml(idless, model.schedule)
    expect(out.match(/<voice\b/gu)?.length).toBe(2) // двойника нет
    expect(out).not.toContain('<id>0</id>') // и id ему никто не дописал
  })
})

describe.if(HAS_EXE)('жизненный цикл голоса через настоящий Gnaural.exe (NP1.3)', () => {
  test('NP-D8: голос КАЖДОГО из семи типов доезжает до файла и возвращается из дампа', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np13-types-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))

      const addedIds = new Map<number, number>()
      for (const t of VOICE_TYPES) {
        let id = -1
        model.edit(() => {
          id = model.addVoice({
            type: t.name,
            typeIndex: t.index,
            // У PCM это АДРЕС (PVF/F-0036), а не подпись: рядом с временным файлом такого wav нет,
            // поэтому парсер вернёт пустой audioFilePath — но сам адрес обязан дожить до дампа.
            description: t.index === PCM_TYPE_INDEX ? '00Nature.wav' : `голос ${t.name}`,
            mono: t.index % 2 === 1,
            color: null,
            audioFilePath: '',
            points: loopPoints(100 + t.index * 10, 2 + t.index, 0.4),
          })
        }, 'voice-add')
        addedIds.set(t.index, id)
      }

      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))
      expect(validateFile(outPath)).toEqual({ ok: true, issues: [] })

      const re = new GTrackModel(dumpFile(outPath))
      // NP-D17: порядок дампа = порядок модели, иначе mute адресует чужой голос.
      expect(re.schedule.voices.map((v) => v.id)).toEqual(model.schedule.voices.map((v) => v.id))

      for (const t of VOICE_TYPES) {
        const want = model.schedule.voices.find((v) => v.id === addedIds.get(t.index))!
        const got = re.schedule.voices.find((v) => v.id === want.id)!
        expect(got.type).toBe(t.name)
        expect(got.typeIndex).toBe(t.index)
        expect(got.description).toBe(want.description)
        expect(got.mono).toBe(want.mono)
        expect(got.points.length).toBe(want.points.length)
        for (let i = 0; i < want.points.length; i += 1) {
          expect(got.points[i]!.timeSec).toBeCloseTo(want.points[i]!.timeSec, 3)
          expect(got.points[i]!.baseFreq).toBeCloseTo(want.points[i]!.baseFreq, 3)
          expect(got.points[i]!.beatFreqHalf).toBeCloseTo(want.points[i]!.beatFreqHalf, 3)
          expect(got.points[i]!.volL).toBeCloseTo(want.points[i]!.volL, 3)
          expect(got.points[i]!.volR).toBeCloseTo(want.points[i]!.volR, 3)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('NP-D17: добавленные в начало и в середину голоса дампятся в порядке модели', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np13-order-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      model.edit(() => model.addVoice(addSpec('первым'), 0), 'voice-add') // id 3
      model.edit(() => model.addVoice(addSpec('в середину'), 2), 'voice-add') // id 4
      expect(model.schedule.voices.map((v) => v.id)).toEqual([3, 1, 4, 2])

      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))
      expect(validateFile(outPath).ok).toBe(true)
      expect(dumpFile(outPath).voices.map((v) => v.id)).toEqual([3, 1, 4, 2])
      expect(dumpFile(outPath).voiceCount).toBe(4)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('NP-D6: удалённого голоса в дампе нет, а сосед приходит точка в точку', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np13-remove-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      const neighbour = model.schedule.voices.find((v) => v.id === 2)!.points.map((p) => p.timeSec)
      model.edit(() => model.removeVoice(1), 'voice-remove')

      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))
      expect(validateFile(outPath)).toEqual({ ok: true, issues: [] })

      const re = dumpFile(outPath)
      expect(re.voiceCount).toBe(1)
      expect(re.voices.map((v) => v.id)).toEqual([2])
      expect(new GTrackModel(re).schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual(neighbour)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('голос, добавленный в документ БЕЗ голосов, читается движком', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np13-empty-doc-'))
    try {
      const model = new GTrackModel(emptyXmlAsDump())
      model.edit(() => model.addVoice({
        type: 'iso_pulse', typeIndex: 3, description: 'первый голос проекта', mono: true,
        color: '#88c0d0', audioFilePath: '', points: loopPoints(180, 6, 0.5),
      }), 'voice-add')

      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(EMPTY_XML, model.schedule))
      expect(validateFile(outPath)).toEqual({ ok: true, issues: [] })

      const re = dumpFile(outPath)
      expect(re.voiceCount).toBe(1)
      const voice = re.voices[0]!
      expect(voice.id).toBe(0)
      expect(voice.type).toBe('iso_pulse')
      expect(voice.typeIndex).toBe(3)
      expect(voice.description).toBe('первый голос проекта')
      expect(voice.mono).toBe(true)
      expect(voice.color).toBe('#88c0d0')
      expect(new GTrackModel(re).schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 10, 20])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('файл с блоком без <id>: сохранение не заводит ему двойника', () => {
    // Здесь модель берётся из НАСТОЯЩЕГО дампа — именно он говорит, каким голосом движок считает
    // безымянный блок (GnauralSchedule.pas:763 даёт ему 0).
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np13-idless-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML.replace('    <id>1</id>\n', ''))
      const dumped = dumpFile(srcPath)
      expect(dumped.voices.map((v) => v.id)).toEqual([0, 2])

      const model = new GTrackModel(dumped)
      model.edit(() => model.setPointField(0, 1, 'baseFreq', 150))
      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML.replace('    <id>1</id>\n', ''), model.schedule))
      expect(dumpFile(outPath).voices.map((v) => v.id)).toEqual([0, 2])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, EXE_TEST_TIMEOUT_MS)
})

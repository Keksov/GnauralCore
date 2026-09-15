import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import type { GnauralScheduleData, GnauralScheduleEntry } from '@protocol'

import { GTrackModel, type GTrackPoint, type GTrackVoice } from './gtrack-model'
import {
  GTrackXmlError,
  extractVoiceBlock,
  findPreparseVoiceIds,
  formatXmlNumber,
  patchGnauralXml,
  replaceVoiceBlock,
  serializeVoiceEntries,
  voiceBlockId,
} from './gtrack-xml'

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
  test('NP-D7: a voice with NO points serializes to nothing, under the wrap and without it', () => {
    const voice = shortVoice([])
    expect(serializeVoiceEntries(voice, '  ', true)).toBe('')
    expect(serializeVoiceEntries(voice, '  ', false)).toBe('')
  })

  test('NP-D7 + JF-D16: ONE point is representable only with the wrap OFF — as a terminal entry', () => {
    const voice = shortVoice([{ timeSec: 0, baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }])
    // Wrap off: the point gets an entry of its own, zero-duration, carrying its values.
    expect(serializeVoiceEntries(voice, '  ', false))
      .toBe('  <entry duration="0" basefreq="333" beatfreq="14" volume_left="0.25" volume_right="0.75"/>')
    // Wrap ON: M+1 points make M entries, so a single point makes NONE and its values are lost.
    // Not a defect of this function — the cyclic format has no slot for them (the same reason
    // mirrorCyclicTail exists). NP1.1 measures rather than invents: see the dump in the round-trip
    // block, which is why the test below writes only the representable halves to a file.
    expect(serializeVoiceEntries(voice, '  ', true)).toBe('')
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

  test('throws when a scheduled voice is missing from the XML', () => {
    const model = new GTrackModel({
      title: '', author: '', description: '', totalTimeSec: 1, loopCount: 1,
      overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
      voices: [{
        id: 999, type: 'tone', typeIndex: 0, description: '', hidden: false, muted: false,
        mono: false, color: null, audioFilePath: '', totalDurationSec: 1, entryCount: 1,
        entries: [{ startSec: 0, endSec: 1, durationSec: 1, baseFreqStart: 1, baseFreqEnd: 1, beatFreqHalfStart: 0, beatFreqHalfEnd: 0, volLStart: 0, volLEnd: 0, volRStart: 0, volREnd: 0 }],
      }],
    })
    expect(() => patchGnauralXml(STANDARD_XML, model.schedule)).toThrow(GTrackXmlError)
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

// --- Integration round-trip through the real Gnaural.exe (skips if the exe is absent) ------------

const EXE = resolve(import.meta.dir, '..', '..', 'cli', 'build', 'x64', 'Gnaural.exe')
const HAS_EXE = existsSync(EXE)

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
  })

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
  })

  // -- new-project NP1.1 (NP-D7): what "round-trip" MEANS for 0 and 1 points ---------------------
  //
  // A voice may now hold 0, 1 or N points, so the file has to be asked — not assumed — what it can
  // carry. Measured with this same exe on 2026-09-15; every number below is read off a dump:
  //   0 points, either wrap  -> <entries></entries> -> entryCount 0, entries [] -> 0 points back.
  //   1 point,  wrap OFF     -> one entry duration="0" carrying the values -> 1 point back, at t=0.
  //   1 point,  wrap ON      -> NOTHING is written (M+1 points make M entries) -> 0 points back.
  // The last line is a LOSS, and it is pinned here rather than papered over: the serializer was not
  // "fixed" to invent an entry, because the cyclic format genuinely has no slot for a lone point's
  // values (the same fact mirrorCyclicTail encodes). The way to keep such a voice is JF-D16's wrap
  // flag, which is the representable half.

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
  })

  test('NP-D7: an empty voice is what Gnaural itself calls `no-entry` — the hatch\'s gate, measured', () => {
    // use-track-editor dropped its own `< 2 points` refusal (NP-D7) and leans on this instead. If
    // the engine ever stops reporting it, the XML hatch silently starts accepting empty voices and
    // this test is the place that says so.
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np11-val-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      model.edit(() => emptyVoice(model, 1))
      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patchGnauralXml(STANDARD_XML, model.schedule))

      const report = validateFile(outPath)
      expect(report.ok).toBe(false)
      expect(report.issues.some((i) => i.voiceId === 1 && i.code === 'no-entry')).toBe(true)
      expect(report.issues.some((i) => i.voiceId === 2)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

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
  })

  test('NP-D7 measurement: ONE point UNDER the wrap is not representable — it reads back as none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtrack-np11-onecyc-'))
    try {
      const srcPath = join(dir, 'src.gnaural')
      writeFileSync(srcPath, STANDARD_XML)
      const model = new GTrackModel(dumpFile(srcPath))
      model.edit(() => keepFirstPointOnly(model, 1)) // wrap left ON
      expect(model.schedule.voices.find((v) => v.id === 1)!.points.length).toBe(1)

      const patched = patchGnauralXml(STANDARD_XML, model.schedule)
      expect(patched).toContain('<entries></entries>')
      const outPath = join(dir, 'out.gnaural')
      writeFileSync(outPath, patched)

      expect(new GTrackModel(dumpFile(outPath)).schedule.voices.find((v) => v.id === 1)!.points).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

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
  })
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

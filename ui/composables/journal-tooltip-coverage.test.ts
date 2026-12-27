// Замок QA-I42 (владелец 2026-08-20: «Любая операция, попадающая в журнал, должна иметь осмысленный
// тултип»). Шаг VNC7.1 плана docs/voice-name-commit.
//
// Что здесь стережётся и почему именно юнитом. Живой сценарий (T-57) показывает, что тултип
// ДОЕЗЖАЕТ до экрана, но он видит ровно те виды операций, которые успевает совершить за прогон —
// пять из восемнадцати. Исчерпывающую половину требования («ЛЮБАЯ операция») может дать только
// перебор, и он дешёвый: виды объявлены в KIND_TIP_SOURCE, тексты лежат в ru.json/en.json, дельты
// собирают чистые describe*-хелперы.
//
// Настоящие: vue-i18n (та же локаль/резерв, что в installHostI18n, HostKitCore/ui/app/host-i18n.ts),
// настоящие ru.json и en.json,
// настоящие KIND_ICONS/KIND_TIP_SOURCE/kindTipNote и настоящая GTrackModel — шаги строятся теми же
// мутаторами, которыми их строит редактор (правило «тест обязан делать то же движение, что и
// продакшен»: переписанный хелпер здесь и прятал бы ошибку).
import { describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'

import { GTrackModel, stepHasDeltaTip } from './gtrack-model'
import { defaultVoiceOwnValues } from './noise-voice'
import { KIND_ICONS, KIND_TIP_SOURCE, kindTipNote, type KindLabelI18n } from './undo-journal-kind-label'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'

function makeI18n(locale: string): KindLabelI18n {
  const i18n = createI18n({ locale, fallbackLocale: 'en', legacy: false, messages: { en, ru } as Record<string, any> })
  const g = i18n.global as unknown as { t: (key: string) => string; te: (key: string, locale?: string) => boolean }
  return { t: (k) => g.t(k), te: (k, l) => (l === undefined ? g.te(k) : g.te(k, l)) }
}

/** intlify пишет промахи в console.warn — ловим их так же, как их видит владелец в консоли (F-0034). */
function warningsFrom(fn: () => void): string[] {
  const seen: string[] = []
  const real = console.warn
  console.warn = (...args: unknown[]) => { seen.push(args.map((a) => String(a)).join(' ')) }
  try {
    fn()
  } finally {
    console.warn = real
  }
  return seen
}

function entry(startSec: number, endSec: number): GnauralScheduleEntry {
  return {
    startSec, endSec, durationSec: endSec - startSec,
    baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
    volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
  }
}

function fixture(): GnauralScheduleData {
  return {
    title: 'T', author: 'A', description: 'D', totalTimeSec: 30, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 2,
    voices: [{
      id: 7, type: 'tone', typeIndex: 0, description: 'voice', hidden: false, muted: false,
      mono: false, color: '#abcdef', audioFilePath: '', totalDurationSec: 30, entryCount: 3,
      entries: [entry(0, 10), entry(10, 20), entry(20, 30)],
    }, {
      // noise-voice: свойства своего типа есть только у голоса этого типа.
      id: 8, type: 'noise', typeIndex: 8, description: 'noise', hidden: false, muted: false,
      mono: false, color: '#abcdef', audioFilePath: '', totalDurationSec: 30, entryCount: 1,
      entries: [entry(0, 30)], ...defaultVoiceOwnValues(8),
    }],
  }
}

/**
 * Один шаг КАЖДОГО вида, помеченного 'delta', — тем же мутатором, каким его делает редактор.
 * Ключ — вид шага, значение — жест. Виды, которые кладут одинаковую дельту (правка точки,
 * авто-исправление линта, «Применить» редактора трека), различаются только ярлыком, и жест у них
 * тоже один: это не упрощение теста, а факт о продакшене.
 */
const DELTA_GESTURES: Record<string, (m: GTrackModel) => void> = {
  'point-edit': (m) => m.setPointField(7, 0, 'baseFreq', 321),
  'lint-fix': (m) => m.setPointField(7, 1, 'volL', 0.25),
  'track-editor-apply': (m) => m.setPointFields(7, 1, { baseFreq: 210, volR: 0.5 }),
  'point-move': (m) => m.movePoint(7, 1, 12),
  'point-insert': (m) => { m.insertPoint(7, 15) },
  'point-remove': (m) => m.removePoint(7, 1),
  'voice-name': (m) => m.setVoiceDescription(7, 'переименованный'),
  'voice-mono': (m) => m.setVoiceMono(7, true),
  'voice-own': (m) => m.setVoiceOwnValues(8, { noiseColor: 'brown' }),
  'voice-xml': (m) => { m.setVoiceDescription(7, 'из XML'); m.setVoiceMono(7, true) },
  'schedule-props': (m) => m.setScheduleMeta({ title: 'T2' }),
  'cyclic': (m) => m.setScheduleMeta({ cyclic: false }),
  // new-project NP-D6: жизненный цикл голоса. Дельта у них своя (GTrackVoiceLifecycleDelta), и
  // объясняет шаг describeStepVoiceLifecycle — пятый источник тултипа в stepHasDeltaTip.
  // Значения точек задаёт ВЫЗЫВАЮЩИЙ: модель умолчаний не изобретает (NP-D16).
  'voice-add': (m) => {
    m.addVoice({
      type: 'tone', typeIndex: 0, description: 'добавленный', mono: false, color: null, audioFilePath: '',
      points: [
        { timeSec: 0, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 },
        { timeSec: 10, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 },
      ],
    })
  },
  'voice-remove': (m) => m.removeVoice(7),
}

describe('QA-I42: каждая операция журнала объясняет себя тултипом', () => {
  // Самопроверка конструкцией: «все виды покрыты» обязано УМЕТЬ провалиться. Неизвестный вид не
  // получает ни статичного описания, ни места в таблице — значит зелень ниже добыта, а не дана.
  test('у теста есть зубы: неведомый вид не покрыт ни таблицей, ни статичной строкой', () => {
    const i18n = makeI18n('ru')
    expect(KIND_TIP_SOURCE['zzz-неведомый-вид']).toBeUndefined()
    expect(kindTipNote(i18n, 'zzz-неведомый-вид')).toBe('')
  })

  test('вид, который панель умеет рисовать, объявлен в таблице тултипов', () => {
    // KIND_ICONS — то, по чему панель рисует строку. Вид с иконкой, но без тултипа, и есть та самая
    // «операция без объяснения»; до 2026-08-20 такими были десять видов из пятнадцати. Падение
    // печатает список непокрытых видов — чинить по нему можно не заглядывая в тест.
    const withoutTip = Object.keys(KIND_ICONS).filter((kind) => KIND_TIP_SOURCE[kind] === undefined)
    expect(withoutTip).toEqual([])
  })

  test('статичный вид несёт текст в ОБЕИХ локалях, и консоль при этом молчит', () => {
    const statics = Object.entries(KIND_TIP_SOURCE).filter(([, source]) => source === 'static').map(([kind]) => kind)
    expect(statics.length).toBeGreaterThan(0)
    for (const locale of ['ru', 'en']) {
      const i18n = makeI18n(locale)
      for (const kind of statics) {
        let note = ''
        const seen = warningsFrom(() => { note = kindTipNote(i18n, kind) })

        expect({ locale, kind, seen }).toEqual({ locale, kind, seen: [] })
        expect({ locale, kind, empty: note === '' }).toEqual({ locale, kind, empty: false })
        expect(note).not.toContain('undoTipKind_') // ключ вместо текста = промах, выданный за описание
      }
    }
  })

  test('вид, помеченный «delta», И ПРАВДА несёт дельту: шаг строится настоящим мутатором', () => {
    const deltas = Object.entries(KIND_TIP_SOURCE).filter(([, source]) => source === 'delta').map(([kind]) => kind)
    // Обещание таблицы проверяется жестом, а не повторяется словами: у каждого 'delta'-вида должен
    // быть жест, иначе новый вид проскочит в таблицу без доказательства.
    const withoutGesture = deltas.filter((kind) => DELTA_GESTURES[kind] === undefined)
    expect(withoutGesture).toEqual([])
    for (const [kind, gesture] of Object.entries(DELTA_GESTURES)) {
      const model = new GTrackModel(fixture())
      model.edit(() => gesture(model), kind)
      const step = model.historySteps[model.historySteps.length - 1]

      expect({ kind, steps: model.historySteps.length }).toEqual({ kind, steps: 1 })
      expect({ kind, explains: step !== undefined && stepHasDeltaTip(step) }).toEqual({ kind, explains: true })
      // Статичной строки такому виду не положено: два объяснения одного шага — это шум.
      expect({ kind, note: kindTipNote(makeI18n('ru'), kind) }).toEqual({ kind, note: '' })
    }
  })
})

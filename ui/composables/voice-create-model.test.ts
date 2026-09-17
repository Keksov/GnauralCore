// Замок NP5.1 (NP-D8) — ЧЕРНОВИК НОВОГО ГОЛОСА: «Диалог создания голоса».
//
// Verify шага дословно: «сборка голоса из формы (0/1/2 точки, t первой = 0, вторая = длительность
// умолчаний); режим draft не пишет в модель». Оба утверждения проверяются ниже, и второе —
// ИЗМЕРЕНИЕМ, а не заявлением: рядом с черновиком стоит НАСТОЯЩАЯ `GTrackModel`, и после каждого
// действия контракта у неё сверяются подпись, журнал и всё расписание целиком.
//
// ПОЧЕМУ ЭТОГО НЕ ХВАТИЛО БЫ ОДНОГО. Проверка «модель не изменилась» рядом с кодом, который её и
// не видит, легко становится зелёной пустотой (память «Assertions that pass by themselves»).
// Поэтому блоков три, и каждый закрывает дыру в соседнем:
//   * ПОВЕДЕНЧЕСКИЙ — модель рядом не шелохнулась ни на одном из четырнадцати действий союза;
//   * ИНСТРУМЕНТ ЖИВ — ТА ЖЕ модель, тронутая настоящим `addVoice`, подпись МЕНЯЕТ. Без этого
//     «подпись не изменилась» доказывало бы разве что исправность константы;
//   * СТРУКТУРНЫЙ — исходники читаются текстом (приём key-references.test.ts и
//     gtrack-voice-color.test.ts): ни у модели черновика, ни у самого диалога нет ни одной ручки,
//     которой в модель пишут, а `gtrack-model` импортирован ТИПОМ, то есть в сборке его нет вовсе.
//     Это ловит завтрашнюю правку, которая «на минутку» позовёт живую модель из диалога, — чего
//     поведенческий блок не увидит никогда, потому что он смотрит на свой экземпляр.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { GnauralScheduleData, GnauralScheduleEntry } from '@protocol'

import { GTrackModel } from './gtrack-model'
import type { PointInspectorAction } from './point-inspector-model'
import { DEFAULT_NEW_PROJECT_DEFAULTS } from '../stores/new-project-defaults'
import {
  applyVoiceCreateAction,
  buildVoiceCreateSpec,
  createVoiceCreateState,
  isPcmVoiceType,
  setVoiceCreatePointCount,
  voiceCreateDescription,
  voiceCreateSnapshot,
  type VoiceCreateAction,
  type VoiceCreateState,
} from './voice-create-model'
import { PCM_TYPE_INDEX, VOICE_TYPES, voiceTypeIndexByName } from './voice-types'

const DEFAULTS = DEFAULT_NEW_PROJECT_DEFAULTS
const draft = (): VoiceCreateState => createVoiceCreateState({ ...DEFAULTS })

// ---- блок 1: СБОРКА ГОЛОСА ИЗ ФОРМЫ (первая половина verify) -----------------------------------

describe('NP5.1: сборка голоса из формы — 0/1/2 точки', () => {
  test('умолчание — две точки; t первой = 0, второй = длительность умолчаний', () => {
    const spec = buildVoiceCreateSpec(draft())

    expect(spec.points.length).toBe(2)
    expect(spec.points[0]!.timeSec).toBe(0)
    // Число НЕ переписано цифрой: сверка идёт с самой константой умолчаний (NP-D23). Литерал здесь
    // был бы второй копией — ровно тем, ради устранения чего написано NP-D16.
    expect(spec.points[1]!.timeSec).toBe(DEFAULTS.durationSec)
  })

  test('одна точка — только первая, в нуле', () => {
    const state = draft()
    setVoiceCreatePointCount(state, 1)
    const spec = buildVoiceCreateSpec(state)

    expect(spec.points.length).toBe(1)
    expect(spec.points[0]!.timeSec).toBe(0)
  })

  test('ноль точек — пустой голос, и это законно (NP-D7, слово владельца п. 7)', () => {
    const state = draft()
    setVoiceCreatePointCount(state, 0)

    expect(buildVoiceCreateSpec(state).points.length).toBe(0)
    // Формы точки при нуле нет вовсе: показывать нечего, а пустой режим панели зовёт «выберите
    // точку на дорожке» — в диалоге создания ни дорожки, ни выбора не существует.
    expect(voiceCreateSnapshot(state)).toBeNull()
  })

  test('значения точек — из умолчаний, биения пополам (GT-D6)', () => {
    const spec = buildVoiceCreateSpec(draft())

    for (const point of spec.points) {
      expect(point.baseFreq).toBe(DEFAULTS.baseFreq)
      // Умолчание несёт ПОЛНУЮ частоту, модель хранит половину (noname-template.ts:41-44).
      expect(point.beatFreqHalf).toBe(DEFAULTS.beatFreq / 2)
      expect(point.volL).toBe(DEFAULTS.volL)
      expect(point.volR).toBe(DEFAULTS.volR)
    }
  })

  test('спецификация — это GTrackVoiceSpec (NP-D6), а не свой тип', () => {
    const state = draft()
    state.name = '  Лёгкий бриз  '
    state.mono = true
    state.typeIndex = voiceTypeIndexByName('pink_noise')
    const spec = buildVoiceCreateSpec(state)

    expect(spec.typeIndex).toBe(voiceTypeIndexByName('pink_noise'))
    expect(spec.type).toBe('pink_noise') // имя типа берётся ИЗ таблицы движка, а не пишется рядом
    expect(spec.description).toBe('Лёгкий бриз')
    expect(spec.mono).toBe(true)
    expect(spec.color).toBeNull() // «по палитре»: индекс будущего голоса диалогу неизвестен
    expect(spec.audioFilePath).toBe('')
  })

  test('тип вне таблицы движка — бросок, а не тихий binaural', () => {
    const state = draft()
    state.typeIndex = 42

    expect(() => buildVoiceCreateSpec(state)).toThrow(/unknown voiceTypeIndex 42/u)
  })

  test('точки уезжают КОПИЯМИ: правка черновика после сборки голос не трогает', () => {
    const state = draft()
    const spec = buildVoiceCreateSpec(state)
    state.points[0]!.baseFreq = 999

    expect(spec.points[0]!.baseFreq).toBe(DEFAULTS.baseFreq)
  })
})

// ---- блок 2: PCM — имя это адрес wav, а не подпись (PVF2.1 / F-0036) ---------------------------

describe('NP5.1: PCM-голос не получает выдуманного адреса', () => {
  test('у PCM description пуст, каким бы ни было набранное имя', () => {
    const state = draft()
    state.typeIndex = PCM_TYPE_INDEX
    state.name = 'Шум прибоя'

    expect(isPcmVoiceType(state.typeIndex)).toBe(true)
    expect(voiceCreateDescription(state)).toBe('')
    // Иначе `newVoiceDescription` (gtrack-xml.ts:294-296) записал бы это имя в <description>
    // нового блока, и оно стало бы путём к несуществующему файлу — молча.
    expect(buildVoiceCreateSpec(state).description).toBe('')
  })

  test('у всех остальных типов имя — это имя', () => {
    for (const type of VOICE_TYPES.filter((aType) => aType.index !== PCM_TYPE_INDEX)) {
      const state = draft()
      state.typeIndex = type.index
      state.name = 'Шум прибоя'

      expect(`${type.name}: ${buildVoiceCreateSpec(state).description}`).toBe(`${type.name}: Шум прибоя`)
    }
  })
})

// ---- блок 3: СНИМОК ДЛЯ ПАНЕЛИ — первая половина «единого механизма» ----------------------------

describe('NP5.1: снимок для PointInspectorView', () => {
  test('поля, которых у черновика нет, названы честно', () => {
    const snapshot = voiceCreateSnapshot(draft())!

    expect(snapshot.mode).toBe('single')
    // Объявленное поле контракта: журнал, кнопки над набором точек и настройка вьюпорта — не про
    // черновик. Панель по нему свои три блока не рисует.
    expect(snapshot.editorOps).toBe(false)
    // Серийники чеканит модель (PS-D2) — у черновика их НЕ СУЩЕСТВУЕТ, и выдумывать нечего.
    expect(snapshot.pointSerial).toBeNull()
    // Множественного выбора и таблицы у черновика тоже нет.
    expect(snapshot.multiCount).toBe(0)
    expect(snapshot.groups).toEqual([])
  })

  test('форма показывает ПОЛНУЮ частоту биений — как живая панель', () => {
    const snapshot = voiceCreateSnapshot(draft())!

    expect(snapshot.form!.beatFreq).toBe(DEFAULTS.beatFreq)
    expect(snapshot.form!.timeSec).toBe(0)
  })

  test('номер и счёт точек — как в шапке живой панели', () => {
    const state = draft()

    expect(voiceCreateSnapshot(state)!.pointNumber).toBe(1)
    expect(voiceCreateSnapshot(state)!.pointCount).toBe(2)

    setVoiceCreatePointCount(state, 1)
    expect(voiceCreateSnapshot(state)!.pointCount).toBe(1)
  })

  test('mono и имя — зеркала полей диалога: слайдер баланса ходит за галочкой', () => {
    const state = draft()
    state.mono = true
    state.name = '  Бриз  '

    expect(voiceCreateSnapshot(state)!.mono).toBe(true)
    expect(voiceCreateSnapshot(state)!.voiceName).toBe('Бриз')

    // …а у PCM шапка формы имени НЕ показывает: голос его не получит, обещать нечего.
    state.typeIndex = PCM_TYPE_INDEX
    expect(voiceCreateSnapshot(state)!.voiceName).toBe('')
  })

  test('показ округляется до трёх знаков — той же разрядностью, что у живого снимка', () => {
    const state = draft()
    state.points[0]!.baseFreq = 1 / 3

    expect(voiceCreateSnapshot(state)!.form!.baseFreq).toBe(0.333)
    // Округляется ПОКАЗ, а не хранимое: точка цела, как и в живой модели.
    expect(state.points[0]!.baseFreq).toBe(1 / 3)
  })
})

// ---- блок 4: ДЕЙСТВИЯ — вторая половина «единого механизма» -------------------------------------

describe('NP5.1: действия панели над черновиком', () => {
  test('apply повторяет преобразования живого commitForm', () => {
    const state = draft()
    const handled = applyVoiceCreateAction(state, {
      kind: 'apply',
      // Отрицательное время, отрицательная база, громкость выше единицы — всё, что живой редактор
      // зажимает (use-point-inspector.ts:253-260 + tableValuesToPointPatch).
      values: { timeSec: -5, baseFreq: -1, beatFreq: 9, volL: 5, volR: -2 },
    })

    expect(handled).toBe(true)
    expect(state.points[0]!.timeSec).toBe(0)
    expect(state.points[0]!.baseFreq).toBe(0)
    expect(state.points[0]!.beatFreqHalf).toBe(4.5) // полная 9 -> половина 4.5
    expect(state.points[0]!.volL).toBe(1)
    expect(state.points[0]!.volR).toBe(0)
  })

  test('точка, уведённая за соседа, МЕНЯЕТСЯ С НЕЙ МЕСТАМИ, и форма едет за ней', () => {
    // Живой редактор не зажимает время соседом, а пересортировывает
    // (gtrack-model.ts:1743-1757, movePointCrossing) и переставляет цель на новый индекс. Зажим
    // вместо перехода дал бы РАЗНЫЙ результат одного жеста в диалоге и в панели — а при обратном
    // порядке точек голос получил бы сегмент отрицательной длительности.
    const state = draft()
    const far = DEFAULTS.durationSec + 10
    applyVoiceCreateAction(state, {
      kind: 'apply',
      values: { timeSec: far, baseFreq: 111, beatFreq: 2, volL: 0.25, volR: 0.25 },
    })

    expect(state.points.map((aPoint) => aPoint.timeSec)).toEqual([DEFAULTS.durationSec, far])
    // Форма показывает ТУ ЖЕ точку, которую правили, — теперь она вторая.
    expect(state.activePointIndex).toBe(1)
    expect(voiceCreateSnapshot(state)!.pointNumber).toBe(2)
    expect(voiceCreateSnapshot(state)!.form!.baseFreq).toBe(111)
  })

  test('пересортировка не трогает точку за пределами выбранного числа', () => {
    const state = draft()
    setVoiceCreatePointCount(state, 1)
    const remembered = { ...state.points[1]! }
    applyVoiceCreateAction(state, {
      kind: 'apply',
      values: { timeSec: DEFAULTS.durationSec + 100, baseFreq: 50, beatFreq: 2, volL: 0.5, volR: 0.5 },
    })

    expect(state.points[1]).toEqual(remembered)
    expect(state.activePointIndex).toBe(0)
  })

  test('select-point-number переключает форму и зажимает номер, как живой', () => {
    const state = draft()

    expect(applyVoiceCreateAction(state, { kind: 'select-point-number', pointNumber: 2 })).toBe(true)
    expect(state.activePointIndex).toBe(1)
    applyVoiceCreateAction(state, { kind: 'select-point-number', pointNumber: 99 })
    expect(state.activePointIndex).toBe(1)
    applyVoiceCreateAction(state, { kind: 'select-point-number', pointNumber: -3 })
    expect(state.activePointIndex).toBe(0)
  })

  test('переключатель «две/одну/ноль» набранного не теряет', () => {
    const state = draft()
    applyVoiceCreateAction(state, { kind: 'select-point-number', pointNumber: 2 })
    applyVoiceCreateAction(state, {
      kind: 'apply',
      values: { timeSec: 30, baseFreq: 432, beatFreq: 7, volL: 0.4, volR: 0.6 },
    })

    setVoiceCreatePointCount(state, 1)
    expect(state.activePointIndex).toBe(0) // курсор съехал — второй точки сейчас нет
    setVoiceCreatePointCount(state, 2)

    // …а числа второй точки на месте: переключатель — это вопрос владельцу, а не команда стереть.
    expect(state.points[1]!.baseFreq).toBe(432)
    expect(state.points[1]!.timeSec).toBe(30)
  })
})

// ---- блок 5: действия, которых ЭТОТ хост не предлагает ------------------------------------------

/** Все четырнадцать видов союза PointInspectorAction — по одному образцу каждого. */
const EVERY_ACTION: readonly PointInspectorAction[] = [
  { kind: 'apply', values: { timeSec: 1, baseFreq: 2, beatFreq: 3, volL: 0.4, volR: 0.5 } },
  { kind: 'select-point-number', pointNumber: 2 },
  { kind: 'set-follow-viewport', value: true },
  { kind: 'delete-point' },
  { kind: 'add-point-right' },
  { kind: 'undo' },
  { kind: 'redo' },
  { kind: 'apply-row', voiceId: 0, pointIndex: 0, values: { baseFreq: 1, beatFreq: 1, volL: 1, volR: 1 } },
  { kind: 'apply-row-time', voiceId: 0, pointIndex: 0, timeSec: 5 },
  { kind: 'apply-all-rows', rows: [{ voiceId: 0, pointIndex: 0, values: { baseFreq: 1, beatFreq: 1, volL: 1, volR: 1 } }] },
  { kind: 'delete-rows', refs: [{ voiceId: 0, pointIndex: 0 }], mode: 'ripple' },
  { kind: 'insert-after', voiceId: 0, pointIndex: 0 },
  { kind: 'append-point', voiceId: 0 },
  { kind: 'paste-rows', voiceId: 0, pointIndex: 0, mode: 'ripple', block: [] },
]

/**
 * Какие из них черновик обслуживает. Аннотация `VoiceCreateAction` здесь ДОКУМЕНТИРУЕТ связь с
 * объявленным в продакшене срезом союза, но НЕ стережёт её: тестовые файлы исключены из
 * typecheck хоста (`MindWaveCore/ui/tsconfig.json`, в exclude стоит маска тестовых файлов), и
 * компилятор этот массив не смотрит вовсе. Стерегут связь два теста ниже — поведением: две ручки
 * обязаны ответить true и изменить черновик, остальные двенадцать — false и не изменить ничего.
 */
const OFFERED_SAMPLES: readonly VoiceCreateAction[] = [
  { kind: 'apply', values: { timeSec: 1, baseFreq: 2, beatFreq: 3, volL: 0.4, volR: 0.5 } },
  { kind: 'select-point-number', pointNumber: 2 },
]
const OFFERED = new Set<string>(OFFERED_SAMPLES.map((aAction) => aAction.kind))

describe('NP5.1: черновик обслуживает ровно две ручки контракта', () => {
  test('перечень образцов покрывает союз целиком — иначе замок стерёг бы воздух', () => {
    expect(new Set(EVERY_ACTION.map((aAction) => aAction.kind)).size).toBe(EVERY_ACTION.length)
    expect(EVERY_ACTION.length).toBe(14)
  })

  test('остальные двенадцать возвращают false и не меняют черновик НИ НА БАЙТ', () => {
    for (const action of EVERY_ACTION.filter((aAction) => !OFFERED.has(aAction.kind))) {
      const state = draft()
      const before = JSON.stringify(state)
      const handled = applyVoiceCreateAction(state, action)

      expect(`${action.kind}: handled=${String(handled)}`).toBe(`${action.kind}: handled=false`)
      expect(`${action.kind}: ${JSON.stringify(state)}`).toBe(`${action.kind}: ${before}`)
    }
  })

  test('а две обслуживаемые — возвращают true и черновик МЕНЯЮТ', () => {
    // Без этого предыдущий тест был бы зелен и у функции, которая всегда отвечает false.
    for (const action of EVERY_ACTION.filter((aAction) => OFFERED.has(aAction.kind))) {
      const state = draft()
      const before = JSON.stringify(state)

      expect(`${action.kind}: handled=${String(applyVoiceCreateAction(state, action))}`)
        .toBe(`${action.kind}: handled=true`)
      expect(`${action.kind}: изменился`).toBe(`${action.kind}: ${JSON.stringify(state) === before ? 'не изменился' : 'изменился'}`)
    }
  })
})

// ---- блок 6: РЕЖИМ DRAFT НЕ ПИШЕТ В МОДЕЛЬ (вторая половина verify) ----------------------------

function entry(startSec: number, endSec: number): GnauralScheduleEntry {
  return {
    startSec,
    endSec,
    durationSec: endSec - startSec,
    baseFreqStart: 200,
    baseFreqEnd: 220,
    beatFreqHalfStart: 5,
    beatFreqHalfEnd: 6,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
  }
}

function liveModel(): GTrackModel {
  const data: GnauralScheduleData = {
    title: 'live',
    author: 'A',
    description: 'D',
    totalTimeSec: 20,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 1,
    voices: [{
      id: 3,
      type: 'binaural',
      typeIndex: 0,
      description: 'живой голос',
      hidden: false,
      muted: false,
      mono: false,
      color: null,
      audioFilePath: '',
      totalDurationSec: 20,
      entryCount: 2,
      entries: [entry(0, 10), entry(10, 20)],
    }],
  }
  return new GTrackModel(data)
}

describe('NP5.1: режим draft НЕ ПИШЕТ В МОДЕЛЬ — поведенчески', () => {
  test('ни одно из четырнадцати действий контракта не трогает живую модель рядом', () => {
    const model = liveModel()
    const signatureBefore = model.currentSignature
    const scheduleBefore = JSON.stringify(model.schedule)

    const state = draft()
    for (const action of EVERY_ACTION) applyVoiceCreateAction(state, action)
    // …и весь остальной обиход диалога заодно.
    voiceCreateSnapshot(state)
    setVoiceCreatePointCount(state, 1)
    setVoiceCreatePointCount(state, 0)
    setVoiceCreatePointCount(state, 2)
    buildVoiceCreateSpec(state)

    expect(model.currentSignature).toBe(signatureBefore)
    expect(JSON.stringify(model.schedule)).toBe(scheduleBefore)
    // Ни шага в журнале, ни грязного флага: черновик не «отменяемая правка», его просто нет.
    expect(model.historySteps.length).toBe(0)
    expect(model.isDirty).toBe(false)
    expect(model.inTransaction).toBe(false)
  })

  test('ИНСТРУМЕНТ ЖИВ: та же модель от настоящего addVoice подпись МЕНЯЕТ', () => {
    // Память «Assertions that pass by themselves»: без этого теста предыдущий был бы зелен и при
    // сломанной подписи, и при модели, которая вообще ничего не замечает.
    const model = liveModel()
    const signatureBefore = model.currentSignature
    const state = draft()
    const spec = buildVoiceCreateSpec(state)

    model.edit(() => { model.addVoice(spec) }, 'voice-add')

    expect(model.currentSignature).not.toBe(signatureBefore)
    expect(model.schedule.voices.length).toBe(2)
    expect(model.historySteps.length).toBe(1)
    // И спецификация черновика доезжает до модели целой — это и есть работа NP5.2.
    expect(model.schedule.voices[1]!.points.length).toBe(2)
    expect(model.schedule.voices[1]!.points[1]!.timeSec).toBe(DEFAULTS.durationSec)
  })
})

// ---- блок 7: РЕЖИМ DRAFT НЕ ПИШЕТ В МОДЕЛЬ — структурно ----------------------------------------

const UI_ROOT = resolve(import.meta.dir, '..')
const readUi = (aRelative: string): string => readFileSync(resolve(UI_ROOT, aRelative), 'utf8')

/**
 * ЗНАЧИМЫЕ импорты файла — те, что доживают до сборки. `import type` компилятор стирает, и через
 * него в модуль не приходит ни одного значения, у которого есть метод записи.
 *
 * Сверяются ИМПОРТЫ, а не упоминания имён: имена мутаторов законно стоят в комментариях этих
 * файлов — там объяснено, какие именно преобразования живого редактора черновик повторяет, и
 * запрещать это значило бы наказывать за документацию.
 */
function runtimeImports(aSource: string): string[] {
  const out: string[] = []
  // `[\s\S]*?` — импорт бывает многострочным (список имён в фигурных скобках); лениво, поэтому
  // разбор останавливается на СВОЁМ `from`, а не утекает в следующий импорт.
  for (const match of readUi(aSource).matchAll(/^\s*import\s+(?!type\s)[\s\S]*?from\s+['"]([^'"]+)['"]/gmu)) {
    out.push(match[1]!)
  }
  return out
}

/** Модули, через которые в этом доме дотягиваются до модели расписания. */
const MODEL_REACHING = /gtrack-model|use-gtrack-lanes|use-point-inspector|point-inspector-actions|noname-template/u

describe('NP5.1: режим draft НЕ ПИШЕТ В МОДЕЛЬ — структурно', () => {
  test('у чистой модели черновика значимых импортов ровно два, и оба чистые', () => {
    // Список исчерпывающий намеренно: добавить черновику значимую зависимость — это ровно тот
    // момент, когда снова надо спросить «а она в модель не пишет?». Молча такое пройти не должно.
    expect(runtimeImports('composables/voice-create-model.ts').sort()).toEqual([
      './point-inspector-model',
      './voice-types',
    ])
  })

  test('ни модель черновика, ни диалог не тянут значением ничего, что дотягивается до модели', () => {
    const offenders: string[] = []
    for (const source of ['composables/voice-create-model.ts', 'components/VoiceCreateDialog.vue']) {
      for (const specifier of runtimeImports(source)) {
        if (MODEL_REACHING.test(specifier)) offenders.push(`${source}: ${specifier}`)
      }
    }

    expect(offenders).toEqual([])
  })

  test('и сама переиспользуемая панель тоже чиста — на этом стоит «единый механизм»', () => {
    // Главная предпосылка шага: PointInspectorView НЕ пишет в модель сам (снимок внутрь, действие
    // наружу). Если она однажды перестанет быть верной, черновик станет писать в модель ЧУЖИМИ
    // руками, и оба теста выше этого не увидят.
    const offenders = runtimeImports('components/PointInspectorView.vue')
      .filter((aSpecifier) => MODEL_REACHING.test(aSpecifier))

    expect(offenders).toEqual([])
  })

  test('панель вправду СМОТРИТ на editorOps — иначе поле мертво, а хром вечен', () => {
    // Поведение разметки юнитом не проверить (компоненты здесь не монтируются), но само наличие
    // потребителя — проверить можно и нужно: поле контракта, на которое никто не смотрит, это
    // поле, которого нет, и три блока панели снова полезут в диалог создания.
    expect(readUi('components/PointInspectorView.vue')).toContain('snapshot.editorOps')
  })

  test('замок не проходит сам по себе: сканер вправду находит импорты, в том числе запретные', () => {
    // Если бы регулярка перестала совпадать (переформатирование, другой способ импорта), все три
    // теста выше стали бы зелёной пустотой. Живой адаптер той же панели тянет ровно то, что
    // черновику запрещено, — и обязан быть пойман.
    const live = runtimeImports('components/PointInspectorPanel.vue')

    expect(live.length).toBeGreaterThan(3)
    expect(live.filter((aSpecifier) => MODEL_REACHING.test(aSpecifier)).length).toBeGreaterThan(0)
    // И файлы черновика вправду прочитаны, а не пусты.
    expect(runtimeImports('components/VoiceCreateDialog.vue').length).toBeGreaterThan(5)
  })
})

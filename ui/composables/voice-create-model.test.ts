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
import { reactive } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { GTrackModel } from './gtrack-model'
import type { PointInspectorAction } from './point-inspector-model'
import { DEFAULT_NEW_PROJECT_DEFAULTS } from '../stores/new-project-defaults'
import {
  applyVoiceCreateAction,
  buildVoiceCreateSpec,
  buildVoiceDuplicateSpec,
  createVoiceCreateState,
  createVoiceDuplicateState,
  isPcmVoiceType,
  setVoiceCreatePointCount,
  voiceCreateDescription,
  voiceCreateSnapshots,
  type VoiceCreateAction,
  type VoiceCreateState,
  type VoiceDuplicateOrigin,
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
    // Форм точки при нуле нет вовсе: показывать нечего, а пустой режим панели зовёт «выберите
    // точку на дорожке» — в диалоге создания ни дорожки, ни выбора не существует.
    expect(voiceCreateSnapshots(state)).toEqual([])
  })

  test('умолчание — СТЕРЕО, и в голос уходит оно же (NP-D35)', () => {
    // Владелец: «нужно сделать переключаель Моно-Стерео, по умолчанию Стерео». Контрол сменился,
    // поле — нет: `mono === false` и есть стерео, и в спецификацию голоса оно едет тем же полем.
    const state = draft()

    expect(state.mono).toBe(false)
    expect(buildVoiceCreateSpec(state).mono).toBe(false)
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
    const snapshot = voiceCreateSnapshots(draft())[0]!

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
    const snapshot = voiceCreateSnapshots(draft())[0]!

    expect(snapshot.form!.beatFreq).toBe(DEFAULTS.beatFreq)
    expect(snapshot.form!.timeSec).toBe(0)
  })

  test('mono и имя — зеркала полей диалога, в КАЖДОМ редакторе: слайдер баланса ходит за переключателем', () => {
    const state = draft()
    state.mono = true
    state.name = '  Бриз  '

    expect(voiceCreateSnapshots(state).map((aSnapshot) => aSnapshot.mono)).toEqual([true, true])
    expect(voiceCreateSnapshots(state).map((aSnapshot) => aSnapshot.voiceName)).toEqual(['Бриз', 'Бриз'])

    // …а у PCM шапка формы имени НЕ показывает: голос его не получит, обещать нечего.
    state.typeIndex = PCM_TYPE_INDEX
    expect(voiceCreateSnapshots(state).map((aSnapshot) => aSnapshot.voiceName)).toEqual(['', ''])
  })

  test('pcm-viz PCV-D20: у черновика PCM-голоса — набор полей клипа («файл не назначен»), у тонального — прежний', () => {
    const state = draft()
    expect(voiceCreateSnapshots(state).map((aSnapshot) => aSnapshot.clip)).toEqual([null, null])
    state.typeIndex = PCM_TYPE_INDEX
    expect(voiceCreateSnapshots(state).map((aSnapshot) => aSnapshot.clip)).toEqual([{ kind: 'no-file' }, { kind: 'no-file' }])
    // Форма несёт частоты черновика как есть — набор клипа их только не показывает (правка их не трогает).
    expect(voiceCreateSnapshots(state)[0]!.form!.beatFreq).toBe(DEFAULTS.beatFreq)
  })

  test('показ округляется до трёх знаков — той же разрядностью, что у живого снимка', () => {
    const state = draft()
    state.points[0]!.baseFreq = 1 / 3

    expect(voiceCreateSnapshots(state)[0]!.form!.baseFreq).toBe(0.333)
    // Округляется ПОКАЗ, а не хранимое: точка цела, как и в живой модели.
    expect(state.points[0]!.baseFreq).toBe(1 / 3)
  })
})

// ---- блок 3а: ДВА РЕДАКТОРА СРАЗУ (NP7.9, NP-D36) ----------------------------------------------

/** Что показывает каждый редактор: номер в шапке, время и база — по порядку редакторов на экране. */
const editors = (aState: VoiceCreateState): string[] =>
  voiceCreateSnapshots(aState).map((aSnapshot) =>
    `${String(aSnapshot.pointNumber)}/${String(aSnapshot.pointCount)} t=${String(aSnapshot.form!.timeSec)} base=${String(aSnapshot.form!.baseFreq)}`)

describe('NP7.9: редакторов столько, сколько точек, и каждый говорит, какую точку правит', () => {
  test('две точки — два снимка: «Точка 1/2» над первой, «Точка 2/2» над второй', () => {
    // Владелец дословно: «Если выбрать "две точки", то нужно отобразить два редактора одновременно
    // - для первой и второй точки».
    expect(editors(draft())).toEqual([
      `1/2 t=0 base=${DEFAULTS.baseFreq}`,
      `2/2 t=${DEFAULTS.durationSec} base=${DEFAULTS.baseFreq}`,
    ])
  })

  test('одна точка — один снимок «1/1»; ноль — ни одного', () => {
    const state = draft()

    setVoiceCreatePointCount(state, 1)
    expect(editors(state)).toEqual([`1/1 t=0 base=${DEFAULTS.baseFreq}`])
    setVoiceCreatePointCount(state, 0)
    expect(editors(state)).toEqual([])
  })

  test('номер в шапке НЕ редактируется: редактор приколот к своей точке (canNavigate)', () => {
    // Иначе панель пересеяла бы буфер номера сразу после эмита (PN-D3), и над формой первой точки
    // стояло бы «2/2» — шапка солгала бы о том, что правит.
    const state = draft()

    expect(voiceCreateSnapshots(state).map((aSnapshot) => aSnapshot.canNavigate)).toEqual([false, false])
    setVoiceCreatePointCount(state, 1)
    expect(voiceCreateSnapshots(state).map((aSnapshot) => aSnapshot.canNavigate)).toEqual([false])
  })
})

// ---- блок 4: ДЕЙСТВИЯ — вторая половина «единого механизма» -------------------------------------

describe('NP5.1: действия панели над черновиком', () => {
  test('apply повторяет преобразования живого commitForm', () => {
    const state = draft()
    const handled = applyVoiceCreateAction(state, 0, {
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

  test('правка приходит В СВОЙ редактор: второй редактор правит вторую точку, первая цела', () => {
    const state = draft()
    const first = { ...state.points[0]! }

    expect(applyVoiceCreateAction(state, 1, {
      kind: 'apply',
      values: { timeSec: 30, baseFreq: 432, beatFreq: 7, volL: 0.4, volR: 0.6 },
    })).toBe(true)

    expect(state.points[0]).toEqual(first)
    expect(editors(state)).toEqual([`1/2 t=0 base=${DEFAULTS.baseFreq}`, '2/2 t=30 base=432'])
  })

  test('пересортировка не трогает точку за пределами выбранного числа', () => {
    const state = draft()
    setVoiceCreatePointCount(state, 1)
    const remembered = { ...state.points[1]! }
    applyVoiceCreateAction(state, 0, {
      kind: 'apply',
      values: { timeSec: DEFAULTS.durationSec + 100, baseFreq: 50, beatFreq: 2, volL: 0.5, volR: 0.5 },
    })

    expect(state.points[1]).toEqual(remembered)
    // zero-anchor-chunks ZAC-D1: время первой (здесь — единственной) точки не правится, значения — да.
    expect(editors(state)).toEqual(['1/1 t=0 base=50'])
  })

  test('редактора, которого нет на экране, нет и для обработчика: false, черновик цел', () => {
    // Второй точки при «Одна» на экране нет — значит и правка «от второго редактора» не может
    // тихо переписать хранимую точку, которую владелец велел не отдавать в голос.
    const state = draft()
    setVoiceCreatePointCount(state, 1)
    const before = JSON.stringify(state)
    const values = { timeSec: 5, baseFreq: 5, beatFreq: 5, volL: 0.5, volR: 0.5 }

    for (const index of [1, 2, -1, 0.5, Number.NaN]) {
      expect(`${String(index)}: ${String(applyVoiceCreateAction(state, index, { kind: 'apply', values }))}`)
        .toBe(`${String(index)}: false`)
    }
    expect(JSON.stringify(state)).toBe(before)
  })

  test('переключатель «две/одну/ноль» набранного не теряет', () => {
    const state = draft()
    applyVoiceCreateAction(state, 1, {
      kind: 'apply',
      values: { timeSec: 30, baseFreq: 432, beatFreq: 7, volL: 0.4, volR: 0.6 },
    })

    setVoiceCreatePointCount(state, 1)
    setVoiceCreatePointCount(state, 0)
    setVoiceCreatePointCount(state, 2)

    // …а числа второй точки на месте: переключатель — это вопрос владельцу, а не команда стереть.
    expect(state.points[1]!.baseFreq).toBe(432)
    expect(state.points[1]!.timeSec).toBe(30)
  })
})

// ---- блок 4а: ПРАВИЛО ПЕРЕСТАНОВКИ ПРИ ДВУХ РЕДАКТОРАХ (NP7.9) ----------------------------------
//
// ВЫБОР: редактор привязан к ПОЗИЦИИ. Редактор k всегда правит k-ю по времени точку, его шапка
// всегда «Точка k/2»; правка времени, уводящая точку за соседа, меняет точки местами (как живой
// movePointCrossing), и её значения переезжают в соседний редактор. Довод — у voiceCreateSnapshots.

describe('NP7.9: перестановка точек при двух редакторах — редактор привязан к позиции', () => {
  // zero-anchor-chunks ZAC-D1 (F-0132, владелец 2026-11-24: «Первую точку голоса нельзя увести с 0 с»):
  // время ПЕРВОЙ точки черновика не правится — голос из диалога уходит в addVoice, а формат хранит
  // длительности, и первая точка не на нуле записалась бы голосом, сдвинутым раньше. Поэтому прежние
  // перестановки «первую увели позже второй» больше невозможны; правило сортировки (стабильной, как у
  // movePointCrossing) осталось и держит другое — точка, уведённая к нулю, встаёт ПОСЛЕ первой.
  test('первую точку увели ПОЗЖЕ второй: время первой остаётся 0, её значения применились', () => {
    const state = draft()
    const far = DEFAULTS.durationSec + 10
    applyVoiceCreateAction(state, 0, {
      kind: 'apply',
      values: { timeSec: far, baseFreq: 111, beatFreq: 2, volL: 0.25, volR: 0.25 },
    })

    expect(editors(state)).toEqual([
      '1/2 t=0 base=111',
      `2/2 t=${DEFAULTS.durationSec} base=${DEFAULTS.baseFreq}`,
    ])
    expect(buildVoiceCreateSpec(state).points.map((aPoint) => aPoint.timeSec)).toEqual([0, DEFAULTS.durationSec])
  })

  test('вторую увели к нулю или левее: встаёт на 0 ПОСЛЕ первой', () => {
    const state = draft()
    applyVoiceCreateAction(state, 0, { kind: 'apply', values: { timeSec: 20, baseFreq: 200, beatFreq: 10, volL: 0.5, volR: 0.5 } })
    applyVoiceCreateAction(state, 1, { kind: 'apply', values: { timeSec: -5, baseFreq: 500, beatFreq: 10, volL: 0.5, volR: 0.5 } })

    expect(editors(state)).toEqual(['1/2 t=0 base=200', '2/2 t=0 base=500'])
  })

  test('время, РАВНОЕ соседнему, точки местами не меняет — сортировка стабильна, как у живого', () => {
    const state = draft()
    applyVoiceCreateAction(state, 1, {
      kind: 'apply',
      values: { timeSec: 0, baseFreq: 111, beatFreq: 10, volL: 0.5, volR: 0.5 },
    })

    expect(editors(state)).toEqual([
      `1/2 t=0 base=${DEFAULTS.baseFreq}`,
      '2/2 t=0 base=111',
    ])
  })

  test('шапки редакторов — всегда «1/2» и «2/2» по порядку экрана, что бы ни правили', () => {
    // Привязка к ЛИЧНОСТИ точки поставила бы после перестановки «2/2» левее «1/2».
    const state = draft()
    const values = (aTimeSec: number): { timeSec: number; baseFreq: number; beatFreq: number; volL: number; volR: number } =>
      ({ timeSec: aTimeSec, baseFreq: 100, beatFreq: 10, volL: 0.5, volR: 0.5 })
    for (const [index, timeSec] of [[0, 90], [1, 0], [0, 45], [1, 200], [0, 300]] as const) {
      applyVoiceCreateAction(state, index, { kind: 'apply', values: values(timeSec) })
      const snapshots = voiceCreateSnapshots(state)
      expect(snapshots.map((aSnapshot) => aSnapshot.pointNumber)).toEqual([1, 2])
      expect(snapshots[0]!.form!.timeSec).toBe(0)
      expect(snapshots[0]!.form!.timeSec).toBeLessThanOrEqual(snapshots[1]!.form!.timeSec)
    }
  })

  test('«Одна» → «Две»: время единственной точки не уходит с 0, порядок цел', () => {
    // До ZAC-D1 единственную точку можно было увести за хранимую вторую, и порядок при переходе 1→2
    // восстанавливала сортировка (NP7.9). Теперь первая точка на нуле всегда — вторая за ней по построению.
    const state = draft()
    setVoiceCreatePointCount(state, 1)
    const late = DEFAULTS.durationSec + 100
    applyVoiceCreateAction(state, 0, { kind: 'apply', values: { timeSec: late, baseFreq: 300, beatFreq: 10, volL: 0.5, volR: 0.5 } })
    expect(editors(state)).toEqual(['1/1 t=0 base=300'])
    setVoiceCreatePointCount(state, 2)

    expect(editors(state)).toEqual([
      '1/2 t=0 base=300',
      `2/2 t=${DEFAULTS.durationSec} base=${DEFAULTS.baseFreq}`,
    ])
    expect(buildVoiceCreateSpec(state).points.map((aPoint) => aPoint.timeSec)).toEqual([0, DEFAULTS.durationSec])
  })

  test('на РЕАКТИВНОМ черновике — как в диалоге — оба редактора живы после правки', () => {
    // Диалог держит черновик в `reactive`, а юниты выше — в простом объекте. До NP7.9 обработчик
    // искал правленую точку по ссылке (`indexOf`) среди прокси, которые отдаёт `slice()`
    // реактивного массива, не находил её никогда, и после ПЕРВОЙ ЖЕ правки форма точки в живом
    // диалоге исчезала (курсор -1, снимок null) — при зелёных юнитах. Здесь тот же путь, что в
    // диалоге: `reactive` над черновиком, правки обеих точек (с сортировкой), снимки.
    const state = reactive(draft())
    const far = DEFAULTS.durationSec + 10
    applyVoiceCreateAction(state, 0, { kind: 'apply', values: { timeSec: far, baseFreq: 111, beatFreq: 2, volL: 0.25, volR: 0.25 } })

    expect(editors(state)).toEqual([
      '1/2 t=0 base=111',
      `2/2 t=${DEFAULTS.durationSec} base=${DEFAULTS.baseFreq}`,
    ])
    applyVoiceCreateAction(state, 1, { kind: 'apply', values: { timeSec: 1, baseFreq: 7, beatFreq: 2, volL: 0.25, volR: 0.25 } })
    expect(editors(state)).toEqual(['1/2 t=0 base=111', '2/2 t=1 base=7'])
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
 * Какие из них черновик обслуживает. Аннотацию `VoiceCreateAction` здесь с QF5 (F-0066) проверяет
 * компилятор — тесты вошли в `bun run typecheck` хоста вторым проходом
 * (`MindWaveCore/ui/tsconfig.test.json`), — но она стережёт лишь то, что образец принадлежит
 * объявленному в продакшене срезу союза, а не то, что черновик его действительно обслуживает. Это
 * стерегут два теста ниже — поведением: обслуживаемая ручка обязана ответить true и изменить
 * черновик, остальные тринадцать — false и не изменить ничего.
 *
 * NP7.9: `select-point-number` отсюда ушёл. Он переводил ОДНУ форму между точками; при двух
 * редакторах, приколотых к позициям, переводить некуда, и снимок гасит номер (`canNavigate: false`).
 * Действие, если всё же долетит, — одно из тринадцати: false и ни байта перемен.
 */
const OFFERED_SAMPLES: readonly VoiceCreateAction[] = [
  { kind: 'apply', values: { timeSec: 1, baseFreq: 2, beatFreq: 3, volL: 0.4, volR: 0.5 } },
]
const OFFERED = new Set<string>(OFFERED_SAMPLES.map((aAction) => aAction.kind))

describe('NP5.1 / NP7.9: черновик обслуживает ровно одну ручку контракта', () => {
  test('перечень образцов покрывает союз целиком — иначе замок стерёг бы воздух', () => {
    expect(new Set(EVERY_ACTION.map((aAction) => aAction.kind)).size).toBe(EVERY_ACTION.length)
    expect(EVERY_ACTION.length).toBe(14)
  })

  test('остальные тринадцать возвращают false и не меняют черновик НИ НА БАЙТ — от любого редактора', () => {
    for (const action of EVERY_ACTION.filter((aAction) => !OFFERED.has(aAction.kind))) {
      for (const index of [0, 1]) {
        const state = draft()
        const before = JSON.stringify(state)
        const handled = applyVoiceCreateAction(state, index, action)

        expect(`${action.kind}@${index}: handled=${String(handled)}`).toBe(`${action.kind}@${index}: handled=false`)
        expect(`${action.kind}@${index}: ${JSON.stringify(state)}`).toBe(`${action.kind}@${index}: ${before}`)
      }
    }
  })

  test('а обслуживаемая — возвращает true и черновик МЕНЯЕТ, от любого редактора', () => {
    // Без этого предыдущий тест был бы зелен и у функции, которая всегда отвечает false.
    for (const action of EVERY_ACTION.filter((aAction) => OFFERED.has(aAction.kind))) {
      for (const index of [0, 1]) {
        const state = draft()
        const before = JSON.stringify(state)

        expect(`${action.kind}@${index}: handled=${String(applyVoiceCreateAction(state, index, action))}`)
          .toBe(`${action.kind}@${index}: handled=true`)
        expect(`${action.kind}@${index}: изменился`)
          .toBe(`${action.kind}@${index}: ${JSON.stringify(state) === before ? 'не изменился' : 'изменился'}`)
      }
    }
  })
})

// ---- блок 5½: РЕЖИМ ДУБЛИРОВАНИЯ (NP7.10, NP-D37) ------------------------------------------------
//
// Владелец дословно: «При дублировании нужно показать диалог со свойствами голоса чтобы
// пользователь мог выбрать цвет, название и все остальные свойства, если потребуется»; выбраны
// «Диалог создания голоса» и «Тип как у оригинала». Стерегутся: начальное состояние из оригинала,
// спецификация копии несёт выбранное (и ТОЛЬКО выбранное), режимы не путаются.

/** Подставной форматировщик пометки: правило обязано звать ЕГО, а не знать слово само. */
const COPY = (aName: string): string => `${aName} (копия)`
const origin = (aOver: Partial<VoiceDuplicateOrigin> = {}): VoiceDuplicateOrigin => ({
  id: 7, typeIndex: 0, description: 'бас', mono: true, color: '#123456', ...aOver,
})

describe('NP7.10: начальное состояние дубля — из оригинала', () => {
  test('имя с пометкой, цвет, mono и тип — оригинала; режим объявлен полем', () => {
    const state = createVoiceDuplicateState(origin(), COPY)
    expect(state.duplicateOf).toBe(7)
    expect(state.name).toBe('бас (копия)')
    expect([state.color, state.mono, state.typeIndex]).toEqual(['#123456', true, 0])
  })

  test('пустое имя остаётся пустым — то же правило, что было у мгновенного дубля', () => {
    let calls = 0
    const counted = (aName: string): string => { calls += 1; return COPY(aName) }
    expect(createVoiceDuplicateState(origin({ description: '' }), counted).name).toBe('')
    expect(createVoiceDuplicateState(origin({ description: '   ' }), counted).name).toBe('   ')
    expect(calls).toBe(0)
  })

  test('цвет `null` (по палитре) остаётся `null`, а не подменяется hex-ом', () => {
    expect(createVoiceDuplicateState(origin({ color: null }), COPY).color).toBeNull()
  })

  test('стерео оригинала остаётся стерео', () => {
    expect(createVoiceDuplicateState(origin({ mono: false }), COPY).mono).toBe(false)
  })

  test('точек у дубля нет: форм нет, переключатель «две/одну/ноль» ничего не меняет', () => {
    const state = createVoiceDuplicateState(origin(), COPY)
    expect(voiceCreateSnapshots(state)).toEqual([])
    const before = JSON.stringify(state)
    setVoiceCreatePointCount(state, 2)
    expect(JSON.stringify(state)).toBe(before)
    for (const index of [0, 1]) {
      expect(applyVoiceCreateAction(state, index, OFFERED_SAMPLES[0]!)).toBe(false)
    }
    expect(JSON.stringify(state)).toBe(before)
  })

  test('создание — НЕ дубль: у черновика умолчаний режим `null`', () => {
    expect(draft().duplicateOf).toBeNull()
  })

  test('PCM: имя — ссылка оригинала БЕЗ пометки (пометка сделала бы путь к несуществующему файлу)', () => {
    let calls = 0
    const counted = (aName: string): string => { calls += 1; return COPY(aName) }
    const state = createVoiceDuplicateState(origin({ typeIndex: PCM_TYPE_INDEX, description: 'rain.wav' }), counted)
    expect(state.name).toBe('rain.wav')
    expect(calls).toBe(0)
  })
})

describe('NP7.10: спецификация копии несёт выбранное', () => {
  test('выбранные имя, цвет и mono — в overrides; адрес — оригинал', () => {
    const state = createVoiceDuplicateState(origin(), COPY)
    state.name = '  мой бас  '
    state.color = '#abcdef'
    state.mono = false
    expect(buildVoiceDuplicateSpec(state)).toEqual({
      voiceId: 7,
      overrides: { description: 'мой бас', mono: false, color: '#abcdef' },
    })
  })

  test('«По палитре» в диалоге — это `color: null` В overrides, а не отсутствие поля', () => {
    const state = createVoiceDuplicateState(origin(), COPY)
    state.color = null
    const { overrides } = buildVoiceDuplicateSpec(state)
    expect('color' in overrides).toBe(true)
    expect(overrides.color).toBeNull()
  })

  test('ни типа, ни точек, ни аудиоссылки в спецификации нет — их нечем разойтись с оригиналом', () => {
    const state = createVoiceDuplicateState(origin(), COPY)
    state.typeIndex = 3 // даже если бы разметка дала сменить тип — в копию он не уходит
    expect(Object.keys(buildVoiceDuplicateSpec(state).overrides).sort()).toEqual(['color', 'description', 'mono'])
  })

  test('PCM: имени в спецификации нет — копия получает ссылку оригинала из модели', () => {
    const state = createVoiceDuplicateState(origin({ typeIndex: PCM_TYPE_INDEX, description: 'rain.wav' }), COPY)
    expect(buildVoiceDuplicateSpec(state).overrides).toEqual({ mono: true, color: '#123456' })
  })

  test('режимы не путаются: дубль не собирается новым голосом, новый голос — дублем', () => {
    expect(() => buildVoiceCreateSpec(createVoiceDuplicateState(origin(), COPY))).toThrow(/duplicate draft/)
    expect(() => buildVoiceDuplicateSpec(draft())).toThrow(/no original/)
  })

  test('сквозь настоящую модель: копия с выбранным, тип и точки — оригинала, один шаг, одна отмена', () => {
    const model = liveModel()
    const source = model.schedule.voices[0]!
    const state = createVoiceDuplicateState(source, COPY)
    state.color = '#abcdef'
    state.mono = true
    const spec = buildVoiceDuplicateSpec(state)
    let copyId = -1
    model.edit(() => { copyId = model.duplicateVoice(spec.voiceId, spec.overrides) }, 'voice-add')

    const copy = model.schedule.voices.find((v) => v.id === copyId)!
    expect([copy.description, copy.color, copy.mono]).toEqual(['живой голос (копия)', '#abcdef', true])
    expect([copy.type, copy.typeIndex]).toEqual([source.type, source.typeIndex])
    // Точки — ровно те, что дал бы дубль БЕЗ диалога: выбор в диалоге их не касается. Сверка идёт
    // с таким дублем, а не с оригиналом напрямую: у фикстуры `liveModel` хвост цикла (конец
    // последнего сегмента) не равен первой точке, а коммит правки зеркалит хвост у ИЗМЕНЁННЫХ
    // голосов (`mirrorCyclicTail`) — оригинал такой фикстуры и любой его дубль расходятся в
    // последней точке и до NP7.10 (замерено на HEAD). В живом дампе хвост цикла уже равен первой точке.
    const plain = liveModel()
    let plainId = -1
    plain.edit(() => { plainId = plain.duplicateVoice(3) }, 'voice-add')
    const values = (aPoints: readonly { timeSec: number; baseFreq: number; beatFreqHalf: number; volL: number; volR: number }[]) =>
      aPoints.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR])
    expect(values(copy.points)).toEqual(values(plain.schedule.voices.find((v) => v.id === plainId)!.points))
    expect(copy.points.length).toBe(source.points.length)
    expect(model.historySteps.map((s) => s.kind)).toEqual(['voice-add'])
    expect(model.undo()).toBe(true)
    expect(model.schedule.voices.map((v) => v.id)).toEqual([3])
  })

  test('«Отмена» ничего не меняет: засев и правки черновика дубля модель не трогают', () => {
    const model = liveModel()
    const signatureBefore = model.currentSignature
    const scheduleBefore = JSON.stringify(model.schedule)
    const state = createVoiceDuplicateState(model.schedule.voices[0]!, COPY)
    state.name = 'другое'
    state.color = '#000000'
    state.mono = true
    setVoiceCreatePointCount(state, 1)
    buildVoiceDuplicateSpec(state) // собрать — ещё не применить: применяет только страница
    expect(model.currentSignature).toBe(signatureBefore)
    expect(JSON.stringify(model.schedule)).toBe(scheduleBefore)
    expect(model.historySteps.length).toBe(0)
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
    // От обоих редакторов — их теперь два на экране (NP7.9).
    for (const index of [0, 1]) {
      for (const action of EVERY_ACTION) applyVoiceCreateAction(state, index, action)
    }
    // …и весь остальной обиход диалога заодно.
    voiceCreateSnapshots(state)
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
  test('список значимых импортов чистой модели черновика закрыт, и все они чистые', () => {
    // Список исчерпывающий намеренно: добавить черновику значимую зависимость — это ровно тот
    // момент, когда снова надо спросить «а она в модель не пишет?». Молча такое пройти не должно.
    // NP7.10: третий — `./voice-actions`, ради правила имени копии; он тоже чистый, и это
    // проверяется здесь же, а не заявляется (его значимые импорты — только чистые соседи).
    expect(runtimeImports('composables/voice-create-model.ts').sort()).toEqual([
      './noise-voice',
      './point-inspector-model',
      './voice-actions',
      './voice-point-params',
      './voice-types',
    ])
    // noise-voice NV-D13: `./voice-point-params` — поля точки отдельных типов голоса (у SAM — глубина): таблица и чистые
    // функции, единственный импорт — таблица типов.
    expect(runtimeImports('composables/voice-point-params.ts')).toEqual(['./voice-types'])
    // NV-D26: `./noise-voice` — такой же список свойств голоса («Шум»: цвет, вид движения, уши).
    expect(runtimeImports('composables/noise-voice.ts')).toEqual(['./voice-types'])
    // pcm-viz PCV2.8 (PCV-D16): `./voice-types` — номер типа PCM для раскладки дорожки нового голоса
    // (`newVoiceLaneFor`); это таблица типов движка без единого импорта — проверено ниже.
    expect(runtimeImports('composables/voice-actions.ts').sort()).toEqual([
      './current-voice',
      './track-editor-model',
      './voice-types',
    ])
    expect(runtimeImports('composables/current-voice.ts')).toEqual([])
    expect(runtimeImports('composables/track-editor-model.ts')).toEqual([])
    expect(runtimeImports('composables/voice-types.ts')).toEqual([])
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

  test('панель вправду СМОТРИТ на canNavigate — и именно у редактора номера (NP7.9)', () => {
    // Поле без потребителя — поле, которого нет: номер снова стал бы редактируемым, и шапка
    // приколотого редактора показала бы «2/2» над первой точкой.
    const view = readUi('components/PointInspectorView.vue')
    const numberEditor = /<q-input[^>]*?data-point-number-editor[^>]*>/u.exec(view)?.[0] ?? ''

    expect(numberEditor).toContain('!snapshot.canNavigate')
  })

  test('диалог: по экземпляру ТОЙ ЖЕ панели на каждый снимок, адрес — позиция редактора (NP7.9)', () => {
    // Компоненты здесь не монтируются, поэтому форма разметки сверяется текстом: один тег панели
    // (не второй «редактор второй точки» рядом — NP-D8, без форка), размноженный по снимкам,
    // ключ и адрес действия — позиция, из которой снимок взят.
    const dialog = readUi('components/VoiceCreateDialog.vue')

    expect(dialog.match(/<PointInspectorView\b/gu)?.length ?? 0).toBe(1)
    expect(dialog).toMatch(/v-for="\(snapshot, index\) in pointSnapshots"\s+:key="index"[\s\S]*?<PointInspectorView :snapshot="snapshot" @action="\(aAction\) => onPointAction\(index, aAction\)"/u)
    expect(dialog).toContain('voiceCreateSnapshots(state, props.cyclic)')
  })

  test('диалог: «Моно» — это mono=true, «Стерео» — mono=false; смысл поля не перевёрнут (NP-D35)', () => {
    // Смена контрола (галочка → переключатель из двух вариантов) — ровно то место, где подпись и
    // значение легко перепутать местами, и тогда «Стерео» по умолчанию молча стало бы моно.
    const dialog = readUi('components/VoiceCreateDialog.vue')

    expect(dialog).toContain("{ value: true, label: t('audio.voiceCreateMono') }")
    expect(dialog).toContain("{ value: false, label: t('audio.voiceCreateStereo') }")
    // sam-voice SAM-D9: показано моно, которое голос вправду получит; пишется прежнее поле. Подсказка подключена.
    const toggle = /<q-btn-toggle\s+:model-value="voiceCreateMono\(state\)"[\s\S]*?\/>/u.exec(dialog)?.[0] ?? ''
    expect(toggle).toContain(':options="channelOptions"')
    expect(toggle).toContain('@update:model-value="(v: boolean) => { state.mono = v }"')
    expect(dialog).toContain("import AppTooltip from '@tooltip/AppTooltip.vue'")
  })

  test('NP7.10: режим дубля в диалоге — объявленный: проп `seed`, поле `duplicateOf`, своё событие', () => {
    // Компоненты здесь не монтируются, поэтому проводка сверяется текстом. Каждое утверждение —
    // решение владельца или контракт: тип погашен («Тип как у оригинала»), блока точек нет (точки
    // копируются целиком), подтверждение уходит СВОИМ событием (копию кладёт модель, не addVoice).
    const dialog = readUi('components/VoiceCreateDialog.vue')

    expect(dialog).toContain("defineProps<{ seed?: VoiceCreateState | null; cyclic: boolean }>()")
    expect(dialog).toContain('const isDuplicate = computed<boolean>(() => state.duplicateOf !== null)')
    expect(dialog).toMatch(/data-testid="voice-create-type"\s+:disable="isDuplicate"/u)
    // Переключатель точек и формы точек — ВНУТРИ ворот `!isDuplicate`, и ворота закрываются после форм.
    const gate = dialog.indexOf('<template v-if="!isDuplicate">')
    expect(gate).toBeGreaterThan(0)
    expect(dialog.indexOf('data-testid="voice-create-points"')).toBeGreaterThan(gate)
    expect(dialog.indexOf('<PointInspectorView')).toBeGreaterThan(gate)
    expect(dialog).toContain("emit('duplicate', buildVoiceDuplicateSpec(state))")
    expect(dialog).toMatch(/duplicate: \[spec: VoiceDuplicateSpec\]/u)
    expect(dialog).toContain("isDuplicate ? t('audio.voiceDuplicateTitle') : t('audio.voiceCreateTitle')")
    expect(dialog).toContain("isDuplicate ? t('audio.voiceDuplicateConfirm') : t('audio.voiceCreateConfirm')")
  })

  test('NP7.10: страница — «Дублировать» ОТКРЫВАЕТ диалог, копию кладёт только подтверждение', () => {
    const page = readUi('pages/AudioPage.vue')
    const handler = /function handleVoiceDuplicate\(aVoiceId: number\): void \{[\s\S]*?\n\}/u.exec(page)?.[0] ?? ''
    expect(handler).toContain('openVoiceCreate(createVoiceDuplicateState(')
    // Мгновенной копии в меню больше нет: сам пункт модель не трогает.
    expect(handler).not.toContain('gtracks.duplicateVoice')
    // Все три слушателя диалога объявлены и проведены (F-0039/F-0051).
    expect(page).toMatch(/<VoiceCreateDialog[\s\S]*?:seed="voiceCreateSeed"[\s\S]*?@create="handleVoiceCreate"[\s\S]*?@duplicate="handleVoiceDuplicateConfirm"[\s\S]*?@cancel="closeVoiceCreate"/u)
    // «Отмена» ничего не кладёт: закрывает разговор, и только.
    const close = /function closeVoiceCreate\(\): void \{[\s\S]*?\n\}/u.exec(page)?.[0] ?? ''
    expect(close.replace(/\r/gu, '')).toBe('function closeVoiceCreate(): void {\n  voiceCreateOpen.value = false\n  voiceCreateSeed.value = null\n}')
  })

  test('NP7.10: подписи дубля — в обеих локалях, и кнопка называет жест так же, как меню', () => {
    expect([ru.audio.voiceDuplicateTitle, en.audio.voiceDuplicateTitle]).toEqual(['Дублирование голоса', 'Duplicate voice'])
    expect(ru.audio.voiceDuplicateConfirm).toBe(ru.audio.menuVoiceDuplicate)
    expect(en.audio.voiceDuplicateConfirm).toBe(en.audio.menuVoiceDuplicate)
    for (const hint of [ru.audio.voiceDuplicatePcmHint, en.audio.voiceDuplicatePcmHint]) {
      expect(hint.length).toBeGreaterThan(20)
    }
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

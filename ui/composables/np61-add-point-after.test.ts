// ЗАМОК NP6.1 (NP-D15, требование владельца п.12: «Точка после последней: „Добавить после“ с шагом
// по времени, ГОЛОС УДЛИНЯЕТСЯ») — ОДНО ПРАВИЛО ШАГА НА ВСЕ ВХОДЫ ЖЕСТА.
//
// ЧТО БЫЛО ДО ШАГА. Входов было три, и каждый решал по-своему: кнопка панели точки ставила середину
// и на последней точке была СЕРОЙ (`:disable="!snapshot.hasNext"`), табличный Append клал `+1 с`
// константой, а пункта меню не существовало вовсе. Три ответа на один вопрос владельца — это не
// «три места, где надо не забыть», а три РАЗНЫХ правила, и разойтись им было уже негде.
//
// ЗАМОК СОСТОИТ ИЗ ДВУХ ПОЛОВИН, и они стерегут разное.
//
//   1. ПО ИСХОДНИКАМ — «правило одно, и вот его потребители, каждый со своей ролью». Компонентных
//      тестов в репозитории нет, а четвёртый вход (пункт меню) живёт в разметке страницы, поэтому
//      единственность проверяется тем же приёмом, каким NP3.5 сверял подпись со всеми, кто её
//      произносит (editor-commands.test.ts), а QA-I66 — стабы журнала: исходник читается ТЕКСТОМ.
//      Это дисциплина над кодом, а не доказательство поведения: написать то же самое иначе можно —
//      но нельзя сделать это НЕЗАМЕТНО, а именно незаметность и была дефектом.
//
//   2. ПО ЖИВОЙ МОДЕЛИ — «правило вправду такое, и умолчание вправду из стора». Все три числа точек
//      (≥2, 1, 0) проходят через настоящие синглтоны слоя дорожек и панели точки, а не через
//      подставные: чистое правило заперто своим юнитом (point-table-ops.test.ts), и повторять его
//      здесь было бы вторым мнением. Здесь проверяется СВЯЗКА — что жест доходит до правила, что
//      шаг попадает в журнал видом `point-insert` и что голос от добавления удлиняется.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useNewProjectDefaultsStore } from '../stores/new-project-defaults'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { usePointInspector } from './use-point-inspector'
import { NEW_VOICE_LANE } from './voice-actions'

// ---------------------------------------------------------------------------------------------
// ПОЛОВИНА 1 — ИСХОДНИКИ: правило одно, потребители названы поимённо
// ---------------------------------------------------------------------------------------------

const UI_ROOT = resolve(import.meta.dir, '..')
const readUi = (...aParts: string[]): string => readFileSync(resolve(UI_ROOT, ...aParts), 'utf8')

/**
 * Комментарии — вон, иначе проверка читает ПРОЗУ. Ровно та же ловушка, на которой покраснел на себе
 * мета-замок QA-I66: файлы, где правило объяснено словами, цитируют в комментарии и снятый запрет,
 * и имя исчезнувшего поля — этот файл в том числе.
 */
const withoutComments = (aText: string): string =>
  aText
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')

const countOf = (aText: string, aNeedle: string): number => aText.split(aNeedle).length - 1

describe('NP6.1: правило шага «Добавить после» — одно на все входы (NP-D15)', () => {
  test('ЧИСТОЕ правило объявлено ровно один раз, и живой оп — тоже', () => {
    const ops = withoutComments(readUi('composables', 'point-table-ops.ts'))
    expect(countOf(ops, 'export function addPointAfter(')).toBe(1)

    const lanes = withoutComments(readUi('composables', 'use-gtrack-lanes.ts'))
    expect(countOf(lanes, 'function addPointAfter(')).toBe(1)
    // Живой оп спрашивает правило, а не повторяет его.
    expect(countOf(lanes, 'addPointAfterOp(')).toBe(1)
  })

  // ВОТ ОНИ, ВСЕ ЧЕТЫРЕ, С НАЗВАННЫМИ РОЛЯМИ. Роль в списке — не украшение: она говорит, ЧТО
  // сломается, если потребитель отсюда выпадет, и потому список нельзя «починить», вычеркнув строку.
  const CONSUMERS: readonly { readonly role: string; readonly parts: readonly string[]; readonly times: number }[] = [
    {
      role: 'кнопка «Добавить точку →» панели точки (addPointToRight) + табличный Append (appendPoint)',
      parts: ['composables', 'use-point-inspector.ts'],
      times: 2,
    },
    {
      role: 'табличная половина редактора дорожки — действие append-point над живой моделью',
      parts: ['composables', 'use-track-editor.ts'],
      times: 1,
    },
    {
      role: 'пункт меню «Точка → Добавить после» (жгут реестра команд)',
      parts: ['pages', 'AudioPage.vue'],
      times: 1,
    },
  ]

  for (const consumer of CONSUMERS) {
    test(`потребитель зовёт ОБЩИЙ оп: ${consumer.role}`, () => {
      const text = withoutComments(readUi(...consumer.parts))
      expect(countOf(text, 'gtracks.addPointAfter(')).toBe(consumer.times)
    })
  }

  test('второй реализации шага не осталось: `appendPoint` из point-table-ops снят с производства', () => {
    const ops = withoutComments(readUi('composables', 'point-table-ops.ts'))
    // Именно ЭКСПОРТА больше нет: с ним ушла и подстраховка `gapSec > 0 ? gapSec : 1` — та самая
    // константа, которой NP-D15 велел исчезнуть.
    expect(ops).not.toContain('export function appendPoint(')
    expect(ops).not.toMatch(/gapSec/u)

    // И никто в модуле её больше не импортирует — ни под своим именем, ни под псевдонимом.
    for (const parts of [['composables', 'use-point-inspector.ts'], ['composables', 'use-track-editor.ts']]) {
      const text = withoutComments(readUi(...parts))
      expect(text).not.toMatch(/appendPoint as appendPointOp/u)
    }
  })

  test('умолчание приезжает ИЗ СТОРА Настроек, и второй копии чисел нет', () => {
    const lanes = withoutComments(readUi('composables', 'use-gtrack-lanes.ts'))
    expect(countOf(lanes, 'useNewProjectDefaultsStore()')).toBe(1)

    // Чистое правило своих чисел не знает — оно их ПРИНИМАЕТ. Проверяется по объявлению: поле
    // умолчаний обязано быть входом функции, а не константой рядом с ней.
    const ops = withoutComments(readUi('composables', 'point-table-ops.ts'))
    expect(ops).toMatch(/defaults: NewPointDefaults,/u)
    expect(ops).not.toMatch(/durationSec\s*[:=]\s*\d/u)
  })

  test('кнопка «Добавить точку →» АКТИВНА на последней точке: запрета в разметке нет', () => {
    const view = withoutComments(readUi('components', 'PointInspectorView.vue'))
    const line = view.split('\n').find((aLine) => aLine.includes("kind: 'add-point-right'"))
    expect(line).toBeDefined()
    // Ни `:disable`, ни `disabled` — в том числе по любому другому условию: NP-D15 снял запрет, а
    // не заменил его на менее заметный.
    expect(line).not.toMatch(/disable/u)
  })

  test('`hasNext` исчез из модуля целиком — поля контракта без потребителя не осталось', () => {
    for (const parts of [
      ['composables', 'point-inspector-model.ts'],
      ['composables', 'use-point-inspector.ts'],
      ['composables', 'use-point-inspector-snapshot.ts'],
      ['composables', 'voice-create-model.ts'],
      ['components', 'PointInspectorView.vue'],
      ['components', 'PointInspectorRemote.vue'],
    ]) {
      expect([parts.join('/'), withoutComments(readUi(...parts)).includes('hasNext')]).toEqual([parts.join('/'), false])
    }
  })
})

// ---------------------------------------------------------------------------------------------
// ПОЛОВИНА 2 — ЖИВАЯ МОДЕЛЬ: ≥2, 1 и 0 точек, журнал и длина голоса
// ---------------------------------------------------------------------------------------------

const FILE = 'C:/probe/np61-add-point-after.gnaural'

/** Пять точек на 0, 10, 20, 30, 40 — последний интервал 10, и он не равен ни одному умолчанию. */
const scheduleFixture = (): unknown => ({
  title: 'probe',
  author: 'probe',
  description: 'np61 add point after',
  totalTimeSec: 40,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 1,
  voices: [
    {
      id: 0,
      type: 'binaural',
      typeIndex: 0,
      description: 'voice',
      hidden: false,
      muted: false,
      mono: false,
      color: null,
      audioFilePath: '',
      totalDurationSec: 40,
      entryCount: 5,
      entries: [0, 1, 2, 3].map((aIndex) => ({
        startSec: aIndex * 10,
        endSec: (aIndex + 1) * 10,
        durationSec: 10,
        baseFreqStart: 200 + aIndex * 10,
        baseFreqEnd: 200 + (aIndex + 1) * 10,
        beatFreqHalfStart: 5,
        beatFreqHalfEnd: 5,
        volLStart: 1,
        volLEnd: 1,
        volRStart: 1,
        volREnd: 1,
      })),
    },
  ],
})

const DOC_XML = `<?xml version="1.0"?>
<gnaural>
    <voicecount>1</voicecount>
    <totaltime>40</totaltime>
    <loops>1</loops>
    <voice>
        <id>0</id>
        <type>0</type>
        <description>voice</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>5</entrycount>
        <entries>
            <entry duration="10" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="210" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="220" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="230" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="240" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
</gnaural>
`

/**
 * Умолчания НАРОЧНО непохожи ни на что в наборе: шаг 13 не равен ни одному интервалу точек (10),
 * частота 137 — ни одной частоте голоса, громкости несимметричны. Подмена «взял умолчание» на «взял
 * интервал» (и наоборот) обязана краснеть, а не совпадать по случайности.
 */
const DEFAULTS = { durationSec: 13, baseFreq: 137, beatFreq: 9, volL: 0.2, volR: 0.8 }

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

beforeAll(() => {
  console.info = () => { /* синглтоны рассказывают о себе; проверки читают состояние, не текст */ }
  console.warn = () => { /* стор умолчаний сообщает о недоехавшем PUT — это не предмет замка */ }
  globalThis.fetch = (async (aInput: unknown) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor?')) {
      return new Response(JSON.stringify({ filePath: FILE, content: DOC_XML, modifiedAtMs: 1000 }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/schedule')) {
      return new Response(JSON.stringify(scheduleFixture()), { headers: { 'content-type': 'application/json' } })
    }
    // Стор Настроек отправляет умолчания серверу при старте и при каждой правке (NP3.1). Ответ
    // ЭХОМ, а не константой: подтверждать полагается принятое — правило, выученное QA-I66.
    if (url.includes('/api/new-project-defaults')) {
      const body = String((aInput as { body?: unknown })?.body ?? '{}')
      return new Response(body, { headers: { 'content-type': 'application/json' } })
    }
    throw new Error('np61-add-point-after.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  // Стор Настроек может оказаться ЧУЖИМ (активную pinia мы переиспользуем, а не создаём заново),
  // и наши 13/137/9 пережили бы файл. Возврат к NP-D23 — та же дисциплина, что и унести свой голос.
  if (getActivePinia() !== undefined) useNewProjectDefaultsStore().resetToDefaults()
})

/**
 * ЖЕСТЫ ИДУТ ПО СВОЕМУ ГОЛОСУ, А НЕ ПО ОБЩЕМУ (урок NP5.4 → NP5.6 → NP6.1, третий случай подряд).
 *
 * `bun test` гоняет весь набор в ОДНОМ процессе, а слой дорожек — синглтон ПРОЦЕССА: модель в нём
 * ставит тот файл, который загрузился первым, и переживает чужие `setActivePinia`. Соседние замки
 * существуют нарочно «на настоящих синглтонах» (ps7-*, pn1-*, track-editor-*) и вправе рассчитывать
 * на состав точек, который они там застали. Первая редакция этого файла срезала общий голос до
 * нуля точек — и четверо соседей покраснели на пустом месте, а пятым покраснел он сам, потому что
 * при другом порядке файлов чужая модель точно так же не совпадала с его ожиданиями.
 *
 * Отсюда правило: замок, которому нужен ОСОБЫЙ состав точек, заводит СВОЙ голос и уносит его за
 * собой. Порядок файлов в наборе не определён, поэтому «я иду последним» решением не является, а
 * «верну как было» — лишь запасным: восстановление само может не состояться при падении.
 */
const PROBE_VOICE = 'np61 probe voice'

const gtracksRef = (): ReturnType<typeof useSharedGtrackLanes> => useSharedGtrackLanes()

/**
 * ДОКУМЕНТ БЕРЁТСЯ КАКОЙ ЕСТЬ, а свой грузится, только если живой модели ещё нет.
 *
 * Две тонкости, и обе измерены, а не выведены из общих соображений.
 *
 * ПЕРВАЯ: `setActivePinia(createPinia())` зовётся НЕ БОЛЬШЕ ОДНОГО РАЗА ЗА ФАЙЛ и только когда
 * активной pinia нет вовсе (тот же приём у pn12). Слой дорожек — синглтон процесса, и стор аудио он
 * захватывает ОДИН раз, при постройке; вторая pinia поверх первой делает активным стор, за которым
 * слой уже не следит, и следующий файл набора грузит свой документ в пустоту — модель остаётся
 * чужой. Именно на этом и краснел PN1.2: у него самого голый `boot` и голый «завести-убрать голос»
 * проходят (проверено обоими зондами), а вторая pinia — нет.
 *
 * ВТОРАЯ: если модель уже поднята соседом — она и остаётся. Замку нужна ЛЮБАЯ живая модель, состав
 * точек он приносит со своим голосом, и подменять чужой документ ему незачем.
 */
let booted = false
const ensureModel = async (): Promise<void> => {
  if (getActivePinia() === undefined) setActivePinia(createPinia())
  if (booted) return
  booted = true
  const gtracks = gtracksRef()
  if (gtracks.model.value !== null) return
  const audio = useAudioStore() as unknown as Record<string, unknown>
  audio.selectedPath = FILE
  audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'np61.gnaural' }
  await (audio.loadGnauralSchedule as (aPath: string) => Promise<void>)(FILE)
  await nextTick()
}

/** Умолчания ставятся через ЕДИНСТВЕННЫЙ вход стора (он же зажимает ввод, NP3.1). */
const seedDefaults = (aOverrides: Partial<typeof DEFAULTS> = {}): void => {
  const store = useNewProjectDefaultsStore()
  for (const [key, value] of Object.entries({ ...DEFAULTS, ...aOverrides })) {
    store.setFieldFromInput(key as keyof typeof DEFAULTS, value)
  }
}

interface Probe {
  readonly voiceId: number
  readonly laneId: number
  readonly times: () => number[]
  readonly points: () => readonly { readonly timeSec: number; readonly baseFreq: number; readonly beatFreqHalf: number; readonly volL: number; readonly volR: number }[]
  readonly journalKinds: () => readonly string[]
  readonly dispose: () => void
}

/**
 * Свой голос с заданными временами. Значения точек намеренно НЕ равны умолчаниям (`DEFAULTS`):
 * «скопировал последнюю» и «взял умолчание» обязаны быть различимы.
 */
const addProbeVoice = (aTimes: readonly number[]): Probe => {
  const gtracks = gtracksRef()
  const inspector = usePointInspector()
  const voiceId = gtracks.addVoice({
    type: 'binaural',
    typeIndex: 0,
    description: PROBE_VOICE,
    mono: false,
    color: null,
    audioFilePath: '',
    points: aTimes.map((aTime, aIndex) => ({
      timeSec: aTime,
      baseFreq: 200 + aIndex * 10,
      beatFreqHalf: 5,
      volL: 1,
      volR: 1,
    })),
  }, NEW_VOICE_LANE)
  if (voiceId === null) throw new Error('np61: голос пробы не завёлся')
  const laneId = gtracks.lanes.value.find((aLane) => aLane.voiceIds.includes(voiceId))?.id
  if (laneId === undefined) throw new Error('np61: у голоса пробы нет дорожки')

  return {
    voiceId,
    laneId,
    times: () => (gtracks.getVoice(voiceId)?.points ?? []).map((aPoint) => aPoint.timeSec),
    points: () => gtracks.getVoice(voiceId)?.points ?? [],
    journalKinds: () => gtracks.model.value!.historySteps.map((aStep) => aStep.kind),
    // Голос уносится вместе с дорожкой (removeVoice чистит и раскладку, и секцию состояния), а
    // цель панели и выделение снимаются ДО удаления: иначе форма и белый кружок остались бы
    // помечать голос, которого больше нет, — и это увидел бы уже следующий файл набора.
    dispose: () => {
      inspector.closeInspector()
      gtracks.clearSelection()
      gtracks.removeVoice(voiceId)
    },
  }
}

/** Число точек в голосе пробы для всех соседей — ноль. Проверяется после каждого теста. */
const probeVoicesLeft = (): number =>
  (gtracksRef().model.value?.schedule.voices ?? []).filter((aVoice) => aVoice.description === PROBE_VOICE).length

describe('NP6.1: «Добавить после» на живой модели — ≥2, 1 и 0 точек', () => {
  test('весь жест владельца одним сценарием', async () => {
    await ensureModel()
    seedDefaults()
    const inspector = usePointInspector()
    const gtracks = gtracksRef()

    // Голос пробы обязан быть САМЫМ ДЛИННЫМ в расписании: длительность документа — максимум по
    // голосам (NP-D25), и на фоне чужого, более длинного голоса утверждение «голос удлиняется»
    // не проверяло бы ничего. Число не написано, а ВЫЧИСЛЕНО из текущего расписания.
    const tail = Math.max(40, Math.ceil(gtracks.model.value!.schedule.totalTimeSec) + 10)
    const step = tail - 30 // предыдущий интервал — он и станет шагом после последней точки
    const probe = addProbeVoice([0, 10, 20, 30, tail])
    try {
      expect(probe.times()).toEqual([0, 10, 20, 30, tail])
      expect(gtracks.model.value!.schedule.totalTimeSec).toBe(tail)

      // --- ≥2 точек, МЕЖДУ соседями: середина, как и было ------------------------------------
      inspector.setTarget(probe.laneId, { voiceId: probe.voiceId, pointIndex: 1 })
      await nextTick()
      inspector.addPointToRight()
      await nextTick()
      expect(probe.times()).toEqual([0, 10, 15, 20, 30, tail])
      expect(probe.journalKinds().at(-1)).toBe('point-insert')

      // --- ≥2 точек, кнопка НА ПОСЛЕДНЕЙ: раньше она была серой -------------------------------
      inspector.setTarget(probe.laneId, { voiceId: probe.voiceId, pointIndex: probe.times().length - 1 })
      await nextTick()
      inspector.addPointToRight()
      await nextTick()
      // Шаг — ПРЕДЫДУЩИЙ интервал, а не умолчание длительности и не исчезнувшая «секунда».
      expect(step).not.toBe(DEFAULTS.durationSec)
      expect(probe.times()).toEqual([0, 10, 15, 20, 30, tail, tail + step])
      expect(probe.journalKinds().at(-1)).toBe('point-insert')
      // «Голос удлиняется» (требование владельца п.12): длина документа производна от точек (NP-D25).
      expect(gtracks.model.value!.schedule.totalTimeSec).toBe(tail + step)
      // Значения — копия последней точки, а не умолчания и не интерполяция в никуда.
      const added = probe.points().at(-1)!
      const previous = probe.points().at(-2)!
      expect(added.baseFreq).toBe(previous.baseFreq)
      expect(added.beatFreqHalf).toBe(previous.beatFreqHalf)
      expect(added.baseFreq).not.toBe(DEFAULTS.baseFreq)

      // --- ОДНА точка: предыдущего интервала нет — шаг берётся из стора Настроек ---------------
      inspector.deleteRows(
        probe.times().slice(1).map((_, aIndex) => ({ voiceId: probe.voiceId, pointIndex: aIndex + 1 })),
        'in-place',
      )
      await nextTick()
      expect(probe.times()).toEqual([0])

      // Табличный Append — вход без адреса точки; правило то же самое.
      inspector.appendPoint(probe.voiceId)
      await nextTick()
      expect(probe.times()).toEqual([0, DEFAULTS.durationSec])
      expect(probe.journalKinds().at(-1)).toBe('point-insert')

      // --- НОЛЬ точек: первая точка в нуле, значения из умолчаний ------------------------------
      inspector.deleteRows(
        probe.times().map((_, aIndex) => ({ voiceId: probe.voiceId, pointIndex: aIndex })),
        'in-place',
      )
      await nextTick()
      expect(probe.times()).toEqual([])

      inspector.appendPoint(probe.voiceId)
      await nextTick()
      const first = probe.points()
      expect(first.length).toBe(1)
      expect(first[0]!.timeSec).toBe(0)
      expect(first[0]!.baseFreq).toBe(DEFAULTS.baseFreq)
      // Показ хранит ПОЛНУЮ частоту биений, модель — половину (GT-D6): деление живёт ровно в одном
      // месте, и здесь проверяется, что оно случилось.
      expect(first[0]!.beatFreqHalf).toBe(DEFAULTS.beatFreq / 2)
      expect(first[0]!.volL).toBe(DEFAULTS.volL)
      expect(first[0]!.volR).toBe(DEFAULTS.volR)
      expect(probe.journalKinds().at(-1)).toBe('point-insert')
    } finally {
      probe.dispose()
    }
    expect(probeVoicesLeft()).toBe(0)
  })

  test('правка Настроек доходит до жеста: стор спрашивается в момент добавления, а не при старте', async () => {
    await ensureModel()
    seedDefaults()
    const inspector = usePointInspector()
    const probe = addProbeVoice([0])
    try {
      expect(probe.times()).toEqual([0])

      // Владелец правит длительность в Настройках УЖЕ ПОСЛЕ того, как слой дорожек построен: слой —
      // синглтон процесса, и захваченный при постройке объект отдал бы вчерашнее число.
      useNewProjectDefaultsStore().setFieldFromInput('durationSec', 21)
      inspector.appendPoint(probe.voiceId)
      await nextTick()
      expect(probe.times()).toEqual([0, 21])
    } finally {
      probe.dispose()
    }
    expect(probeVoicesLeft()).toBe(0)
  })
})

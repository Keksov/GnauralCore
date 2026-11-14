// ЗАМОК NP5.5 (new-project) — НОВЫЙ ГОЛОС НЕ НАСЛЕДУЕТ ЦВЕТ И ПРИГЛУШЕНИЕ УДАЛЁННОГО.
//
// Дословно verify шага: «удалить голос с наибольшим id, добавить новый — он получает ЧИСТОЕ
// состояние (цвет по палитре, не замьючен); отмена удаления по-прежнему возвращает голос С его
// цветом и mute».
//
// ОТКУДА НАХОДКА. `nextVoiceId` (NP-D6) выдаёт id как «максимум ЖИВЫХ плюс один», то есть id только
// что удалённого голоса СВОБОДЕН и достаётся следующему добавленному. Секция проекта `voiceState`
// ключуется этим id, подмешивается в дамп сервером (project-voice-state.ts) и не чистилась ничем —
// новый голос молча приходил с чужим цветом и чужим приглушением. Для владельца это «добавил голос,
// а он не звучит».
//
// ЧТО СТЕРЕЖЁТСЯ ЗДЕСЬ, А ЧТО В СОСЕДНЕМ ФАЙЛЕ. Само правило — чистое, и оно заперто в
// voice-state-model.test.ts (включая края, которых живая модель уже не произведёт: шаг без поля
// `voiceState` и мусор на его месте). Здесь — СВЯЗКА, и промахнуться в ней можно так, что чистый
// юнит останется зелёным: что композабл снимает состояние ДО транзакции (после неё голоса уже нет),
// кладёт его в шаг журнала, что ДОБАВЛЕНИЕ вправду доходит до секции проекта, а отмена/повтор/откат
// переигрывают её тем же правилом, что и дорожки.
//
// САМАЯ ОПАСНАЯ ПОСЛЕДОВАТЕЛЬНОСТЬ ЭТОГО РЕШЕНИЯ — «удалил, добавил новый, отменил добавление,
// отменил удаление»: к моменту отмены запись старого голоса уже стёрта ДОБАВЛЕНИЕМ, и вернуть её
// может только дельта удаления. Ей посвящён отдельный тест ниже.
//
// ОСНАСТКА — СВОЙ экземпляр композабла в своём effectScope (образец np14-voice-lanes): синглтон
// дорожек один на весь прогон bun и в полном наборе приходит с моделью СОСЕДНЕГО файла. Подменён
// ровно один шов — fetch, и он держит НАСТОЯЩЕЕ хранилище секций: предмет замка — то, что вправду
// уехало в проект, а не то, что композабл про себя думает.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import type { GTrackVoiceSpec } from './gtrack-model'
import { isLifecycleDelta } from './gtrack-model'
import { voicePaletteColor } from './gtrack-voice-color'
import { flushPendingProjectWritesAwaited } from './use-project'
import { useGtrackLanes } from './use-gtrack-lanes'
import { VOICE_STATE_SECTION, type VoiceStateSection } from './voice-state-model'

const FILE = 'C:/probe/np55-voice-state-reuse.gnaural'
const PROJECT_ID = 'np55-project'

/** Состояние голоса 1 в секции проекта: КРАСНЫЙ И ЗАМЬЮЧЕННЫЙ — то, чего новый голос унаследовать
 *  не должен, и ровно то, что отмена удаления обязана вернуть. */
const RED_MUTED = { color: '#ff0000', hidden: false, muted: true }
const VOICE0_STATE = { color: '#00ff00', hidden: false, muted: false }

/**
 * Два ТОНАЛЬНЫХ голоса; у голоса 1 (наибольший id) — те самые цвет и приглушение.
 *
 * Дамп приходит УЖЕ С ПОДМЕШАННОЙ секцией: это делает сервер (VSD-D6), и композабл видит мир
 * именно таким. Фикстура повторяет его честно — иначе `voiceStateOf` спрашивали бы не то, что
 * спрашивает живой редактор.
 */
const scheduleFixture = (): unknown => ({
  title: 'np55',
  author: 'np55',
  description: 'voice state on id reuse',
  totalTimeSec: 30,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 2,
  voices: [0, 1].map((aVoiceId) => ({
    id: aVoiceId,
    type: 'binaural',
    typeIndex: 0,
    description: `voice ${aVoiceId}`,
    hidden: false,
    muted: aVoiceId === 1,
    mono: false,
    color: aVoiceId === 1 ? '#ff0000' : '#00ff00',
    audioFilePath: '',
    totalDurationSec: 30,
    entryCount: 3,
    entries: [0, 1].map((aIndex) => ({
      startSec: aIndex * 15,
      endSec: (aIndex + 1) * 15,
      durationSec: 15,
      baseFreqStart: 200 + aVoiceId * 10 + aIndex,
      baseFreqEnd: 200 + aVoiceId * 10 + aIndex + 1,
      beatFreqHalfStart: 5,
      beatFreqHalfEnd: 5,
      volLStart: 1,
      volLEnd: 1,
      volRStart: 1,
      volREnd: 1,
    })),
  })),
})

const DOC_XML = `<?xml version="1.0"?>
<gnaural>
    <voicecount>2</voicecount>
    <totaltime>30</totaltime>
    <loops>1</loops>
${[0, 1].map((aVoiceId) => `    <voice>
        <id>${aVoiceId}</id>
        <type>0</type>
        <description>voice ${aVoiceId}</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>3</entrycount>
        <entries>
            <entry duration="15" basefreq="${200 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="15" basefreq="${201 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="${202 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>`).join('\n')}
</gnaural>
`

/** Голос «Диалога создания» (NP5.1): цвет НЕ ЗАДАН — значит по палитре (gtrack-voice-color). */
const NEW_VOICE: GTrackVoiceSpec = {
  type: 'binaural',
  typeIndex: 0,
  description: 'новый голос',
  mono: false,
  color: null,
  audioFilePath: '',
  points: [
    { timeSec: 0, baseFreq: 300, beatFreqHalf: 4, volL: 1, volR: 1 },
    { timeSec: 30, baseFreq: 320, beatFreqHalf: 4, volL: 1, volR: 1 },
  ],
}

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
let mtime = 1000

/** НАСТОЯЩЕЕ хранилище секций ЭТОГО проекта — оракул «что вправду уехало в проект». */
const sections = new Map<string, unknown>()

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

const projectInfo = (): unknown => ({
  id: PROJECT_ID,
  dir: 'C:/probe/projects/np55',
  source: { path: FILE, name: 'np55-voice-state-reuse.gnaural', bytes: 900, mtimeMs: mtime, hash: 'np55hash' },
  sourceStatus: 'ok',
  createdAt: '2026-09-18',
  updatedAt: '2026-09-18',
  sections: [...sections.keys()],
  undoJournalBytes: null,
  projectBytes: 0,
})

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, а не текст */ }
  console.warn = () => { /* деградация транспортов до «без персистентности» — не предмет замка */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string, body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      mtime += 1
      return json({ filePath: FILE, changed: true, modifiedAtMs: mtime })
    }
    if (url.includes('/api/audio/editor?')) return json({ filePath: FILE, content: DOC_XML, modifiedAtMs: mtime })
    if (url.includes('/api/audio/schedule')) return json(scheduleFixture())
    if (url.includes('/api/projects/open')) return json(projectInfo())
    if (url.includes('/api/projects/shadow')) {
      return json({ id: PROJECT_ID, matchesSource: false, currentHash: 'np55hash', currentBytes: 900, shadow: null })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      // QA-I66 (F-0064): подтверждаем РОВНО столько, сколько приняли, иначе пачка пересылается по
      // таймеру до конца прогона и травит стабы следующих файлов набора.
      const batch = JSON.parse(String(aInit?.body ?? '{}')) as { id?: string, commits?: unknown[] }
      return json({
        id: String(batch.id ?? PROJECT_ID),
        appended: (batch.commits ?? []).length,
        skipped: 0,
        rejectedFrom: null,
        refs: { main: null, head: null, tags: {} },
      })
    }
    if (url.includes('/api/projects/undo-log')) {
      return json({ id: PROJECT_ID, commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
    }
    if (url.includes('/api/projects/section')) {
      // QA-I66, правило 2 — ТОЛЬКО СВОЙ ПРОЕКТ: очередь секций (use-project) живёт на весь прогон
      // bun, и через этот же глобальный fetch идут отложенные записи СОСЕДНИХ файлов набора. Чужая
      // запись в наше хранилище сделала бы оракул лживым, а замок — красным у соседа.
      if (aInit?.method === 'POST') {
        const body = JSON.parse(String(aInit?.body ?? '{}')) as { id?: string, name?: string, value?: unknown }
        if (body.id === PROJECT_ID && typeof body.name === 'string') {
          if (body.value === null || body.value === undefined) sections.delete(body.name)
          else sections.set(body.name, body.value)
        }
        return json(projectInfo())
      }
      const name = new URL(url, 'http://x').searchParams.get('name') ?? ''
      const id = new URL(url, 'http://x').searchParams.get('id') ?? ''
      return json({ id, name, value: id === PROJECT_ID ? (sections.get(name) ?? null) : null })
    }
    return json({})
  }) as typeof fetch
})

afterAll(async () => {
  // ЗА СОБОЙ УБИРАЕМ ДО ТОГО, как стаб уйдёт. Записи секций дебаунсятся 500 мс, а очередь
  // (use-project) — модуль на весь прогон bun: отложенная запись дорожек этого файла иначе
  // просыпается уже при НАСТОЯЩЕМ fetch и стучится в сеть из чужого файла набора. Гасим её
  // производственной ручкой, а не сном: дожидаться — её работа.
  await flushPendingProjectWritesAwaited(2000)
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

// Срок КОРОЧЕ собственного срока bun (5 с): иначе падение приходит безымянным «timed out», а
// сказать, чего именно не дождались, — половина ценности красного прогона.
const until = async (aCond: () => boolean, aWhat: string, aMs = 3000): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aCond()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${aMs} мс: ${aWhat}`)
    await new Promise((aResolve) => setTimeout(aResolve, 20))
  }
}

/** Секция `voiceState` такой, какой её видит ПРОЕКТ (то есть и сервер, подмешивающий её в дамп). */
const voiceState = (): VoiceStateSection => (sections.get(VOICE_STATE_SECTION) ?? {}) as VoiceStateSection
const stateOf = (aVoiceId: number): unknown => voiceState()[String(aVoiceId)]
const hasState = (aVoiceId: number): boolean => Object.hasOwn(voiceState(), String(aVoiceId))

const makeHarness = async () => {
  setActivePinia(createPinia())
  sections.clear()
  // Секция как после разовой миграции первого открытия (seedProjectVoiceState): по записи на голос.
  sections.set(VOICE_STATE_SECTION, { '0': { ...VOICE0_STATE }, '1': { ...RED_MUTED } })
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  pathRef.value = FILE
  scheduleRef.value = scheduleFixture() as GnauralScheduleData
  await nextTick()
  await until(() => gtracks.model.value !== null, 'модель собрана')
  const voiceIds = (): number[] => gtracks.voices.value.map((v) => v.id)
  return { gtracks, voiceIds }
}

/** Последний лёгший в журнал шаг — из него видно, что модель вправду повезла состояние в дельте. */
const lastLifecycle = (aModel: { historySteps: readonly { voices: readonly unknown[] }[], historyCursor: number }) => {
  const step = aModel.historySteps[aModel.historyCursor - 1]
  return (step?.voices ?? []).filter((d) => isLifecycleDelta(d as never)) as readonly {
    op: string
    voiceId: number
    voiceState?: unknown
  }[]
}

describe('NP5.5: секция voiceState следует за ЖИЗНЬЮ голоса, а не за его номером', () => {
  test('удалить голос с наибольшим id и добавить новый — новый получает ЧИСТОЕ состояние', async () => {
    const h = await makeHarness()
    const g = h.gtracks

    // ПРЕДПОСЫЛКА: ожидаемое сейчас ЛОЖНО — запись про id 1 есть, и она красная и замьюченная.
    expect(h.voiceIds()).toEqual([0, 1])
    expect(stateOf(1)).toEqual(RED_MUTED)

    // --- УДАЛЕНИЕ. Секцию оно не трогает вовсе: иначе отмене нечего было бы возвращать.
    expect(g.removeVoice(1)).toBe(true)
    expect(h.voiceIds()).toEqual([0])
    const removed = lastLifecycle(g.model.value!)
    expect(removed).toHaveLength(1)
    expect(removed[0]!.op).toBe('remove')
    expect(removed[0]!.voiceState).toEqual(RED_MUTED) // состояние уехало в дельту
    expect(stateOf(1)).toEqual(RED_MUTED) // ...а секция осталась нетронутой

    // --- ДОБАВЛЕНИЕ. Освободившийся id достаётся новому голосу — и запись про него уходит.
    const newId = g.addVoice(NEW_VOICE, { modes: ['base', 'beat'], soloMode: 'off' })
    expect(newId).toBe(1) // ПРЕДПОСЫЛКА находки: id вправду переиспользован
    const added = lastLifecycle(g.model.value!)
    expect(added[0]!.op).toBe('add')
    expect(added[0]!.voiceState).toBeNull() // «состояния нет», и это ЗНАЧЕНИЕ, а не молчание

    await until(() => !hasState(1), 'запись про переиспользованный id вычищена из секции')
    expect(stateOf(0)).toEqual(VOICE0_STATE) // соседа не задело

    // Чистое состояние читается ровно так: цвет решает голос, приглушение — файл (новый голос не замьючен). Секция
    // больше не говорит за него ничего. LCL-D5 (план lane-color): «по палитре» у нового голоса — цвет палитры по
    // индексу вставки, закреплённый как свой (индекс 1 — '#fbbf24'), и это НЕ красный удалённого голоса с тем же id.
    const reused = g.voices.value.find((v) => v.id === 1)!
    expect(reused.color).toBe(voicePaletteColor(1))
    expect(reused.color).not.toBe(RED_MUTED.color)
  })

  test('САМАЯ ОПАСНАЯ: удалил, добавил новый, отменил добавление, отменил удаление', async () => {
    const h = await makeHarness()
    const g = h.gtracks

    expect(g.removeVoice(1)).toBe(true)
    expect(g.addVoice(NEW_VOICE, { modes: ['base', 'beat'], soloMode: 'off' })).toBe(1)
    await until(() => !hasState(1), 'добавление стёрло запись про id 1')

    // Отмена ДОБАВЛЕНИЯ: голос исчезает, секции это не касается (исчезновение её не трогает).
    g.undoEdit()
    expect(h.voiceIds()).toEqual([0])
    expect(hasState(1)).toBe(false)

    // Отмена УДАЛЕНИЯ: голос возвращается, и вернуть его состояние может только дельта — в секции
    // его уже нет. Без этого владелец получил бы свой голос обратно серым и звучащим.
    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1])
    await until(() => stateOf(1) !== undefined, 'состояние старого голоса вернулось в секцию')
    expect(stateOf(1)).toEqual(RED_MUTED)
  })

  test('обычная отмена удаления возвращает голос С цветом и приглушением — и ничего не пишет', async () => {
    const h = await makeHarness()
    const g = h.gtracks

    expect(g.removeVoice(1)).toBe(true)
    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1])
    // Вторая половина verify держится ПОСТРОЕНИЕМ: удаление секции не касалось, значит возвращать
    // нечего и записи не будет вовсе. Ждать здесь нечего — проверяем сразу и ещё раз после затишья.
    expect(stateOf(1)).toEqual(RED_MUTED)
    await new Promise((aResolve) => setTimeout(aResolve, 150))
    expect(stateOf(1)).toEqual(RED_MUTED)
  })

  test('повтор удаления и повтор добавления: запись снова уходит вместе с новым голосом', async () => {
    const h = await makeHarness()
    const g = h.gtracks

    expect(g.removeVoice(1)).toBe(true)
    expect(g.addVoice(NEW_VOICE, { modes: ['base'], soloMode: 'off' })).toBe(1)
    await until(() => !hasState(1), 'добавление стёрло запись')
    g.undoEdit() // отмена добавления
    g.undoEdit() // отмена удаления -> запись вернулась
    await until(() => stateOf(1) !== undefined, 'запись вернулась')

    g.redoEdit() // повтор удаления — секции не касается
    expect(h.voiceIds()).toEqual([0])
    expect(stateOf(1)).toEqual(RED_MUTED)

    g.redoEdit() // повтор ДОБАВЛЕНИЯ — новый голос снова получает чистое состояние
    expect(h.voiceIds()).toEqual([0, 1])
    await until(() => !hasState(1), 'повтор добавления снова вычистил запись')
  })

  test('откат журнала через оба шага разом тоже возвращает состояние', async () => {
    // Третья дверь в тот же след: `rollbackToCursor` переигрывает пачку шагов мимо undoEdit.
    const h = await makeHarness()
    const g = h.gtracks
    const cursorBefore = g.model.value!.historyCursor

    expect(g.removeVoice(1)).toBe(true)
    expect(g.addVoice(NEW_VOICE, null)).toBe(1)
    await until(() => !hasState(1), 'добавление стёрло запись')

    expect(g.rollbackToCursor(cursorBefore)).toBe(true)
    expect(h.voiceIds()).toEqual([0, 1])
    await until(() => stateOf(1) !== undefined, 'откат вернул состояние старого голоса')
    expect(stateOf(1)).toEqual(RED_MUTED)
  })

  test('ДУБЛИКАТ, занявший освободившийся id, чужого состояния тоже не наследует', async () => {
    // NP5.3 (NP-D6: «voice-duplicate = voice-add с копией») — тот же корень, та же дверь.
    const h = await makeHarness()
    const g = h.gtracks

    expect(g.removeVoice(1)).toBe(true)
    const copyId = g.duplicateVoice(0, { description: 'копия' })
    expect(copyId).toBe(1)
    await until(() => !hasState(1), 'запись про переиспользованный id вычищена и у дубликата')
    // Цвет копия берёт у ОРИГИНАЛА через модель, а не у покойника через секцию.
    expect(g.voices.value.find((v) => v.id === 1)!.color).toBe('#00ff00')
  })

  test('NP7.10: ЦВЕТ, ВЫБРАННЫЙ В ДИАЛОГЕ ДУБЛЯ, доезжает до копии и правилом NP5.5 не стирается', async () => {
    // NP-D37: цвет копии выбирает владелец. Правило NP5.5 чистит ЗАПИСЬ СЕКЦИИ у появляющегося
    // голоса, а не цвет голоса в модели: выбранное едет в дельте добавления самим голосом. Id взят
    // тот, что занимал покойник с КРАСНЫМ цветом, — иначе «не стёрло» было бы проверено на пустоте.
    const h = await makeHarness()
    const g = h.gtracks
    const cursorBefore = g.model.value!.historyCursor

    expect(g.removeVoice(1)).toBe(true)
    const stepsAfterRemove = g.model.value!.historyCursor
    const copyId = g.duplicateVoice(0, { description: 'voice 0 (копия)', color: '#123456', mono: true })
    expect(copyId).toBe(1)
    await until(() => !hasState(1), 'запись покойника вычищена и у дубля с выбранным цветом')

    const copy = g.voices.value.find((v) => v.id === 1)!
    expect([copy.color, copy.mono, copy.description]).toEqual(['#123456', true, 'voice 0 (копия)'])
    // Ни красного покойника, ни зелёного оригинала — выбранный.
    expect(copy.color).not.toBe(RED_MUTED.color)
    expect(copy.color).not.toBe(VOICE0_STATE.color)
    // Один жест — ОДИН шаг журнала, и он того же вида, что у мгновенного дубля.
    expect(g.model.value!.historyCursor).toBe(stepsAfterRemove + 1)
    expect(g.model.value!.historySteps[stepsAfterRemove]!.kind).toBe('voice-add')

    // Одна отмена уносит копию целиком.
    g.undoEdit()
    expect(h.voiceIds()).toEqual([0])
    expect(g.model.value!.historyCursor).toBe(cursorBefore + 1)
  })

  test('голос, у которого записи не было, её и не заводит', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const newId = g.addVoice(NEW_VOICE, null)
    expect(newId).toBe(2) // свободный id, ничьим не бывший
    await new Promise((aResolve) => setTimeout(aResolve, 150))
    expect(hasState(2)).toBe(false)
    expect(Object.keys(voiceState()).sort()).toEqual(['0', '1']) // секция не выросла и не усохла
  })
})

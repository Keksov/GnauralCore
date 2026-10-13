// ЗАМОК NP7.6 (new-project, NP-D29) — ОТМЕНА УДАЛЕНИЯ ГОЛОСА ВОЗВРАЩАЕТ ЕГО ИСКЛЮЧЕНИЕ ИЗ ОБЩИХ ГРАФИКОВ.
//
// Решение владельца (выбор на приёмке NP7.1): «возвращать всё». До него действовало решение NP1.4:
// удаление вычищало id из секции `mixExcluded`, отмена возвращала голос в общую волну и общий спектр
// «по умолчанию», и «был исключён» удаления не переживало — осознанная потеря. Теперь исключение
// едет в lifecycle-дельте удаления рядом с цветом и приглушением (NP5.5, поле `voiceState`) — одна
// модель на обе секции, которые ключуются id голоса.
//
// ЧТО ЗДЕСЬ, А ЧТО В СОСЕДНИХ ФАЙЛАХ. Само правило — чистое, его края (шаг без поля, мусор) заперты в
// voice-state-model.test.ts. Здесь — СВЯЗКА, где промахнуться можно при зелёном чистом юните: что
// композабл снимает членство ДО транзакции (после неё голоса уже нет), что модель кладёт его в шаг,
// что шаг уезжает в журнал на сервере с этим полем (иначе отмене после перезапуска нечего читать) и
// что отмена, повтор и откат журнала доводят его и до множества в памяти, и до СЕКЦИИ ПРОЕКТА.
//
// ОСНАСТКА — СВОЙ экземпляр композабла в своём effectScope (образец np14/np55), свой файл, свой проект.
// Дисциплина общего прогона (bun делит модули между файлами):
//   * pinia создаётся ТОЛЬКО если активной нет, и не больше одного раза за файл: вторая активная
//     pinia уводит у общего синглтона дорожек стор следующего файла набора;
//   * общий синглтон дорожек не трогается вовсе — голоса и правки только у своего экземпляра;
//   * стаб держит НАСТОЯЩЕЕ хранилище секций, но только СВОЕГО проекта, и считает только свои пачки
//     журнала, подтверждая ровно принятое (QA-I66);
//   * каждый экземпляр останавливается, а отложенные записи досылаются ДО того, как уйдёт стаб.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'

import type { GnauralScheduleData, ProjectUndoLogCommit } from '../protocol'
import { GTrackModel, isLifecycleDelta, type GTrackVoiceSpec } from './gtrack-model'
import { readMixSection } from './lifecycle-section-stamp'
import { commitToStep } from './undo-log-adoption'
import { flushPendingProjectWritesAwaited } from './use-project'
import { useGtrackLanes } from './use-gtrack-lanes'
import { mixExcludedAfterLifecycleStep } from './voice-state-model'

const FILE = 'C:/probe/np76-mix-exclusion-undo.gnaural'
const PROJECT_ID = 'np76-project'
const MIX_SECTION = 'mixExcluded'

/** Три ТОНАЛЬНЫХ голоса 0, 1, 2 — у каждого по умолчанию своя дорожка (GT-D13). */
const scheduleFixture = (): unknown => ({
  title: 'np76',
  author: 'np76',
  description: 'mix exclusion survives voice removal undo',
  totalTimeSec: 30,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 3,
  voices: [0, 1, 2].map((aVoiceId) => ({
    id: aVoiceId,
    type: 'binaural',
    typeIndex: 0,
    description: `voice ${aVoiceId}`,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 30,
    entryCount: 3,
    entries: [0, 1].map((aIndex) => ({
      startSec: aIndex * 15,
      endSec: (aIndex + 1) * 15,
      durationSec: 15,
      baseFreqStart: 400 + aVoiceId * 10 + aIndex,
      baseFreqEnd: 400 + aVoiceId * 10 + aIndex + 1,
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
    <voicecount>3</voicecount>
    <totaltime>30</totaltime>
    <loops>1</loops>
${[0, 1, 2].map((aVoiceId) => `    <voice>
        <id>${aVoiceId}</id>
        <type>0</type>
        <description>voice ${aVoiceId}</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>3</entrycount>
        <entries>
            <entry duration="15" basefreq="${400 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="15" basefreq="${401 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="${402 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>`).join('\n')}
</gnaural>
`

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
/** Коммиты журнала ЭТОГО проекта — оракул «что вправду уехало в журнал на сервере». */
const ownCommits: { readonly cid?: string, readonly atMs?: number, readonly payload?: { readonly kind?: unknown, readonly voices?: unknown } }[] = []

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

const projectInfo = (): unknown => ({
  id: PROJECT_ID,
  dir: 'C:/probe/projects/np76',
  source: { path: FILE, name: 'np76-mix-exclusion-undo.gnaural', bytes: 900, mtimeMs: mtime, hash: 'np76hash' },
  sourceStatus: 'ok',
  createdAt: '2026-09-27',
  updatedAt: '2026-09-27',
  sections: [...sections.keys()],
  undoJournalBytes: null,
  projectBytes: 0,
})

beforeAll(() => {
  // Не больше одной pinia на файл и только если активной нет (см. шапку).
  if (getActivePinia() === undefined) setActivePinia(createPinia())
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
      return json({ id: PROJECT_ID, matchesSource: false, currentHash: 'np76hash', currentBytes: 900, shadow: null })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      const batch = JSON.parse(String(aInit?.body ?? '{}')) as { id?: string, commits?: typeof ownCommits }
      // QA-I66, правило 2 — собираем только СВОЙ проект: очередь журнала общая на весь прогон bun.
      if (batch.id === PROJECT_ID) ownCommits.push(...(batch.commits ?? []))
      // QA-I66, правило 1 — подтверждаем РОВНО принятое, иначе пачка пересылается до конца прогона.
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
      // Только СВОЙ проект: отложенные записи секций соседних файлов идут через этот же fetch.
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

/** Экземпляры, поднятые тестом, — останавливаются после него, а их записи досылаются до ухода стаба. */
const scopes: EffectScope[] = []

afterEach(async () => {
  await flushPendingProjectWritesAwaited(2000)
  for (const scope of scopes.splice(0)) scope.stop()
})

afterAll(async () => {
  await flushPendingProjectWritesAwaited(2000)
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

// Срок КОРОЧЕ собственного срока bun (5 с): падение должно назвать, чего не дождались.
const until = async (aCond: () => boolean, aWhat: string, aMs = 3000): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aCond()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${aMs} мс: ${aWhat}`)
    await new Promise((aResolve) => setTimeout(aResolve, 20))
  }
}

/** Секция `mixExcluded` такой, какой её видит ПРОЕКТ (переоткрытие читает именно её). QF2 (QF-D7):
 *  форма секции с пометкой позиции журнала — разбирается тем же чтением, что и у продакшена. */
const sectionMix = (): number[] | null => {
  const value = readMixSection(sections.get(MIX_SECTION)).excluded
  return value === null ? null : [...(value as number[])].sort((a, b) => a - b)
}
const sameIds = (aActual: number[] | null, aExpected: number[]): boolean =>
  aActual !== null && aActual.length === aExpected.length && aActual.every((id, i) => id === aExpected[i])

/**
 * Поднять экземпляр на свой файл. `aSeed` — секция `mixExcluded`, с которой проект «открывается»:
 * исключение приходит тем же путём, каким его видит живой редактор (восстановление из проекта), и
 * ждём мы его прихода — иначе поздний ответ восстановления перетёр бы то, что тест успел сделать.
 */
const openHarness = async (aSeed: readonly number[] | null, aKeepSections = false) => {
  if (!aKeepSections) {
    sections.clear()
    if (aSeed !== null) sections.set(MIX_SECTION, [...aSeed])
  }
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  scopes.push(scope)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  pathRef.value = FILE
  scheduleRef.value = scheduleFixture() as GnauralScheduleData
  await nextTick()
  await until(() => gtracks.model.value !== null, 'модель собрана')
  const seeded = aKeepSections ? (sectionMix() ?? []) : (aSeed ?? [])
  await until(() => seeded.every((id) => !gtracks.isVoiceInMix(id)), 'исключения восстановлены из проекта')
  const voiceIds = (): number[] => gtracks.voices.value.map((v) => v.id)
  return { gtracks, voiceIds }
}

/** Lifecycle-дельты последнего лёгшего в журнал шага. */
const lastLifecycle = (aModel: { historySteps: readonly { voices: readonly unknown[] }[], historyCursor: number }) => {
  const step = aModel.historySteps[aModel.historyCursor - 1]
  return (step?.voices ?? []).filter((d) => isLifecycleDelta(d as never)) as readonly {
    op: string
    voiceId: number
    mixExcluded?: unknown
  }[]
}

describe('NP7.6: отмена удаления голоса возвращает его исключение из общих графиков', () => {
  test('удалить исключённый -> отменить -> повторить -> отменить: память и секция проекта следуют', async () => {
    const h = await openHarness([1])
    const g = h.gtracks

    // ПРЕДПОСЫЛКА: голос 1 исключён, и в памяти, и в проекте.
    expect(g.isVoiceInMix(1)).toBe(false)
    expect(g.mixVoiceIds.value).toEqual([0, 2])
    expect(sectionMix()).toEqual([1])

    // --- УДАЛЕНИЕ. Членство уехало в дельту, id из множества ушёл (мёртвый номер не держим).
    expect(g.removeVoice(1)).toBe(true)
    expect(h.voiceIds()).toEqual([0, 2])
    const removed = lastLifecycle(g.model.value!)
    expect(removed.map((d) => [d.op, d.voiceId, d.mixExcluded])).toEqual([['remove', 1, true]])
    expect(g.mixVoiceIds.value).toEqual([]) // полный микс: исключённых среди живых нет
    // Состояние ПОСЛЕ удаления должно лечь и в проект — иначе проверка отмены ниже прошла бы сама собой.
    await until(() => sameIds(sectionMix(), []), 'удаление вычистило id из секции')

    // --- ОТМЕНА: голос вернулся ИСКЛЮЧЁННЫМ — в памяти и в проекте.
    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(g.isVoiceInMix(1)).toBe(false)
    expect(g.mixVoiceIds.value).toEqual([0, 2])
    await until(() => sameIds(sectionMix(), [1]), 'отмена вернула исключение в секцию проекта')

    // --- ПОВТОР снимает его снова.
    g.redoEdit()
    expect(h.voiceIds()).toEqual([0, 2])
    expect(g.mixVoiceIds.value).toEqual([])
    await until(() => sameIds(sectionMix(), []), 'повтор удаления снова вычистил id')

    // --- И ещё одна отмена возвращает — шаг переигрывается сколько угодно раз.
    g.undoEdit()
    expect(g.isVoiceInMix(1)).toBe(false)
    await until(() => sameIds(sectionMix(), [1]), 'вторая отмена вернула исключение')
  })

  test('удаление НЕ исключённого голоса: после отмены он в миксе, чужое исключение на месте', async () => {
    const h = await openHarness([0]) // голос 0 исключён — контроль «соседа не задело»
    const g = h.gtracks
    expect(g.isVoiceInMix(1)).toBe(true)

    expect(g.removeVoice(1)).toBe(true)
    expect(lastLifecycle(g.model.value!).map((d) => [d.op, d.voiceId, d.mixExcluded])).toEqual([['remove', 1, false]])
    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(g.isVoiceInMix(1)).toBe(true) // исключение НЕ появилось
    expect(g.isVoiceInMix(0)).toBe(false)
    expect(g.mixVoiceIds.value).toEqual([1, 2])
    await flushPendingProjectWritesAwaited(2000)
    expect(sectionMix()).toEqual([0])
  })

  test('САМАЯ ОПАСНАЯ: удалил исключённый, новый занял его id, отменил добавление, отменил удаление', async () => {
    // Удаляем голос с НАИБОЛЬШИМ id — только тогда номер переиспользуется (`nextVoiceId`).
    const h = await openHarness([2])
    const g = h.gtracks

    expect(g.removeVoice(2)).toBe(true)
    const newId = g.addVoice(NEW_VOICE, { modes: ['base'], soloMode: 'off' })
    expect(newId).toBe(2) // ПРЕДПОСЫЛКА: номер вправду переиспользован
    expect(lastLifecycle(g.model.value!).map((d) => [d.op, d.voiceId, d.mixExcluded])).toEqual([['add', 2, false]])
    expect(g.isVoiceInMix(2)).toBe(true) // новый голос исключения покойника не наследует

    g.undoEdit() // отмена добавления
    expect(h.voiceIds()).toEqual([0, 1])
    g.undoEdit() // отмена удаления — вернуть исключение может только дельта удаления
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(g.isVoiceInMix(2)).toBe(false)
    await until(() => sameIds(sectionMix(), [2]), 'исключение старого голоса вернулось в секцию')
  })

  test('откат журнала через оба шага разом возвращает исключение', async () => {
    const h = await openHarness([2])
    const g = h.gtracks
    const cursorBefore = g.model.value!.historyCursor

    expect(g.removeVoice(2)).toBe(true)
    expect(g.addVoice(NEW_VOICE, null)).toBe(2)
    await until(() => sameIds(sectionMix(), []), 'удаление и добавление оставили множество пустым')

    expect(g.rollbackToCursor(cursorBefore)).toBe(true)
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(g.isVoiceInMix(2)).toBe(false)
    await until(() => sameIds(sectionMix(), [2]), 'откат вернул исключение в секцию')
  })

  test('переоткрытие проекта после отмены: исключение читается из секции', async () => {
    const first = await openHarness([1])
    expect(first.gtracks.removeVoice(1)).toBe(true)
    await until(() => sameIds(sectionMix(), []), 'удаление легло в секцию')
    first.gtracks.undoEdit()
    await until(() => sameIds(sectionMix(), [1]), 'отмена легла в секцию')
    await flushPendingProjectWritesAwaited(2000)
    for (const scope of scopes.splice(0)) scope.stop() // редактор закрыт

    // Тот же файл, тот же проект, секции как на диске.
    const reopened = await openHarness(null, true)
    expect(reopened.voiceIds()).toEqual([0, 1, 2])
    expect(reopened.gtracks.isVoiceInMix(1)).toBe(false)
    expect(reopened.gtracks.mixVoiceIds.value).toEqual([0, 2])
  })

  test('шаг удаления уезжает в журнал на сервере С исключением — отмене после перезапуска есть что читать', async () => {
    const h = await openHarness([1])
    const g = h.gtracks
    const stepId = (() => {
      expect(g.removeVoice(1)).toBe(true)
      return g.model.value!.historySteps[g.model.value!.historyCursor - 1]!.id
    })()
    await until(() => ownCommits.some((c) => c.cid === stepId), 'коммит voice-remove уехал в журнал на сервере')

    // Ровно то, что прочтёт открытие после перезапуска: коммит журнала -> шаг -> правило отмены.
    const sent = ownCommits.find((c) => c.cid === stepId)!
    const step = commitToStep(JSON.parse(JSON.stringify(sent)) as ProjectUndoLogCommit)
    expect(step).not.toBeNull()
    expect(step!.kind).toBe('voice-remove')
    const back = mixExcludedAfterLifecycleStep(new Set<number>(), step!, 'undo')
    expect(back === null ? null : [...back]).toEqual([1])
  })
})

describe('NP7.6: модель везёт членство в миксе одной записью с voiceState', () => {
  const model = (): GTrackModel => new GTrackModel(scheduleFixture() as GnauralScheduleData)
  const lifecycle = (aModel: GTrackModel) =>
    aModel.historySteps[aModel.historyCursor - 1]!.voices.filter(isLifecycleDelta)

  test('удаление: сказанное — в дельте, несказанное — отсутствует (а не `undefined`)', () => {
    const m = model()
    m.edit(() => m.removeVoice(1, [], { voiceState: undefined, mixExcluded: true }), 'voice-remove')
    const [d] = lifecycle(m)
    expect(d!.mixExcluded).toBe(true)
    // Ключ с `undefined` правило NP5.5 прочло бы как «записи нет» и вычистило бы чужую запись.
    expect('voiceState' in d!).toBe(false)
  })

  test('удаление без записи молчит об обеих секциях (так выглядят все шаги до NP5.5/NP7.6)', () => {
    const m = model()
    m.edit(() => m.removeVoice(1), 'voice-remove')
    const [d] = lifecycle(m)
    expect('voiceState' in d!).toBe(false)
    expect('mixExcluded' in d!).toBe(false)
  })

  test('добавление: новый голос ничего не наследует — `voiceState: null`, `mixExcluded: false`', () => {
    const m = model()
    m.edit(() => { m.addVoice(NEW_VOICE) }, 'voice-add')
    const [d] = lifecycle(m)
    expect([d!.op, d!.voiceState, d!.mixExcluded]).toEqual(['add', null, false])
  })
})

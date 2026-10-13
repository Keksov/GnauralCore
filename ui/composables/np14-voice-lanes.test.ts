// ЗАМОК NP1.4 (new-project, NP-D6) — УДАЛЕНИЕ И ВОЗВРАТ ГОЛОСА ВИДНЫ В ДОРОЖКАХ.
//
// Решение владельца дословно: «Членство в дорожках — часть дельты (дорожки — секция, не журнал):
// remove вычищает voiceId из дорожек и удаляет опустевшие; undo возвращает голос в те же дорожки на
// те же позиции, воссоздавая удалённые дорожки по снимку.»
//
// ЧТО ИМЕННО СТЕРЕЖЁТСЯ ЗДЕСЬ, а что в соседнем файле. Сами правила — чистые, и они заперты в
// voice-lifecycle-lanes.test.ts. Этот замок про СВЯЗКУ: что композабл снимает членство ДО
// транзакции (после неё снимать уже нечего), кладёт его в шаг журнала, а на отмене/повторе
// переигрывает — и делает это ПОСЛЕ восстановления состояния, иначе воссозданная дорожка поднимется
// через mapStoredLane без вернувшегося голоса и окажется пустой. Промахнуться в любом из этих мест
// можно так, что чистые юниты останутся зелёными.
//
// ОСНАСТКА — СВОЙ экземпляр композабла в своём effectScope (образец reset-initial-clear-history,
// f0019): синглтон дорожек один на весь прогон bun и в полном наборе приходит с моделью и историей
// СОСЕДНЕГО файла. Замок на синглтоне был бы зелен соло и красен в наборе — то есть бесполезен
// именно там, где нужен. Подменён ровно один шов — fetch.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import type { GTrackVoiceSpec } from './gtrack-model'
import { useGtrackLanes } from './use-gtrack-lanes'

const FILE = 'C:/probe/np14-voice-lanes.gnaural'
const PROJECT_ID = 'np14-project'

/** Три ТОНАЛЬНЫХ голоса: раскладка по умолчанию даёт каждому свою дорожку (GT-D13), и удаление
 *  среднего оставляет соседей по обе стороны — иначе «позиция сохранилась» проверялось бы на
 *  краю, где она совпадает с любым другим ответом. */
const scheduleFixture = (): unknown => ({
  title: 'np14',
  author: 'np14',
  description: 'voice lifecycle lanes',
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
            <entry duration="15" basefreq="${200 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="15" basefreq="${201 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="${202 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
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
/** Коммиты журнала, приехавшие от ЭТОГО проекта (QA-I66 — см. стаб ниже). */
const ownCommits: { readonly payload?: { readonly kind?: unknown } }[] = []

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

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
    if (url.includes('/api/projects/open')) {
      return json({
        id: PROJECT_ID,
        dir: 'C:/probe/projects/np14',
        source: { path: FILE, name: 'np14-voice-lanes.gnaural', bytes: 900, mtimeMs: mtime, hash: 'np14hash' },
        sourceStatus: 'ok',
        createdAt: '2026-09-16',
        updatedAt: '2026-09-16',
        sections: [],
        undoJournalBytes: null,
        projectBytes: 0,
      })
    }
    if (url.includes('/api/projects/shadow')) {
      return json({ id: PROJECT_ID, matchesSource: false, currentHash: 'np14hash', currentBytes: 900, shadow: null })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      const batch = JSON.parse(String(aInit?.body ?? '{}')) as {
        id?: string
        commits?: { readonly payload?: { readonly kind?: unknown } }[]
      }
      // QA-I66 (F-0064), правило 2 — СОБИРАЕМ ТОЛЬКО СВОЙ ПРОЕКТ: очередь журнала (pendingUndoLog в
      // use-project) — модуль на весь прогон bun, и через этот же глобальный fetch идут пачки
      // соседних файлов набора. Оракул ниже обязан смотреть на свой трафик.
      if (batch.id === PROJECT_ID) ownCommits.push(...(batch.commits ?? []))
      // QA-I66, правило 1 — ПОДТВЕРЖДАЕМ РОВНО СТОЛЬКО, СКОЛЬКО ПРИНЯЛИ. `appended: 0` не снимает
      // пачку с очереди (dropAcknowledgedUndoLogCommits режет по appended+skipped), и она
      // пересылается по таймеру до конца прогона, отравляя стабы СЛЕДУЮЩИХ файлов.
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
    if (url.includes('/api/projects/section')) return json({ id: PROJECT_ID, section: null })
    return json({})
  }) as typeof fetch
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

const makeHarness = async () => {
  setActivePinia(createPinia())
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  pathRef.value = FILE
  scheduleRef.value = scheduleFixture() as GnauralScheduleData
  await nextTick()
  await until(() => gtracks.model.value !== null, 'модель собрана')
  const voiceIds = (): number[] => gtracks.voices.value.map((v) => v.id)
  const laneIds = (): number[] => gtracks.lanes.value.map((l) => l.id)
  const laneVoices = (aLaneId: number): number[] | undefined =>
    gtracks.lanes.value.find((l) => l.id === aLaneId)?.voiceIds.slice()
  return { gtracks, voiceIds, laneIds, laneVoices }
}

describe('NP1.4: удаление и возврат голоса ведут за собой дорожки', () => {
  test('удаление из середины, отмена и повтор — голос и дорожки на прежних местах', async () => {
    const h = await makeHarness()
    const g = h.gtracks

    // --- ПОДГОТОВКА раскладки. По умолчанию у каждого тонального голоса своя дорожка (GT-D13);
    // первую расширяем до трёх голосов, чтобы удаляемый стоял В СЕРЕДИНЕ.
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(h.laneIds()).toHaveLength(3)
    const [wide, own, other] = h.laneIds() as [number, number, number]
    g.toggleLaneVoice(wide, 1)
    g.toggleLaneVoice(wide, 2)
    g.setLaneSolo(own, 'wave') // настройка, которую снимок обязан пронести через удаление
    g.setLaneGraphHeight(own, 'curve', 123)
    expect(h.laneVoices(wide)).toEqual([0, 1, 2])
    expect(h.laneVoices(own)).toEqual([1])
    expect(h.laneVoices(other)).toEqual([2])

    // ПРЕДПОСЫЛКА: ожидаемое после удаления состояние сейчас ЛОЖНО (голос есть, дорожка своя есть).
    const stepsBefore = g.model.value!.historySteps.length

    // --- ДЕЙСТВИЕ: удалить голос 1.
    expect(g.removeVoice(1)).toBe(true)

    expect(h.voiceIds()).toEqual([0, 2])
    expect(h.laneIds()).toEqual([wide, other]) // опустевшая дорожка ушла
    expect(h.laneVoices(wide)).toEqual([0, 2]) // id вычищен, соседи не перепутались
    expect(h.laneVoices(other)).toEqual([2])
    const step = g.model.value!.historySteps[stepsBefore]
    expect(step?.kind).toBe('voice-remove')
    expect(g.model.value!.historySteps).toHaveLength(stepsBefore + 1)

    // --- ОТМЕНА: голос на прежнем индексе модели И в прежних дорожках на прежних позициях.
    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(h.laneIds()).toEqual([wide, own, other]) // дорожка воссоздана НА ПРЕЖНЕМ МЕСТЕ
    expect(h.laneVoices(wide)).toEqual([0, 1, 2]) // ровно в середину, а не в хвост
    expect(h.laneVoices(own)).toEqual([1])
    const reborn = g.lanes.value.find((l) => l.id === own)!
    expect(reborn.soloMode).toBe('wave')
    expect(reborn.curveHeight).toBe(123)

    // --- ПОВТОР: снова удалён, и раскладка та же, что после удаления.
    g.redoEdit()
    expect(h.voiceIds()).toEqual([0, 2])
    expect(h.laneIds()).toEqual([wide, other])
    expect(h.laneVoices(wide)).toEqual([0, 2])

    // Шаг жизненного цикла доезжает до журнала НА СЕРВЕРЕ, а не живёт только в памяти: членство в
    // дорожках уехало внутри этого коммита, и без него отмене после перезапуска нечего читать.
    // Смотрим ровно свой трафик — чужие пачки в ownCommits не попадают (QA-I66).
    await until(
      () => ownCommits.some((c) => c.payload?.kind === 'voice-remove'),
      'коммит voice-remove уехал в журнал на сервере',
    )
  })

  test('addVoice заводит дорожку; отмена убирает и голос, и её', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const lanesBefore = h.laneIds()
    const stepsBefore = g.model.value!.historySteps.length

    const newId = g.addVoice(NEW_VOICE, { modes: ['base', 'beat'], soloMode: 'off' })
    expect(newId).not.toBeNull()
    expect(h.voiceIds()).toEqual([0, 1, 2, newId!])
    expect(h.laneIds()).toHaveLength(lanesBefore.length + 1)
    const newLane = g.lanes.value[g.lanes.value.length - 1]!
    expect(newLane.voiceIds).toEqual([newId!])
    expect(newLane.modes).toEqual(['base', 'beat'])
    expect(g.model.value!.historySteps[stepsBefore]?.kind).toBe('voice-add')

    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(h.laneIds()).toEqual(lanesBefore) // дорожка ушла вместе с голосом

    // Повтор возвращает обоих — и дорожку с той же настройкой.
    g.redoEdit()
    expect(h.voiceIds()).toEqual([0, 1, 2, newId!])
    expect(h.laneIds()).toHaveLength(lanesBefore.length + 1)
    expect(g.lanes.value[g.lanes.value.length - 1]!.voiceIds).toEqual([newId!])
    expect(g.lanes.value[g.lanes.value.length - 1]!.modes).toEqual(['base', 'beat'])
  })

  test('addVoice без дорожки голос не показывает, и отмене нечего воссоздавать', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const lanesBefore = h.laneIds()
    const newId = g.addVoice(NEW_VOICE, null)
    expect(newId).not.toBeNull()
    expect(h.voiceIds()).toHaveLength(4)
    expect(h.laneIds()).toEqual(lanesBefore)
    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(h.laneIds()).toEqual(lanesBefore)
  })

  test('duplicateVoice кладёт копию в дорожку такой же настройки сразу за дорожкой оригинала', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const [first, second, third] = h.laneIds() as [number, number, number]
    g.setLaneSolo(second, 'spectrum')

    const copyId = g.duplicateVoice(1, { description: 'копия' })
    expect(copyId).not.toBeNull()
    // Копия встаёт сразу за оригиналом и в расписании (модель, NP-D6), и в списке дорожек.
    expect(h.voiceIds()).toEqual([0, 1, copyId!, 2])
    const ids = h.laneIds()
    expect(ids).toHaveLength(4)
    expect(ids[0]).toBe(first)
    expect(ids[1]).toBe(second)
    expect(ids[3]).toBe(third)
    const copyLane = g.lanes.value[2]!
    expect(copyLane.voiceIds).toEqual([copyId!])
    expect(copyLane.soloMode).toBe('spectrum')

    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(h.laneIds()).toEqual([first, second, third])
  })

  test('NP7.10: выбор в диалоге дубля (имя, цвет, mono) вид дорожки копии НЕ меняет', async () => {
    // Диалог выбирает свойства ГОЛОСА; дорожку копии по-прежнему решает оригинал (NP1.4).
    const h = await makeHarness()
    const g = h.gtracks
    const [, second] = h.laneIds() as [number, number, number]
    g.setLaneSolo(second, 'spectrum')
    const own = g.lanes.value[1]!

    const copyId = g.duplicateVoice(1, { description: 'копия', color: '#123456', mono: true })
    expect(copyId).not.toBeNull()
    expect(h.voiceIds()).toEqual([0, 1, copyId!, 2])
    const copyLane = g.lanes.value[2]!
    expect(copyLane.voiceIds).toEqual([copyId!])
    expect([copyLane.soloMode, [...copyLane.modes]]).toEqual([own.soloMode, [...own.modes]])
    // …а выбранное доехало до голоса.
    const copy = g.voices.value.find((v) => v.id === copyId)!
    expect([copy.color, copy.mono]).toEqual(['#123456', true])
  })

  test('голос в ДВУХ дорожках возвращается в обе, каждая на свою позицию', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const [wide, own, other] = h.laneIds() as [number, number, number]
    g.toggleLaneVoice(wide, 1) // дорожка 0: [0, 1]
    g.toggleLaneVoice(other, 1) // дорожка 2: [2, 1]
    expect(h.laneVoices(wide)).toEqual([0, 1])
    expect(h.laneVoices(other)).toEqual([2, 1])

    expect(g.removeVoice(1)).toBe(true)
    expect(h.laneIds()).toEqual([wide, other])
    expect(h.laneVoices(wide)).toEqual([0])
    expect(h.laneVoices(other)).toEqual([2])

    g.undoEdit()
    expect(h.laneIds()).toEqual([wide, own, other])
    expect(h.laneVoices(wide)).toEqual([0, 1])
    expect(h.laneVoices(own)).toEqual([1])
    expect(h.laneVoices(other)).toEqual([2, 1])
  })

  test('откат журнала через несколько шагов возвращает и голос, и дорожки', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const lanesBefore = h.laneIds()
    const cursorBefore = g.model.value!.historyCursor

    expect(g.removeVoice(1)).toBe(true)
    const added = g.addVoice(NEW_VOICE, { modes: ['base'] })
    expect(added).not.toBeNull()
    expect(h.voiceIds()).toEqual([0, 2, added!])

    // Один откат сразу на два шага — именно он ходил мимо крючка отмены.
    expect(g.rollbackToCursor(cursorBefore)).toBe(true)
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(h.laneIds()).toEqual(lanesBefore)
    expect(h.laneVoices(lanesBefore[1]!)).toEqual([1])
  })

  test('удалённый голос покидает микс, а отмена возвращает его исключение (NP-D29 вместо решения NP1.4)', async () => {
    // До NP7.6 здесь стояло обратное: вернувшийся голос приходил в микс «по умолчанию» (осознанная
    // потеря NP1.4). Владелец выбрал «возвращать всё»; подробный замок — np76-mix-exclusion-undo.
    const h = await makeHarness()
    const g = h.gtracks
    g.setVoiceInMix(1, false)
    expect(g.isVoiceInMix(1)).toBe(false)

    expect(g.removeVoice(1)).toBe(true)
    expect(g.mixVoiceIds.value).toEqual([]) // мёртвого id в исключённых не осталось: микс полный

    g.undoEdit()
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(g.isVoiceInMix(1)).toBe(false)
  })

  test('ОТМЕНА добавления тоже чистит за исчезнувшим голосом: микс и выделение', async () => {
    // Вторая дверь в ту же уборку: голос исчезает не жестом удаления, а откатом добавления, и
    // обходит removeVoice целиком — чистит его крючок отмены.
    const h = await makeHarness()
    const g = h.gtracks
    const newId = g.addVoice(NEW_VOICE, { modes: ['base'] })!
    const newLane = g.lanes.value[g.lanes.value.length - 1]!.id
    g.setVoiceInMix(newId, false)
    g.selectPoint(newLane, { voiceId: newId, pointIndex: 0 })
    expect(g.isVoiceInMix(newId)).toBe(false)
    expect(g.selection.value?.voiceId).toBe(newId)

    g.undoEdit()

    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(g.selection.value).toBeNull()
    // Исключённых не осталось вовсе: мёртвый id уехал бы в секцию проекта и выключил бы из общего
    // графика любой голос, получивший этот номер мимо журнала.
    expect(g.mixVoiceIds.value).toEqual([])
    g.redoEdit()
    // Повтор возвращает голос таким, каким его записал шаг ДОБАВЛЕНИЯ, — в миксе (NP7.6: дельта
    // добавления несёт `mixExcluded: false`). Исключение, сделанное уже после, — не часть этого шага,
    // ровно как и приглушение (NP5.5).
    expect(g.isVoiceInMix(newId)).toBe(true)
  })

  test('выделение на удалённом голосе снимается', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const [, own] = h.laneIds() as [number, number]
    g.selectPoint(own, { voiceId: 1, pointIndex: 0 })
    expect(g.selection.value?.voiceId).toBe(1)
    expect(g.removeVoice(1)).toBe(true)
    expect(g.selection.value).toBeNull()
  })

  test('фокус клавиатуры уходит соседу, а не остаётся на исчезнувшей дорожке (AH2.1)', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const [, own, other] = h.laneIds() as [number, number, number]

    // Прямое удаление: фокус стоял на дорожке, которую удаление опустошит.
    g.setFocusedLane(own)
    expect(g.focusedLaneId.value).toBe(own)
    expect(g.removeVoice(1)).toBe(true)
    expect(g.focusedLaneId.value).toBe(other) // следующая видимая, как у removeLane (GT10.44)

    // Та же дверь через ОТМЕНУ добавления: дорожку уносит крючок отмены.
    g.undoEdit()
    const newId = g.addVoice(NEW_VOICE, { modes: ['base'] })!
    expect(newId).toBeGreaterThan(2)
    const newLane = g.lanes.value[g.lanes.value.length - 1]!.id
    g.setFocusedLane(newLane)
    expect(g.focusedLaneId.value).toBe(newLane)
    g.undoEdit()
    expect(g.focusedLaneId.value).not.toBe(newLane)
    expect(g.focusedLaneId.value).not.toBeNull() // фокус передан соседу, а не потерян
  })

  test('removeVoice отказывается от голоса, которого нет, и ничего не трогает', async () => {
    const h = await makeHarness()
    const g = h.gtracks
    const steps = g.model.value!.historySteps.length
    expect(g.removeVoice(4242)).toBe(false)
    expect(h.voiceIds()).toEqual([0, 1, 2])
    expect(g.model.value!.historySteps).toHaveLength(steps)
  })

  test('дорожка с id ИСЧЕЗНУВШЕГО голоса не роняет resolveLane и не показывает пустого голоса', async () => {
    // Путь мимо removeVoice: голос убран прямо транзакцией, дорожки о нём ещё не знают — ровно то
    // состояние, в которое попадает всякий, кто позовёт модель напрямую (реплей, чужой код).
    const h = await makeHarness()
    const g = h.gtracks
    const own = h.laneIds()[1]!
    expect(g.applyEditTransaction((m) => m.removeVoice(1), 'voice-remove')).toBe(true)
    expect(h.voiceIds()).toEqual([0, 2])
    expect(h.laneVoices(own)).toEqual([1]) // мёртвый id ещё в дорожке

    const resolved = g.visibleLanes.value.find((l) => l.id === own)
    expect(resolved).toBeDefined()
    expect(resolved!.voices).toEqual([]) // пустых мест в списке голосов нет
    expect(resolved!.voiceIds).toEqual([1])
  })
})

// GAF3.3 (gnauralcore-audit-fixes, GAF-D7) — запись слоя дорожек в файл отдельным модулем.
//
// Модуль поднимается сам по себе, без слоя: порядок объявлений внутри него иначе проверял бы только живой
// редактор. Правила записи целиком (паузы, плашка, гонка своей записи, живая правка) заперты на настоящем слое —
// f0070-write-retry, np713-own-write-race, f0136-live-edit-write-wait, et24-write-by-tab; здесь — договор со
// слоем: чья перезагрузка, что запарковано, что удержано и что забывается при новой модели.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { computed, effectScope, ref, shallowRef } from 'vue'

import { AudioApiError, audioApi } from '../audio-api'
import type { GnauralScheduleData } from '../protocol'
import { createLaneFileWrite, type LaneFileWriteDeps } from './lane-file-write'
import type { WriteRetryClock } from './write-retry'

const FILE = 'C:/probe/gaf33-lane-file-write.gnaural'
const DOC = '<?xml version="1.0"?>\n<gnaural>\n</gnaural>\n'

const real = { fetchEditorDocument: audioApi.fetchEditorDocument, saveEditorDocument: audioApi.saveEditorDocument }
let fetchDoc: () => Promise<{ content: string; modifiedAtMs: number }>
let saved: string[]
let saveDoc: () => Promise<{ changed: boolean; modifiedAtMs: number }>
beforeEach(() => {
  saved = []
  fetchDoc = () => Promise.resolve({ content: DOC, modifiedAtMs: 100 })
  saveDoc = () => Promise.resolve({ changed: true, modifiedAtMs: 200 })
  Object.assign(audioApi, {
    fetchEditorDocument: () => fetchDoc(),
    saveEditorDocument: (aRequest: { content: string }) => { saved.push(aRequest.content); return saveDoc() },
  })
})
afterEach(() => { Object.assign(audioApi, real) })

function make() {
  const timers = new Map<number, { fn: () => void; delay: number }>()
  let nextId = 1
  const clock = {
    now: () => 1_000,
    setTimeout: (fn: () => void, delay: number) => { timers.set(nextId, { fn, delay }); return nextId++ },
    clearTimeout: (id: unknown) => { timers.delete(id as number) },
  } as WriteRetryClock
  const filePath = ref<string | null>(FILE)
  const schedule = shallowRef<GnauralScheduleData | null>(null)
  const state = ref({
    isDirty: true, inTransaction: false, historySteps: [{ id: 's1' }], historyCursor: 1, currentSignature: 'sig',
    liveEditKey: null, schedule: { title: '', author: '', description: '', loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false, totalTimeSec: 0, voices: [] }, restoredVoiceBlocks: new Map(), toScheduleWithIds: () => ({}),
  })
  const rebuilt: unknown[] = []
  const live = { dragging: false }
  const scope = effectScope(true)
  const w = scope.run(() => createLaneFileWrite({
    filePath,
    schedule,
    model: state as unknown as LaneFileWriteDeps['model'],
    dirty: computed(() => state.value.isDirty),
    dragging: () => live.dragging,
    settleLiveEdit: () => {},
    rebuild: (aData) => { rebuilt.push(aData) },
    clock,
    publishNotices: false,
  }))!
  return { w, state, filePath, schedule, timers, rebuilt, live, scope }
}
const dump = (aTitle: string): GnauralScheduleData => ({ title: aTitle }) as unknown as GnauralScheduleData

describe('внешняя правка', () => {
  test('против незаписанных правок и открытого жеста — конфликт; чистая модель её принимает', () => {
    const { w, state } = make()
    expect(w.holdExternalChange(FILE, dump('a'))).toBe(true)
    expect(w.fileConflict.value?.path).toBe(FILE)
    w.startOver(false)
    expect(w.fileConflict.value).toBeNull()
    state.value.isDirty = false
    expect(w.holdExternalChange(FILE, dump('b'))).toBe(false)
    state.value.inTransaction = true
    expect(w.holdExternalChange(FILE, dump('c'))).toBe(true)
  })

  test('«перечитать» отдаёт удержанное в перестройку и один раз пропускает сторожей; «оставить моё» заводит запись', () => {
    const { w, rebuilt, timers } = make()
    const held = dump('внешнее')
    w.holdExternalChange(FILE, held)
    w.resolveFileConflict('reload')
    expect(rebuilt).toEqual([held])
    expect(w.holdExternalChange(FILE, held)).toBe(false) // владелец уже решил
    w.startOver(true)
    expect(w.holdExternalChange(FILE, held)).toBe(true) // решение — на одну перестройку
    expect(timers.size).toBe(0)
    w.resolveFileConflict('keepMine')
    expect(timers.size).toBe(1)
    expect(rebuilt).toHaveLength(1)
  })
})

describe('запись', () => {
  test('жест открылся, пока ждали документ, — в файл не уходит ничего', async () => {
    const { w, live } = make()
    fetchDoc = () => { live.dragging = true; return Promise.resolve({ content: DOC, modifiedAtMs: 100 }) }
    expect(await w.saveEdits()).toBe('deferred')
    expect(saved).toEqual([])
    expect(w.saving.value).toBe(false)
  })

  test('файл изменён снаружи между двумя контактами — конфликт, а не перезапись', async () => {
    const { w, live } = make()
    live.dragging = true
    await w.saveEdits() // первый контакт: база — mtime 100
    live.dragging = false
    fetchDoc = () => Promise.resolve({ content: DOC, modifiedAtMs: 101 })
    expect(await w.saveEdits()).toBe('conflict')
    expect(saved).toEqual([])
    expect(w.fileConflict.value).toEqual({ path: FILE, pendingData: null })
  })

  test('«занят» заводит повтор, новая модель серию забывает', async () => {
    const { w, timers } = make()
    saveDoc = () => { fetchDoc = () => Promise.resolve({ content: 'чужое', modifiedAtMs: 100 }); return Promise.reject(new AudioApiError(500, 'EPERM: operation not permitted')) }
    await expect(w.saveEdits()).rejects.toThrow('EPERM')
    expect(timers.size).toBe(1)
    w.startOver(true)
    expect(timers.size).toBe(0)
    expect(w.writeRetryAbandoned.value?.path).toBe(FILE)
  })

  test('остановка слоя с ждущим повтором: таймера нет, серия закрыта как брошенная', async () => {
    const { w, timers, scope } = make()
    saveDoc = () => { fetchDoc = () => Promise.resolve({ content: 'чужое', modifiedAtMs: 100 }); return Promise.reject(new AudioApiError(500, 'EPERM: operation not permitted')) }
    await expect(w.saveEdits()).rejects.toThrow('EPERM')
    scope.stop()
    expect(timers.size).toBe(0)
    expect(w.writeRetryAbandoned.value?.path).toBe(FILE)
  })
})

describe('своя запись с потерянным ответом', () => {
  async function loseAnswer(m: ReturnType<typeof make>): Promise<void> {
    saveDoc = () => { fetchDoc = () => Promise.reject(new Error('диск молчит')); return Promise.reject(new Error('обрыв')) }
    await expect(m.w.saveEdits()).rejects.toThrow('обрыв')
  }

  test('на диске наше — припаркованное перестраивается как перезагрузка СВОЕЙ записи, отметка — на один раз', async () => {
    const m = make()
    expect(m.w.parkReload(FILE, dump('рано'))).toBe(false) // записи не было — парковать нечего
    await loseAnswer(m)
    fetchDoc = () => Promise.resolve({ content: saved[0]!, modifiedAtMs: 200 })
    const mine = dump('моё')
    m.schedule.value = mine
    expect(m.w.parkReload('C:/probe/другой.gnaural', mine)).toBe(false)
    expect(m.w.parkReload(FILE, mine)).toBe(true)
    await Bun.sleep(0)
    expect(m.rebuilt).toEqual([mine])
    expect(m.w.takePostSaveMark()).toMatchObject({ path: FILE, stepId: 's1', cursor: 1, signature: 'sig' })
    expect(m.w.takePostSaveMark()).toBeNull()
  })

  test('на диске чужое — та же перестройка, но без отметки: дальше решают сторожа слоя', async () => {
    const m = make()
    await loseAnswer(m)
    fetchDoc = () => Promise.resolve({ content: 'чужое', modifiedAtMs: 300 })
    const theirs = dump('чужое')
    m.schedule.value = theirs
    expect(m.w.parkReload(FILE, theirs)).toBe(true)
    await Bun.sleep(0)
    expect(m.rebuilt).toEqual([theirs])
    expect(m.w.takePostSaveMark()).toBeNull()
  })
})

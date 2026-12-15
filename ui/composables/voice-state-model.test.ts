import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData } from '../protocol'

import {
  collapseVoiceStatePatches,
  dropForeignVoiceCommands,
  liveVoiceMuteItems,
  mergeVoiceStatePatchesInto,
  mixExcludedAfterLifecycleStep,
  pendingVoiceStateOf,
  seedVoiceStateFromSchedule,
  settleVoiceCommands,
  voiceColorWithPending,
  voiceMutedWithPending,
  voiceStateAfterLifecycleStep,
  type PendingVoiceCommand,
  type VoiceStatePatch,
  type VoiceStateSection,
} from './voice-state-model'
import { muteSnapshot, restoreMutePatches, soloMutePatches } from './lane-solo'
import type { GTrackUndoStep, GTrackVoiceLifecycleDelta } from './gtrack-model'

function schedule(): GnauralScheduleData {
  const voice = (id: number, over: Partial<GnauralScheduleData['voices'][number]> = {}) => ({
    id,
    type: 'tone',
    typeIndex: 0,
    description: `v${id}`,
    hidden: false,
    muted: false,
    mono: false,
    color: '#111111',
    audioFilePath: '',
    totalDurationSec: 10,
    entryCount: 0,
    entries: [],
    ...over,
  })
  return {
    title: 'T',
    author: 'A',
    description: 'D',
    totalTimeSec: 10,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [voice(1), voice(2, { color: '#222222', muted: true })],
  }
}

// VSD2.1 (F-0037, QA-I44): the overlay test that used to open this block is gone with the overlay.
// The rule lives once now, server-side — MindWaveCore/server/project-voice-state.test.ts covers it,
// including that an absent field falls back to the file's value. Keeping a copy of the test here
// would keep a copy of the rule here, which is what VSD-D6 forbids.
describe('voice-state section (project-store PR2.4 / PR-D11)', () => {
  test('seed captures the file values for every voice (one-time migration)', () => {
    const seeded = seedVoiceStateFromSchedule(schedule())
    expect(seeded['1']).toEqual({ color: '#111111', hidden: false, muted: false })
    expect(seeded['2']).toEqual({ color: '#222222', hidden: false, muted: true })
  })

  test('patch merge is immutable, per-field, and stacks over existing entries', () => {
    const base = seedVoiceStateFromSchedule(schedule())
    const next = mergeVoiceStatePatchesInto(base, [
      { voiceId: 1, muted: true },
      { voiceId: 1, color: '#ABCDEF' },
      { voiceId: 3, hidden: true },
    ])
    expect(next['1']).toEqual({ color: '#ABCDEF', hidden: false, muted: true })
    expect(next['3']).toEqual({ hidden: true })
    expect(base['1']).toEqual({ color: '#111111', hidden: false, muted: false })
  })
})

// new-project NP5.5 — ПРАВИЛО ЖИЗНЕННОГО ЦИКЛА СЕКЦИИ.
//
// Что здесь, а что в np55-voice-state-reuse.test.ts. Здесь — САМО правило и его края, включая два,
// которых живая модель произвести уже не может: шаг БЕЗ поля `voiceState` (журнал, записанный до
// NP5.5, — BM-D4 «читаемы всегда») и мусор на месте записи (секция и журнал — пользовательский
// JSON). Связка «жест -> модель -> дельта -> секция проекта» заперта там, на настоящем композабле.
describe('NP5.5: появление голоса решает, что будет в секции voiceState', () => {
  /** Lifecycle-дельта в терминах этого правила. `voice`/`index` оно не читает — их не изобретаем. */
  const delta = (over: Partial<GTrackVoiceLifecycleDelta> & Pick<GTrackVoiceLifecycleDelta, 'voiceId' | 'op'>) =>
    ({ index: 0, lanes: [], voice: { id: over.voiceId, points: [] }, ...over }) as unknown as GTrackVoiceLifecycleDelta
  const step = (...voices: GTrackVoiceLifecycleDelta[]): Pick<GTrackUndoStep, 'voices'> => ({ voices })
  const RED = { color: '#ff0000', hidden: false, muted: true }
  const section = (): VoiceStateSection => ({ '0': { color: '#111111', hidden: false, muted: false }, '1': { ...RED } })

  test('ДОБАВЛЕНИЕ вычищает запись освободившегося id — новый голос не наследует чужое приглушение', () => {
    const next = voiceStateAfterLifecycleStep(section(), step(delta({ voiceId: 1, op: 'add', voiceState: null })), 'redo')
    expect(next).not.toBeNull()
    expect(Object.hasOwn(next!, '1')).toBe(false)
    expect(next!['0']).toEqual({ color: '#111111', hidden: false, muted: false }) // соседа не задело
    expect(section()['1']).toEqual(RED) // вход не мутирован
  })

  test('ОТМЕНА УДАЛЕНИЯ возвращает записанное состояние — даже если запись успели вычистить', () => {
    // Ровно самая опасная последовательность: добавление заняло освободившийся id и стёрло запись,
    // а отмена удаления обязана вернуть цвет И приглушение из дельты, а не из секции.
    const wiped: VoiceStateSection = { '0': { color: '#111111', hidden: false, muted: false } }
    const next = voiceStateAfterLifecycleStep(wiped, step(delta({ voiceId: 1, op: 'remove', voiceState: RED })), 'undo')
    expect(next?.['1']).toEqual(RED)
  })

  test('ИСЧЕЗНОВЕНИЕ секцию не трогает — ни удаление вперёд, ни отмена добавления', () => {
    expect(voiceStateAfterLifecycleStep(section(), step(delta({ voiceId: 1, op: 'remove', voiceState: RED })), 'redo')).toBeNull()
    expect(voiceStateAfterLifecycleStep(section(), step(delta({ voiceId: 1, op: 'add', voiceState: null })), 'undo')).toBeNull()
  })

  test('шаг БЕЗ поля `voiceState` не говорит ничего (BM-D4): секция остаётся как есть', () => {
    // Журнал, записанный до NP5.5. Тогда удаление секцию тоже не трогало — значит запись на месте,
    // и «восстановить» её нечем и незачем. `null` здесь — не деградация, а точное поведение.
    expect(voiceStateAfterLifecycleStep(section(), step(delta({ voiceId: 1, op: 'remove' })), 'undo')).toBeNull()
    expect(voiceStateAfterLifecycleStep(section(), step(delta({ voiceId: 1, op: 'add' })), 'redo')).toBeNull()
  })

  test('писать нечего — ответ `null`: не шаг жизненного цикла, нет шага, запись уже такова', () => {
    expect(voiceStateAfterLifecycleStep(section(), undefined, 'undo')).toBeNull()
    expect(voiceStateAfterLifecycleStep(section(), { voices: [] }, 'redo')).toBeNull()
    // id, записи о котором и так нет: вычищать нечего
    expect(voiceStateAfterLifecycleStep(section(), step(delta({ voiceId: 7, op: 'add', voiceState: null })), 'redo')).toBeNull()
    // отмена удаления, которую ничьё добавление не обогнало: запись уже ровно та
    expect(voiceStateAfterLifecycleStep(section(), step(delta({ voiceId: 1, op: 'remove', voiceState: RED })), 'undo')).toBeNull()
  })

  test('мусор на месте записи читается как «записи нет», а не роняет шаг', () => {
    for (const junk of [42, 'ff0000', [], true] as unknown[]) {
      const next = voiceStateAfterLifecycleStep(
        section(),
        step(delta({ voiceId: 1, op: 'remove', voiceState: junk as never })),
        'undo',
      )
      expect(next).not.toBeNull()
      expect(Object.hasOwn(next!, '1')).toBe(false)
    }
  })

  test('несколько голосов в одном шаге — все, и ни один не затирает предыдущего', () => {
    const next = voiceStateAfterLifecycleStep(
      section(),
      step(delta({ voiceId: 1, op: 'add', voiceState: null }), delta({ voiceId: 5, op: 'add', voiceState: null })),
      'redo',
    )
    // id 5 записи не имел — но id 1 имел, и его вычистка не должна потеряться на втором голосе
    expect(Object.hasOwn(next!, '1')).toBe(false)
    expect(Object.keys(next!)).toEqual(['0'])
  })
})

// new-project NP7.6 (NP-D29, владелец: «возвращать всё») — ДВОЙНИК правила выше для секции
// `mixExcluded`. Здесь — правило и его края (шаг без поля, мусор, пустой шаг); связка «жест -> дельта
// -> множество и секция проекта» заперта на настоящем композабле в np76-mix-exclusion-undo.test.ts.
describe('NP7.6: жизненный цикл голоса решает его членство в mixExcluded', () => {
  const delta = (over: Partial<GTrackVoiceLifecycleDelta> & Pick<GTrackVoiceLifecycleDelta, 'voiceId' | 'op'>) =>
    ({ index: 0, lanes: [], voice: { id: over.voiceId, points: [] }, ...over }) as unknown as GTrackVoiceLifecycleDelta
  const step = (...voices: GTrackVoiceLifecycleDelta[]): Pick<GTrackUndoStep, 'voices'> => ({ voices })
  const sorted = (aSet: ReadonlySet<number> | null): number[] | null => (aSet === null ? null : [...aSet].sort((a, b) => a - b))

  test('ОТМЕНА УДАЛЕНИЯ исключённого голоса возвращает исключение', () => {
    // Удаление к этому моменту id уже вычистило — вернуть его может только дельта.
    expect(sorted(mixExcludedAfterLifecycleStep(new Set([0]), step(delta({ voiceId: 1, op: 'remove', mixExcluded: true })), 'undo')))
      .toEqual([0, 1])
  })

  test('отмена удаления НЕ исключённого голоса исключения не заводит', () => {
    expect(mixExcludedAfterLifecycleStep(new Set([0]), step(delta({ voiceId: 1, op: 'remove', mixExcluded: false })), 'undo')).toBeNull()
  })

  test('ИСЧЕЗНОВЕНИЕ покидает множество — и удаление вперёд, и отмена добавления', () => {
    expect(sorted(mixExcludedAfterLifecycleStep(new Set([0, 1]), step(delta({ voiceId: 1, op: 'remove', mixExcluded: true })), 'redo')))
      .toEqual([0])
    expect(sorted(mixExcludedAfterLifecycleStep(new Set([0, 1]), step(delta({ voiceId: 1, op: 'add', mixExcluded: false })), 'undo')))
      .toEqual([0])
  })

  test('ДОБАВЛЕНИЕ (и его повтор) не наследует исключения по номеру', () => {
    // Номер, оставшийся в множестве мимо журнала (правка файла снаружи), новому голосу не достаётся.
    expect(sorted(mixExcludedAfterLifecycleStep(new Set([0, 1]), step(delta({ voiceId: 1, op: 'add', mixExcluded: false })), 'redo')))
      .toEqual([0])
  })

  test('шаг БЕЗ поля (до NP7.6) не возвращает ничего — но исчезновение по-прежнему чистит', () => {
    const excluded = new Set([0])
    expect(mixExcludedAfterLifecycleStep(excluded, step(delta({ voiceId: 1, op: 'remove' })), 'undo')).toBeNull()
    expect(mixExcludedAfterLifecycleStep(new Set([0, 1]), step(delta({ voiceId: 1, op: 'add' })), 'redo')).toBeNull()
    expect(sorted(mixExcludedAfterLifecycleStep(new Set([0, 1]), step(delta({ voiceId: 1, op: 'remove' })), 'redo'))).toEqual([0])
    expect([...excluded]).toEqual([0]) // вход не мутирован
  })

  test('мусор на месте поля читается как «не исключён»', () => {
    for (const junk of [1, 'true', null, {}, []] as unknown[]) {
      expect(sorted(mixExcludedAfterLifecycleStep(new Set([1]), step(delta({ voiceId: 1, op: 'remove', mixExcluded: junk as never })), 'undo')))
        .toEqual([])
    }
  })

  test('писать нечего — `null`: нет шага, не lifecycle, множество уже таково', () => {
    expect(mixExcludedAfterLifecycleStep(new Set([1]), undefined, 'undo')).toBeNull()
    expect(mixExcludedAfterLifecycleStep(new Set([1]), { voices: [] }, 'redo')).toBeNull()
    expect(mixExcludedAfterLifecycleStep(new Set([1]), step(delta({ voiceId: 1, op: 'remove', mixExcluded: true })), 'undo')).toBeNull()
  })
})

// new-project NP2.7 (NP-D24): the client half — the order the running engine gets carries the voice's
// `<id>` BESIDE the dump index. The index is counted in the dump of the FILE and the engine plays the
// composition it LOADED; once a voice is deleted mid-playback the two part company, and only the id
// still names the voice the owner clicked. The redirection itself is the server's
// (MindWaveCore/server/project-voice-state.ts, resolveVoiceMuteTargets) — locked there.
describe('liveVoiceMuteItems (NP2.7 / NP-D24)', () => {
  const voices = [{ id: 10 }, { id: 20 }, { id: 30 }]

  test('every mute order carries BOTH addresses — the id is not a replacement for the index', () => {
    expect(liveVoiceMuteItems(voices, [{ voiceId: 30, muted: true }])).toEqual([
      { voiceIndex: 2, voiceId: 30, muted: true },
    ])
    // The index is still the dump's own count: that is exactly what makes it a fallback and not a
    // second opinion — an older server reads it and behaves as it did before NP2.7.
    expect(liveVoiceMuteItems(voices, [{ voiceId: 10, muted: false }])).toEqual([
      { voiceIndex: 0, voiceId: 10, muted: false },
    ])
  })

  test('only patches that speak about `muted` become orders', () => {
    expect(liveVoiceMuteItems(voices, [
      { voiceId: 10, color: '#ABCDEF' },
      { voiceId: 20, hidden: true },
      { voiceId: 30, muted: true },
    ])).toEqual([{ voiceIndex: 2, voiceId: 30, muted: true }])
  })

  test('a voice the dump does not know is dropped — not sent with index -1', () => {
    // The server refuses the WHOLE batch on `voiceIndex: int >= 0`, so one unknown voice would take
    // its healthy siblings down with it.
    expect(liveVoiceMuteItems(voices, [
      { voiceId: 77, muted: true },
      { voiceId: 20, muted: true },
    ])).toEqual([{ voiceIndex: 1, voiceId: 20, muted: true }])
    expect(liveVoiceMuteItems([], [{ voiceId: 10, muted: true }])).toEqual([])
  })

  test('voice id 0 — a real address, first voice of the corpus', () => {
    expect(liveVoiceMuteItems([{ id: 0 }, { id: 1 }], [{ voiceId: 0, muted: true }])).toEqual([
      { voiceIndex: 0, voiceId: 0, muted: true },
    ])
  })
})

// voice-command-write-wait VCW3.1 (VCW-D5/VCW-D6; F-0143, QA-I117). Владелец 2026-12-15: «Двойной = туда и обратно».
// Переключатель панели считается от «дамп + ждущее»: команда встаёт в очередь страницы в момент щелчка, и второй щелчок
// за время ожидания записи видит её. Ридер ниже — ровно то, что делает TracksPanel.isVoiceMuted; соло — настоящие
// функции lane-solo, которые панель зовёт с этим ридером.
describe('ждущие команды над голосом (VCW-D5/VCW-D6)', () => {
  const FILE = 'C:/projects/a.gnaural'
  const OTHER = 'C:/projects/b.gnaural'
  const dump = new Map<number, boolean>([[1, false], [2, false], [3, true]])
  const dumpMuted = (aVoiceId: number): boolean => dump.get(aVoiceId) ?? false
  const readerOver = (aQueue: readonly PendingVoiceCommand[]) => {
    const pending = pendingVoiceStateOf(aQueue, FILE)
    return (aVoiceId: number): boolean => voiceMutedWithPending(pending, aVoiceId, dumpMuted(aVoiceId))
  }
  const enqueue = (aQueue: readonly PendingVoiceCommand[], aPatches: readonly VoiceStatePatch[], aFile = FILE) =>
    [...aQueue, { filePath: aFile, patches: aPatches }]
  /** Что запишет насос страницы: вся очередь файла одной схлопнутой пачкой. */
  const written = (aQueue: readonly PendingVoiceCommand[]) => collapseVoiceStatePatches(aQueue.flatMap((c) => c.patches))

  test('«Без звука» дважды за время ожидания — туда и обратно: второй щелчок видит первый', () => {
    let queue: PendingVoiceCommand[] = []
    const click = (aVoiceId: number) => { queue = enqueue(queue, [{ voiceId: aVoiceId, muted: !readerOver(queue)(aVoiceId) }]) }
    click(2)
    expect(readerOver(queue)(2)).toBe(true) // иконка переключилась в момент щелчка, а не после записи
    click(2)
    expect(readerOver(queue)(2)).toBe(false)
    expect(queue.map((c) => c.patches[0]!.muted)).toEqual([true, false]) // вторая команда — обратная, не повтор
    expect(written(queue)).toEqual([{ voiceId: 2, muted: false }]) // итог = дамп: ни заглушения, ни провала звука
  })

  test('контроль: от одного дампа второй щелчок повторяет первый — так было до VCW3.1 (пробник S5)', () => {
    let queue: PendingVoiceCommand[] = []
    const clickByDump = (aVoiceId: number) => { queue = enqueue(queue, [{ voiceId: aVoiceId, muted: !dumpMuted(aVoiceId) }]) }
    clickByDump(2)
    clickByDump(2)
    expect(written(queue)).toEqual([{ voiceId: 2, muted: true }])
  })

  test('Shift+S дважды за время ожидания — ни один голос не заглушён сверх дампа', () => {
    const lanes = [{ id: 10, voiceIds: [1] }, { id: 20, voiceIds: [2] }, { id: 30, voiceIds: [3] }]
    let queue: PendingVoiceCommand[] = []
    // Первое нажатие (как toggleFocusedLaneSolo): снимок по экрану, патчи соло дорожки 10.
    const snapshot = muteSnapshot(lanes, readerOver(queue))
    queue = enqueue(queue, soloMutePatches(lanes, 10, readerOver(queue)))
    expect([1, 2, 3].map(readerOver(queue))).toEqual([false, true, true])
    // Второе нажатие на той же дорожке: восстановление снимка — от «дамп + ждущее».
    const restore = restoreMutePatches(snapshot, readerOver(queue))
    expect(restore).toEqual([{ voiceId: 2, muted: false }])
    queue = enqueue(queue, restore)
    expect([1, 2, 3].map(readerOver(queue))).toEqual([false, false, true])
    for (const patch of written(queue)) expect(patch.muted).toBe(dumpMuted(patch.voiceId))
    // Контроль: восстановление от одного дампа не находит, что возвращать, — соло осталось бы в силе.
    expect(restoreMutePatches(snapshot, dumpMuted)).toEqual([])
  })

  test('схлопывание: последнее по голосу и полю, поля одного голоса сливаются, порядок голосов — первого появления', () => {
    expect(collapseVoiceStatePatches([
      { voiceId: 2, muted: true },
      { voiceId: 1, color: '#112233' },
      { voiceId: 2, color: '#abcdef' },
      { voiceId: 2, muted: false },
      { voiceId: 1, hidden: true },
      { voiceId: 1, color: '#445566' },
    ])).toEqual([
      { voiceId: 2, muted: false, color: '#abcdef' },
      { voiceId: 1, color: '#445566', hidden: true },
    ])
    expect(collapseVoiceStatePatches([])).toEqual([])
  })

  test('ждущее — только своего файла; пустая очередь и «файла нет» — null', () => {
    const queue = enqueue(enqueue([], [{ voiceId: 1, muted: true }], OTHER), [{ voiceId: 2, color: '#010203' }])
    const pending = pendingVoiceStateOf(queue, FILE)
    expect(pending?.filePath).toBe(FILE)
    expect(voiceMutedWithPending(pending, 1, false)).toBe(false) // команда чужого файла сюда не просочилась
    expect(voiceColorWithPending(pending, 2, '#ffffff')).toBe('#010203')
    expect(voiceColorWithPending(pending, 1, '#ffffff')).toBe('#ffffff')
    expect(voiceMutedWithPending(pending, 2, true)).toBe(true) // о muted голоса 2 команда молчит — дамп
    expect(pendingVoiceStateOf(queue, null)).toBeNull()
    expect(pendingVoiceStateOf([], FILE)).toBeNull()
    expect(pendingVoiceStateOf(queue, 'C:/projects/c.gnaural')).toBeNull()
  })

  test('снятие при смене файла: команды чужого файла уходят из очереди, ждущее возвращается к дампу', () => {
    const queue = enqueue(enqueue([], [{ voiceId: 2, muted: true }], OTHER), [{ voiceId: 1, muted: true }], OTHER)
    expect(pendingVoiceStateOf(queue, OTHER)).not.toBeNull()
    const { kept, dropped } = dropForeignVoiceCommands(queue, FILE)
    expect(dropped).toBe(2)
    expect(kept).toEqual([])
    expect(pendingVoiceStateOf(kept, OTHER)).toBeNull()
    expect(dropForeignVoiceCommands(queue, OTHER).dropped).toBe(0)
  })

  test('снятие после записи (применённой ИЛИ отказанной) — по личности: вставшие за время записи остаются', () => {
    const first = { filePath: FILE, patches: [{ voiceId: 2, muted: true }] }
    const second = { filePath: FILE, patches: [{ voiceId: 2, muted: true }] } // то же содержимое — другая команда
    const batch = [first]
    const queue = [first, second]
    const left = settleVoiceCommands(queue, batch)
    expect(left).toEqual([second])
    expect(left[0]).toBe(second)
    // Отказ записи снимает пачку так же: ждущее больше не держит иконку «оптимистичной».
    expect(pendingVoiceStateOf(settleVoiceCommands(queue, queue), FILE)).toBeNull()
  })
})

// ЗАМОК NP4.1 (new-project, NP-D10) — РЕЕСТР КОМАНД, ДЕРЕВО МЕНЮ И MRU ПО id КОМАНД.
//
// Компонентных тестов в репозитории нет (@vue/test-utils/jsdom отсутствуют), поэтому правила меню
// обязаны жить в чистых модулях — иначе их не проверяет ничто, а «зелёный typecheck» о годности
// пункта меню не говорит ничего. Здесь заперты ровно те правила, ради которых дерево уехало из
// разметки:
//   1. предикаты enabled() честны БЕЗ выбора (разделы Голос/Точка выключены) и включаются с ним;
//   2. дерево строится из реестра: разделы в порядке NP-D10, пустой раздел не рендерится,
//      disabled узла выводится из enabled() команды, id листа = id команды;
//   3. MRU резолвится по id команд, а устаревший id выпадает молча.
import { describe, expect, test } from 'bun:test'
import {
  EDITOR_COMMAND_GROUPS,
  buildEditorCommands,
  buildMenuModel,
  collectMenuLeaves,
  resolveMruNodes,
  type EditorCommand,
  type EditorCommandDeps,
  type EditorCommandGroupId,
  type EditorMenuGroupSpec,
  type EditorPointRef,
} from './editor-commands'
import type { MenuNode } from '../components/app-menu/menu-node'

/** Журнал вызовов — «команда позвала СВОЙ обработчик» проверяется по нему, а не по side-эффекту. */
interface CallLog {
  readonly calls: string[]
}

interface HarnessState {
  hasSchedule: boolean
  canExport: boolean
  currentVoiceLaneId: number | null
  selectedPoint: EditorPointRef | null
  lockedVoiceIds: readonly number[]
}

const makeDeps = (aState: HarnessState, aLog: CallLog): EditorCommandDeps => ({
  hasSchedule: () => aState.hasSchedule,
  canExport: () => aState.canExport,
  currentVoiceLaneId: () => aState.currentVoiceLaneId,
  selectedPoint: () => aState.selectedPoint,
  isVoiceLocked: (aVoiceId) => aState.lockedVoiceIds.includes(aVoiceId),
  openFile: () => { aLog.calls.push('openFile') },
  openExport: () => { aLog.calls.push('openExport') },
  openScheduleProps: () => { aLog.calls.push('openScheduleProps') },
  openVoiceProps: (aLaneId) => { aLog.calls.push(`openVoiceProps:${aLaneId}`) },
  addLane: () => { aLog.calls.push('addLane') },
  openPointProps: (aPoint) => { aLog.calls.push(`openPointProps:${aPoint.voiceId}:${aPoint.pointIndex}`) },
  removeSelectedPoint: () => { aLog.calls.push('removeSelectedPoint') },
})

/** Пусто: расписание не открыто, голоса нет, точка не выбрана — состояние свежего запуска. */
const emptyState = (): HarnessState => ({
  hasSchedule: false,
  canExport: false,
  currentVoiceLaneId: null,
  selectedPoint: null,
  lockedVoiceIds: [],
})

/** Полно: документ открыт, есть текущий голос в дорожке 2 и выбранная точка. */
const liveState = (): HarnessState => ({
  hasSchedule: true,
  canExport: true,
  currentVoiceLaneId: 2,
  selectedPoint: { laneId: 2, voiceId: 5, pointIndex: 3 },
  lockedVoiceIds: [],
})

const makeHarness = (aState: HarnessState) => {
  const log: CallLog = { calls: [] }
  const commands = buildEditorCommands(makeDeps(aState, log))
  const byId = new Map<string, EditorCommand>(commands.map((aCommand) => [aCommand.id, aCommand]))
  const command = (aId: string): EditorCommand => {
    const found = byId.get(aId)
    if (found === undefined) throw new Error(`в реестре нет команды ${aId}`)
    return found
  }
  return { commands, command, log, state: aState }
}

const GROUP_SPECS: Readonly<Record<EditorCommandGroupId, EditorMenuGroupSpec>> = {
  file: { labelKey: 'audio.menuFile', icon: 'insert_drive_file' },
  project: { labelKey: 'audio.menuProject' },
  voice: { labelKey: 'audio.menuVoice', labelParams: { name: 'бинаурал' } },
  point: { labelKey: 'audio.menuPoint', labelParams: { number: 4 } },
}

const childIds = (aNode: MenuNode | undefined): string[] => (aNode?.children ?? []).map((aChild) => aChild.id)

describe('buildEditorCommands — предикаты enabled() (NP-D10/NP-D12)', () => {
  test('без выбора: разделы Голос и Точка выключены целиком', () => {
    const h = makeHarness(emptyState())
    expect(h.command('voice.props').enabled()).toBe(false)
    expect(h.command('voice.addLane').enabled()).toBe(false)
    expect(h.command('point.props').enabled()).toBe(false)
    expect(h.command('point.remove').enabled()).toBe(false)
  })

  test('без файла: экспорт и свойства расписания выключены, «Открыть…» — нет', () => {
    const h = makeHarness(emptyState())
    expect(h.command('file.export').enabled()).toBe(false)
    expect(h.command('file.props').enabled()).toBe(false)
    // Обозреватель файлов и есть способ получить документ — гасить его нечем.
    expect(h.command('file.open').enabled()).toBe(true)
  })

  test('с документом, голосом и точкой — включены все', () => {
    const h = makeHarness(liveState())
    for (const command of h.commands) expect([command.id, command.enabled()]).toEqual([command.id, true])
  })

  test('экспорт выключается сам по себе, не таща за собой остальной раздел', () => {
    const state = liveState()
    state.canExport = false
    const h = makeHarness(state)
    expect(h.command('file.export').enabled()).toBe(false)
    expect(h.command('file.props').enabled()).toBe(true)
  })

  test('GT3.7: у сгенерированного (preparse) голоса обе команды точки выключены', () => {
    const state = liveState()
    state.lockedVoiceIds = [5]
    const h = makeHarness(state)
    expect(h.command('point.props').enabled()).toBe(false)
    expect(h.command('point.remove').enabled()).toBe(false)
    // …а голосовые команды к личности точки отношения не имеют и остаются живыми.
    expect(h.command('voice.props').enabled()).toBe(true)
  })
})

describe('buildEditorCommands — run() адресует то же, что и предикат', () => {
  test('«Свойства голоса» зовут обработчик с дорожкой текущего голоса', () => {
    const h = makeHarness(liveState())
    h.command('voice.props').run()
    expect(h.log.calls).toEqual(['openVoiceProps:2'])
  })

  test('«Свойства точки» несут адрес выбранной точки', () => {
    const h = makeHarness(liveState())
    h.command('point.props').run()
    expect(h.log.calls).toEqual(['openPointProps:5:3'])
  })

  // Запуск выключенной команды всё равно невозможен через меню (invokeMenuCommand проверяет
  // disabled), но команда не имеет права полагаться на чужую проверку: без цели она ничего не делает.
  test('без цели run() — тишина, а не обработчик с выдуманным адресатом', () => {
    const h = makeHarness(emptyState())
    h.command('voice.props').run()
    h.command('point.props').run()
    expect(h.log.calls).toEqual([])
  })
})

describe('buildMenuModel — дерево из реестра (NP-D10)', () => {
  test('разделы идут в порядке решения, хвост — последним', () => {
    const h = makeHarness(liveState())
    const trailing: MenuNode[] = [
      { id: 'settings', labelKey: 'audio.openSettings', run: () => undefined },
      { id: 'exit', labelKey: 'audio.menuExit', run: () => undefined, noMru: true },
    ]
    const model = buildMenuModel(h.commands, GROUP_SPECS, trailing)
    expect(model.map((aNode) => aNode.id)).toEqual(['file', 'voice', 'point', 'settings', 'exit'])
    // Порядок разделов принадлежит модулю, а не вызывающему.
    expect(EDITOR_COMMAND_GROUPS).toEqual(['file', 'project', 'voice', 'point'])
  })

  test('пустой раздел («Проект» до NP3.3/NP3.5) не рендерится вовсе', () => {
    const h = makeHarness(liveState())
    const model = buildMenuModel(h.commands, GROUP_SPECS)
    expect(model.some((aNode) => aNode.id === 'project')).toBe(false)
    // …и появляется, как только в реестре есть хоть одна его команда — будущим шагам достаточно
    // добавить команду, дерево трогать не нужно.
    const withProject: EditorCommand[] = [
      ...h.commands,
      { id: 'project.new', labelKey: 'x', group: 'project', enabled: () => true, run: () => undefined },
    ]
    const grown = buildMenuModel(withProject, GROUP_SPECS)
    expect(grown.map((aNode) => aNode.id)).toEqual(['file', 'project', 'voice', 'point'])
    expect(childIds(grown.find((aNode) => aNode.id === 'project'))).toEqual(['project.new'])
  })

  test('id листьев совпадают с id команд — иначе MRU не сойдётся', () => {
    const h = makeHarness(liveState())
    const model = buildMenuModel(h.commands, GROUP_SPECS)
    expect(childIds(model.find((aNode) => aNode.id === 'file'))).toEqual(['file.open', 'file.export', 'file.props'])
    expect(childIds(model.find((aNode) => aNode.id === 'voice'))).toEqual(['voice.props', 'voice.addLane'])
    expect(childIds(model.find((aNode) => aNode.id === 'point'))).toEqual(['point.props', 'point.remove'])
  })

  test('disabled листа — это инверсия enabled() команды, а не отдельное мнение', () => {
    const empty = buildMenuModel(makeHarness(emptyState()).commands, GROUP_SPECS)
    const emptyFile = empty.find((aNode) => aNode.id === 'file')?.children ?? []
    expect(emptyFile.map((aNode) => [aNode.id, aNode.disabled?.()])).toEqual([
      ['file.open', false],
      ['file.export', true],
      ['file.props', true],
    ])
    const live = buildMenuModel(makeHarness(liveState()).commands, GROUP_SPECS)
    const liveFile = live.find((aNode) => aNode.id === 'file')?.children ?? []
    expect(liveFile.map((aNode) => aNode.disabled?.())).toEqual([false, false, false])
  })

  test('NP-D12: раздел серый целиком, когда его enabled() отказывает', () => {
    const h = makeHarness(emptyState())
    const specs: Readonly<Record<EditorCommandGroupId, EditorMenuGroupSpec>> = {
      ...GROUP_SPECS,
      voice: { ...GROUP_SPECS.voice, enabled: () => false },
      point: { ...GROUP_SPECS.point, enabled: () => true },
    }
    const model = buildMenuModel(h.commands, specs)
    expect(model.find((aNode) => aNode.id === 'voice')?.disabled?.()).toBe(true)
    expect(model.find((aNode) => aNode.id === 'point')?.disabled?.()).toBe(false)
    // Раздел без предиката не обязан отвечать вовсе — menuNodeDisabled прочтёт это как «не серый».
    expect(model.find((aNode) => aNode.id === 'file')?.disabled).toBeUndefined()
  })

  test('подстановки заголовка доезжают до узла («Голос: <имя>», «Точка: №N»)', () => {
    const model = buildMenuModel(makeHarness(liveState()).commands, GROUP_SPECS)
    expect(model.find((aNode) => aNode.id === 'voice')?.labelParams).toEqual({ name: 'бинаурал' })
    expect(model.find((aNode) => aNode.id === 'point')?.labelParams).toEqual({ number: 4 })
  })

  test('лист несёт run() команды', () => {
    const h = makeHarness(liveState())
    const model = buildMenuModel(h.commands, GROUP_SPECS)
    const addLane = (model.find((aNode) => aNode.id === 'voice')?.children ?? []).find((aNode) => aNode.id === 'voice.addLane')
    addLane?.run?.()
    expect(h.log.calls).toEqual(['addLane'])
  })
})

describe('MRU по id команд (MR3.1 + NP4.1)', () => {
  const model = (): MenuNode[] => buildMenuModel(makeHarness(liveState()).commands, GROUP_SPECS, [
    { id: 'settings', labelKey: 'audio.openSettings', run: () => undefined },
    { id: 'exit', labelKey: 'audio.menuExit', run: () => undefined, noMru: true },
  ])

  test('указатель собирает ЛИСТЬЯ всех разделов и не берёт сами разделы', () => {
    const byId = collectMenuLeaves(model())
    expect([...byId.keys()].sort()).toEqual([
      'exit', 'file.export', 'file.open', 'file.props',
      'point.props', 'point.remove', 'settings', 'voice.addLane', 'voice.props',
    ])
    expect(byId.has('file')).toBe(false)
    expect(byId.has('voice')).toBe(false)
  })

  test('сохранённые id резолвятся в листья, порядок списка сохраняется', () => {
    const byId = collectMenuLeaves(model())
    expect(resolveMruNodes(['point.remove', 'voice.props'], byId).map((aNode) => aNode.id))
      .toEqual(['point.remove', 'voice.props'])
  })

  test('устаревший id выпадает МОЛЧА, остальные остаются', () => {
    const byId = collectMenuLeaves(model())
    // 'file.props' переименуется в 'project.props' (NP3.5), а 'edit.undo' — имя из прежнего меню:
    // ни то ни другое не должно ни падать, ни занимать строку.
    expect(resolveMruNodes(['project.props', 'file.open', 'edit.undo'], byId).map((aNode) => aNode.id))
      .toEqual(['file.open'])
  })

  test('лист с noMru («Выход») в списке недавних не показывается', () => {
    const byId = collectMenuLeaves(model())
    expect(resolveMruNodes(['exit', 'settings'], byId).map((aNode) => aNode.id)).toEqual(['settings'])
  })
})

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
//
// NP3.5 добавил сюда четвёртое правило: подпись «Свойств проекта» у всех её потребителей — ОДИН
// ключ i18n, живой в обеих локалях (описание замка — у его describe в конце файла).
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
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
  /** NP3.4: у документа есть проект на сервере — без него обе новые команды серые. */
  hasProject: boolean
  canExport: boolean
  currentVoiceLaneId: number | null
  selectedPoint: EditorPointRef | null
  lockedVoiceIds: readonly number[]
}

const makeDeps = (aState: HarnessState, aLog: CallLog): EditorCommandDeps => ({
  hasSchedule: () => aState.hasSchedule,
  hasProject: () => aState.hasProject,
  canExport: () => aState.canExport,
  currentVoiceLaneId: () => aState.currentVoiceLaneId,
  selectedPoint: () => aState.selectedPoint,
  isVoiceLocked: (aVoiceId) => aState.lockedVoiceIds.includes(aVoiceId),
  openFile: () => { aLog.calls.push('openFile') },
  openExport: () => { aLog.calls.push('openExport') },
  openScheduleProps: () => { aLog.calls.push('openScheduleProps') },
  newProject: () => { aLog.calls.push('newProject') },
  saveProjectAs: () => { aLog.calls.push('saveProjectAs') },
  renameProject: () => { aLog.calls.push('renameProject') },
  openVoiceProps: (aLaneId) => { aLog.calls.push(`openVoiceProps:${aLaneId}`) },
  addLane: () => { aLog.calls.push('addLane') },
  openPointProps: (aPoint) => { aLog.calls.push(`openPointProps:${aPoint.voiceId}:${aPoint.pointIndex}`) },
  removeSelectedPoint: () => { aLog.calls.push('removeSelectedPoint') },
})

/** Пусто: расписание не открыто, голоса нет, точка не выбрана — состояние свежего запуска. */
const emptyState = (): HarnessState => ({
  hasSchedule: false,
  hasProject: false,
  canExport: false,
  currentVoiceLaneId: null,
  selectedPoint: null,
  lockedVoiceIds: [],
})

/** Полно: документ открыт, есть текущий голос в дорожке 2 и выбранная точка. */
const liveState = (): HarnessState => ({
  hasSchedule: true,
  hasProject: true,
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

  test('без файла: экспорт и свойства проекта выключены, «Открыть…» — нет', () => {
    const h = makeHarness(emptyState())
    expect(h.command('file.export').enabled()).toBe(false)
    expect(h.command('project.props').enabled()).toBe(false)
    // Обозреватель файлов и есть способ получить документ — гасить его нечем.
    expect(h.command('file.open').enabled()).toBe(true)
  })

  test('с документом, голосом и точкой — включены все', () => {
    const h = makeHarness(liveState())
    for (const command of h.commands) expect([command.id, command.enabled()]).toEqual([command.id, true])
  })

  test('экспорт выключается сам по себе, не таща за собой соседей', () => {
    const state = liveState()
    state.canExport = false
    const h = makeHarness(state)
    expect(h.command('file.export').enabled()).toBe(false)
    // Сосед по разделу «Файл» и уехавшие в «Проект» свойства (NP3.5) держатся каждый на СВОЁМ
    // предикате: у «Свойств проекта» это hasSchedule, а не canExport.
    expect(h.command('file.open').enabled()).toBe(true)
    expect(h.command('project.props').enabled()).toBe(true)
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
    // NP3.5: «Проект» перестал быть пустым (в нём поселились «Свойства проекта»), и потому он
    // теперь ВИДЕН — на своём месте между «Файлом» и «Голосом».
    expect(model.map((aNode) => aNode.id)).toEqual(['file', 'project', 'voice', 'point', 'settings', 'exit'])
    // Порядок разделов принадлежит модулю, а не вызывающему.
    expect(EDITOR_COMMAND_GROUPS).toEqual(['file', 'project', 'voice', 'point'])
  })

  test('пустой раздел не рендерится вовсе — и появляется с первой же своей командой', () => {
    const h = makeHarness(liveState())
    // Живой реестр сегодня наполняет ВСЕ четыре раздела, поэтому пустоту приходится изобразить:
    // правило принадлежит buildMenuModel, а не сегодняшнему составу команд.
    const withoutProject = h.commands.filter((aCommand) => aCommand.group !== 'project')
    const bare = buildMenuModel(withoutProject, GROUP_SPECS)
    expect(bare.some((aNode) => aNode.id === 'project')).toBe(false)
    expect(bare.map((aNode) => aNode.id)).toEqual(['file', 'voice', 'point'])
    // …и появляется, как только в реестре есть хоть одна его команда — будущим шагам (NP5.2)
    // достаточно добавить команду, дерево трогать не нужно.
    const grown = buildMenuModel(h.commands, GROUP_SPECS)
    expect(grown.map((aNode) => aNode.id)).toEqual(['file', 'project', 'voice', 'point'])
    expect(childIds(grown.find((aNode) => aNode.id === 'project')))
      .toEqual(['project.new', 'project.saveAs', 'project.rename', 'project.props'])
    // NP3.3 привёл «Новый» по-настоящему, поэтому изобразить «ещё не приехавшую команду» берём
    // следующую по решению — «Добавить голос…» (NP5.2), последнюю в разделе по NP-D10.
    const withMore: EditorCommand[] = [
      ...h.commands,
      { id: 'project.addVoice', labelKey: 'x', group: 'project', enabled: () => true, run: () => undefined },
    ]
    expect(childIds(buildMenuModel(withMore, GROUP_SPECS).find((aNode) => aNode.id === 'project')))
      .toEqual(['project.new', 'project.saveAs', 'project.rename', 'project.props', 'project.addVoice'])
  })

  test('id листьев совпадают с id команд — иначе MRU не сойдётся', () => {
    const h = makeHarness(liveState())
    const model = buildMenuModel(h.commands, GROUP_SPECS)
    expect(childIds(model.find((aNode) => aNode.id === 'file'))).toEqual(['file.open', 'file.export'])
    expect(childIds(model.find((aNode) => aNode.id === 'project')))
      .toEqual(['project.new', 'project.saveAs', 'project.rename', 'project.props'])
    expect(childIds(model.find((aNode) => aNode.id === 'voice'))).toEqual(['voice.props', 'voice.addLane'])
    expect(childIds(model.find((aNode) => aNode.id === 'point'))).toEqual(['point.props', 'point.remove'])
  })

  test('disabled листа — это инверсия enabled() команды, а не отдельное мнение', () => {
    const empty = buildMenuModel(makeHarness(emptyState()).commands, GROUP_SPECS)
    const emptyFile = empty.find((aNode) => aNode.id === 'file')?.children ?? []
    expect(emptyFile.map((aNode) => [aNode.id, aNode.disabled?.()])).toEqual([
      ['file.open', false],
      ['file.export', true],
    ])
    // NP3.5: переезд в «Проект» не отменил предиката — без документа свойства по-прежнему серые.
    // NP3.4: обе новые команды серы там же и по той же причине.
    // NP3.3: «Новый» — единственный живой пункт раздела на пустом месте, и это его смысл: он и
    // есть способ получить чистый документ (та же причина, что у «Открыть…»).
    const emptyProject = empty.find((aNode) => aNode.id === 'project')?.children ?? []
    expect(emptyProject.map((aNode) => [aNode.id, aNode.disabled?.()])).toEqual([
      ['project.new', false],
      ['project.saveAs', true],
      ['project.rename', true],
      ['project.props', true],
    ])
    const live = buildMenuModel(makeHarness(liveState()).commands, GROUP_SPECS)
    const liveFile = live.find((aNode) => aNode.id === 'file')?.children ?? []
    expect(liveFile.map((aNode) => aNode.disabled?.())).toEqual([false, false])
    const liveProject = live.find((aNode) => aNode.id === 'project')?.children ?? []
    expect(liveProject.map((aNode) => aNode.disabled?.())).toEqual([false, false, false, false])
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
      'exit', 'file.export', 'file.open',
      'point.props', 'point.remove', 'project.new', 'project.props', 'project.rename', 'project.saveAs',
      'settings', 'voice.addLane', 'voice.props',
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
    // NP3.5 СОСТОЯЛСЯ: 'file.props' — имя, снятое с производства (команда уехала в «Проект» под
    // именем 'project.props'), 'edit.undo' — имя из прежнего меню. В localStorage владельца лежит
    // ровно такой список, и он не должен ни падать, ни занимать строку выдуманным пунктом: новое
    // имя резолвится, старые молча выпадают, порядок уцелевших сохраняется.
    expect(resolveMruNodes(['file.props', 'project.props', 'file.open', 'edit.undo'], byId).map((aNode) => aNode.id))
      .toEqual(['project.props', 'file.open'])
    // Ни одного undefined в выдаче — именно на этом держится «молча»: AudioPage отдаёт mruNodes
    // прямо в AppMenuList, а тот зовёт t(node.labelKey); дырка в списке была бы промахом i18n.
    expect(resolveMruNodes(['file.props'], byId)).toEqual([])
  })

  test('лист с noMru («Выход») в списке недавних не показывается', () => {
    const byId = collectMenuLeaves(model())
    expect(resolveMruNodes(['exit', 'settings'], byId).map((aNode) => aNode.id)).toEqual(['settings'])
  })
})

// ЗАМОК NP3.5 (NP-D10 «Свойства расписания → Свойства проекта… та же панель ScheduleSettingsDialog,
// i18n»; NP-D11 — словарь). У подписи ЧЕТЫРЕ потребителя: пункт меню (реестр), заголовок панели и
// две надписи кнопки тулбара (aria-label + подсказка). Компонентных тестов здесь нет, поэтому
// «говорят одно и то же» проверяется по исходникам — тем же способом, каким gtrack-xml.test.ts
// сверяет VOICE_TYPES с паскалевским движком: копия факта обязана краснеть, а не расходиться молча.
describe('подпись «Свойства проекта» — один ключ на всех потребителей (NP3.5)', () => {
  const UI_DIR = resolve(import.meta.dir, '..')
  const readUi = (...aParts: string[]): string => readFileSync(resolve(UI_DIR, ...aParts), 'utf8')
  const OLD_KEY = 'audio.schedulePropsTitle'
  const NEW_KEY = 'audio.projectPropsTitle'

  /**
   * Продакшен-исходники модуля: все .ts/.vue, кроме node_modules и самих тестов — чтобы «сирота»
   * проверялась по ФАКТУ, а не по памяти. Тесты исключены не для удобства: сюда попал бы этот же
   * файл со своей константой OLD_KEY, и замок обвинял бы сам себя.
   */
  function uiSources(aDir: string = UI_DIR, aAcc: string[] = []): string[] {
    for (const entry of readdirSync(aDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(aDir, entry.name)
      if (entry.isDirectory()) uiSources(full, aAcc)
      else if (entry.name.endsWith('.test.ts')) continue
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.vue')) aAcc.push(full)
    }
    return aAcc
  }

  const propsCommand = (): EditorCommand => makeHarness(liveState()).command('project.props')

  test('команда меню берёт подпись из нового ключа', () => {
    expect(propsCommand().labelKey).toBe(NEW_KEY)
  })

  test('панель и кнопка тулбара берут ТОТ ЖЕ ключ', () => {
    // Ключ берётся У КОМАНДЫ, а не повторяется здесь литералом: замок обязан говорить «все четверо
    // произносят одно и то же», а не «все четверо произносят строку, записанную в тесте».
    const uses = new RegExp(`t\\('${propsCommand().labelKey.replaceAll('.', '\\.')}'\\)`, 'g')
    // Заголовок панели — один; у кнопки надписи две (aria-label и подсказка), и обе обязаны быть ею.
    expect(readUi('components', 'ScheduleSettingsDialog.vue').match(uses)).toHaveLength(1)
    expect(readUi('components', 'TracksPanel.vue').match(uses)).toHaveLength(2)
  })

  test('обе локали знают ключ, и слово «расписание» в подписи больше не звучит', () => {
    expect(ru.audio.projectPropsTitle).toBe('Свойства проекта')
    expect(en.audio.projectPropsTitle).toBe('Project properties')
    expect(ru.audio.projectPropsTitle.toLowerCase()).not.toContain('расписан')
    expect(en.audio.projectPropsTitle.toLowerCase()).not.toContain('schedule')
  })

  test('старый ключ снят с производства и не остался сиротой', () => {
    const locales: Record<string, unknown> = { ...ru.audio, ...en.audio }
    expect('schedulePropsTitle' in locales).toBe(false)
    const leftovers = uiSources().filter((aPath) => readFileSync(aPath, 'utf8').includes(OLD_KEY))
    expect(leftovers).toEqual([])
  })
})

// ЗАМОК NP3.4 (NP-D4/NP-D5 + NP-D10 «Проект {Новый, Сохранить как…, Переименовать…, Свойства
// проекта, Добавить голос…}»). Что здесь стережётся и почему именно здесь:
//
//   * ПОРЯДОК РАЗДЕЛА. Он задан решением дословно, а выражен ПОРЯДКОМ МАССИВА в реестре — то есть
//     ничем, что compiler мог бы проверить. Соседний тест выше уже ловит состав раздела; здесь
//     порядок проверяется ОТНОСИТЕЛЬНО «Свойств проекта» и относительно места, оставленного
//     «Новому»: NP3.3 вставит его первым, и переставлять ради этого ничего не придётся.
//   * ГОДНОСТЬ. Обе команды упираются в ДВА условия, а не в одно: документ расписания открыт И у
//     него есть проект на сервере. Второе легко потерять — оно про ответ сервера, а не про экран.
//   * ГРАНИЦА ШАГА. Команды без обработчика в реестр не заводятся (шапка editor-commands.ts);
//     «Проект→Новый» приехал на NP3.3 — его собственный замок ниже.
describe('раздел «Проект»: «Сохранить как…» и «Переименовать…» (NP3.4)', () => {
  test('порядок NP-D10: обе команды стоят ПЕРЕД «Свойствами проекта»', () => {
    const ids = makeHarness(liveState()).commands
      .filter((aCommand) => aCommand.group === 'project')
      .map((aCommand) => aCommand.id)

    // NP3.3 врезал «Новый» первым — отношения ниже это пережили без правки, как и было задумано.
    expect(ids).toEqual(['project.new', 'project.saveAs', 'project.rename', 'project.props'])
    expect(ids.indexOf('project.saveAs')).toBeLessThan(ids.indexOf('project.props'))
    expect(ids.indexOf('project.rename')).toBeLessThan(ids.indexOf('project.props'))
    expect(ids.indexOf('project.saveAs')).toBeLessThan(ids.indexOf('project.rename'))
  })

  test('годность двойная: и расписание, и проект — по отдельности не хватает ни того, ни другого', () => {
    const noProject = makeHarness({ ...liveState(), hasProject: false })
    expect(noProject.command('project.saveAs').enabled()).toBe(false)
    expect(noProject.command('project.rename').enabled()).toBe(false)
    // …а «Свойства проекта» проектом не интересуются: панель правит расписание в клиенте.
    expect(noProject.command('project.props').enabled()).toBe(true)

    const noSchedule = makeHarness({ ...emptyState(), hasProject: true })
    expect(noSchedule.command('project.saveAs').enabled()).toBe(false)
    expect(noSchedule.command('project.rename').enabled()).toBe(false)

    const live = makeHarness(liveState())
    expect(live.command('project.saveAs').enabled()).toBe(true)
    expect(live.command('project.rename').enabled()).toBe(true)
  })

  test('каждая команда зовёт СВОЙ обработчик', () => {
    const h = makeHarness(liveState())
    h.command('project.saveAs').run()
    h.command('project.rename').run()
    expect(h.log.calls).toEqual(['saveProjectAs', 'renameProject'])
  })

  test('подписи пунктов живут в обеих локалях и не спорят со словарём NP-D11', () => {
    const h = makeHarness(liveState())
    const saveAsKey = h.command('project.saveAs').labelKey
    const renameKey = h.command('project.rename').labelKey
    // Ключи берутся У КОМАНДЫ, а не повторяются здесь литералом.
    expect([saveAsKey, renameKey]).toEqual(['audio.menuProjectSaveAs', 'audio.menuProjectRename'])
    expect(ru.audio.menuProjectSaveAs).toBe('Сохранить как…')
    expect(en.audio.menuProjectSaveAs).toBe('Save as…')
    expect(ru.audio.menuProjectRename).toBe('Переименовать…')
    expect(en.audio.menuProjectRename).toBe('Rename…')
    // NP-D11: у владельца проект, голос, дорожка и точка — слова «трек» в новых подписях нет.
    for (const value of [ru.audio.menuProjectSaveAs, ru.audio.menuProjectRename]) {
      expect(value.toLowerCase()).not.toContain('трек')
    }
  })
})

// ЗАМОК NP3.3 (NP-D3 «Проект→Новый» + NP-D10 «Проект {Новый, Сохранить как…, Переименовать…,
// Свойства проекта, Добавить голос…}»). Что здесь стережётся и почему именно здесь:
//
//   * МЕСТО В РАЗДЕЛЕ. NP-D10 ставит «Новый» ПЕРВЫМ, а выражен порядок ПОРЯДКОМ МАССИВА в реестре —
//     то есть ничем, что compiler мог бы проверить. Проверяется ОТНОШЕНИЕМ ко всем трём соседям:
//     оно переживёт приезд «Добавить голос…» (NP5.2) без правки этих строк.
//   * ГОДНОСТЬ. «Новый» — единственная команда раздела БЕЗ предиката, и это решение, а не
//     недосмотр: он и есть способ получить чистый документ (та же причина, по которой всегда жив
//     «Открыть…»). Единственное, чего ему может не хватать, — путь noname, но серый пункт молчал бы
//     о причине, а команда о ней говорит (ветка `unknown-noname` в stores/project-new).
//   * ОДИН ОБРАБОТЧИК НА ОДНУ КОМАНДУ: «Новый» не имеет права оказаться вторым входом в «Сохранить
//     как» — именно эту кнопку предлагает его диалог, и перепутать их легко.
describe('раздел «Проект»: «Новый» (NP3.3)', () => {
  const projectIds = (): string[] => makeHarness(liveState()).commands
    .filter((aCommand) => aCommand.group === 'project')
    .map((aCommand) => aCommand.id)

  test('порядок NP-D10: «Новый» стоит ПЕРЕД всеми соседями раздела', () => {
    const ids = projectIds()

    expect(ids[0]).toBe('project.new')
    for (const neighbour of ['project.saveAs', 'project.rename', 'project.props']) {
      expect(`${neighbour}: ${ids.indexOf('project.new') < ids.indexOf(neighbour)}`).toBe(`${neighbour}: true`)
    }
  })

  test('жив ВСЕГДА — и на пустом месте, и с документом', () => {
    expect(makeHarness(emptyState()).command('project.new').enabled()).toBe(true)
    expect(makeHarness(liveState()).command('project.new').enabled()).toBe(true)
    // …и не тянет за собой соседей: у них годность своя и на пустом месте отрицательная.
    const empty = makeHarness(emptyState())
    expect(empty.command('project.saveAs').enabled()).toBe(false)
    expect(empty.command('project.props').enabled()).toBe(false)
  })

  test('зовёт СВОЙ обработчик, а не «Сохранить как»', () => {
    const h = makeHarness(liveState())
    h.command('project.new').run()

    expect(h.log.calls).toEqual(['newProject'])
  })

  test('подпись живёт в обеих локалях и не спорит со словарём NP-D11', () => {
    // Ключ берётся У КОМАНДЫ, а не повторяется здесь литералом.
    const key = makeHarness(liveState()).command('project.new').labelKey
    expect(key).toBe('audio.menuProjectNew')
    expect(ru.audio.menuProjectNew).toBe('Новый')
    expect(en.audio.menuProjectNew).toBe('New')
    // NP-D11 + слово владельца 2026-09-17: словарь шага — проект, голос, дорожка, точка.
    expect(ru.audio.menuProjectNew.toLowerCase()).not.toContain('трек')
  })

  // Пункты меню сценарий uitest адресует ИКОНКАМИ (подписи зависят от языка), поэтому иконка внутри
  // раздела обязана быть уникальной — иначе селектор `i:text-is(…)` возьмёт не тот пункт.
  test('иконка «Нового» не совпадает ни с одной иконкой соседей по разделу', () => {
    const commands = makeHarness(liveState()).commands.filter((aCommand) => aCommand.group === 'project')
    const icons = commands.map((aCommand) => aCommand.icon)

    expect(icons).toEqual(['note_add', 'save_as', 'drive_file_rename_outline', 'tune'])
    expect(new Set(icons).size).toBe(icons.length)
  })
})

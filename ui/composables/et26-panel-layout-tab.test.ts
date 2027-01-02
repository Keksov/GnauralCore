// ЗАМОК ET2.6 (план editor-tabs, ET-D5): РАСКЛАДКА ДОКА — СВОЙСТВО ФАЙЛА АКТИВНОЙ ВКЛАДКИ.
//
// Переключение вкладки применяет раскладку нового файла; файл без своей раскладки показывает общую (UIP-D13 плана
// ui-profiles; до него оставлял ту, что на экране); показ раскладку никому не записывает; одинаковое дерево НЕ
// присваивается (присваивание перестраивает док — у файлов с одинаковой раскладкой ничего не должно двигаться); то же написание другого регистра/слэшей — та же вкладка, раскладка
// не перечитывается.
//
// Запирается правило привязки (`bindPanelLayoutToTab`) на её настоящих наблюдателях, с подставными
// чтением/записью/разбором: настоящая `bindProjectPanelLayout` тянет `@panel/…`, а дерево GnauralCore в
// `bun test` этого псевдонима не знает (он у хоста). Что настоящая привязка строится ИМЕННО через это правило
// и берёт путь активной вкладки, держит проверка исходника в конце файла. Сети и общих синглтонов нет.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { effectScope, nextTick, shallowRef, type EffectScope } from 'vue'

import { bindPanelLayoutToTab, isSameLayoutTree } from './panel-layout-tab-binding'

interface Node {
  kind: 'cell' | 'split'
  panelId?: string
  axis?: 'row' | 'column'
  sizePx: number | null
  children?: Node[]
}

const cell = (panelId: string, sizePx: number | null = null): Node => ({ kind: 'cell', panelId, sizePx })
const split = (...children: Node[]): Node => ({ kind: 'split', axis: 'row', sizePx: null, children })

const GLOBAL = cell('tracks')
const WITH_PANEL = split(cell('tracks'), cell('files', 300))

const A = 'C:/et26/a.gnaural'
const B = 'C:/et26/b.gnaural'

interface Rig {
  /** Дерево на экране. */
  readonly tree: ReturnType<typeof shallowRef<Node>>
  /** Общая раскладка: её меняет правка — и переключение на вид другого файла (UIP-D15). */
  readonly common: ReturnType<typeof shallowRef<Node>>
  /** Правка владельца — как у настоящего дока: и на экран, и в общую. */
  readonly edit: (aTree: Node) => void
  readonly path: ReturnType<typeof shallowRef<string | null>>
  readonly stored: Map<string, unknown>
  readonly reads: string[]
  readonly writes: Array<{ path: string; tree: Node }>
  readonly assigned: Node[]
  readonly scope: EffectScope
}

/** Привязка над подставными хранилищем и деревом; `assigned` — каждый показ дерева привязкой. */
function rig(aInitial: Node, aStored: Record<string, unknown>): Rig {
  const tree = shallowRef<Node>(aInitial)
  const common = shallowRef<Node>(aInitial)
  const editors = new Set<(aTree: Node) => void>()
  const edit = (aTree: Node): void => {
    tree.value = aTree
    common.value = aTree
    for (const listener of editors) listener(aTree)
  }
  const path = shallowRef<string | null>(null)
  const stored = new Map<string, unknown>(Object.entries(aStored))
  const reads: string[] = []
  const writes: Array<{ path: string; tree: Node }> = []
  const assigned: Node[] = []
  const scope = effectScope()
  scope.run(() => {
    bindPanelLayoutToTab<Node>({
      shown: tree,
      common,
      onEdit: (aListener) => {
        editors.add(aListener)
        return () => { editors.delete(aListener) }
      },
      show: (aNext) => {
        assigned.push(aNext)
        tree.value = aNext
      },
      filePath: () => path.value,
      follow: (aPath, aOnRead) => {
        reads.push(aPath)
        let stopped = false
        void Promise.resolve().then(() => {
          if (!stopped) aOnRead(stored.has(aPath) ? { state: 'value', value: stored.get(aPath)! } : { state: 'absent' })
        })
        return { stop: () => { stopped = true } }
      },
      parse: (aStored) => (typeof aStored === 'object' && aStored !== null && 'kind' in aStored ? (aStored as Node) : null),
      write: (aPath, aTree) => {
        writes.push({ path: aPath, tree: aTree })
      },
    })
  })
  return { tree, common, edit, path, stored, reads, writes, assigned, scope }
}

/** Дать отработать наблюдателям и разрешиться чтению. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await nextTick()
    await Promise.resolve()
  }
}

describe('ET2.6: сравнение деревьев', () => {
  test('равны по содержанию независимо от порядка ключей; различие в размере, панели, оси, числе детей — нет', () => {
    expect(isSameLayoutTree(cell('tracks'), { sizePx: null, panelId: 'tracks', kind: 'cell' })).toBe(true)
    expect(isSameLayoutTree(WITH_PANEL, split(cell('tracks'), cell('files', 300)))).toBe(true)
    expect(isSameLayoutTree(cell('tracks'), cell('tracks', 10))).toBe(false)
    expect(isSameLayoutTree(cell('tracks'), cell('files'))).toBe(false)
    expect(isSameLayoutTree(WITH_PANEL, { ...WITH_PANEL, axis: 'column' })).toBe(false)
    expect(isSameLayoutTree(WITH_PANEL, split(cell('tracks')))).toBe(false)
    expect(isSameLayoutTree(split(cell('a'), cell('b')), split(cell('b'), cell('a')))).toBe(false)
  })
})

describe('ET2.6: раскладка следует за активной вкладкой', () => {
  test('(а) прочитанное дерево, равное текущему по содержанию, не присваивается', async () => {
    const r = rig(GLOBAL, { [A]: { sizePx: null, panelId: 'tracks', kind: 'cell' } })
    r.path.value = A
    await settle()
    expect(r.reads).toEqual([A])
    expect(r.assigned).toEqual([])
    expect(r.tree.value).toBe(GLOBAL) // тот же объект: док не перестраивался
    r.scope.stop()
  })

  test('(б) отличающееся дерево присваивается', async () => {
    const r = rig(GLOBAL, { [A]: WITH_PANEL })
    r.path.value = A
    await settle()
    expect(r.assigned).toEqual([WITH_PANEL])
    expect(r.tree.value).toBe(WITH_PANEL)
    r.scope.stop()
  })

  test('(в) файл без своей раскладки и файл с битой секцией показывают общую, а не раскладку соседа', async () => {
    const C = 'C:/et26/c.gnaural'
    const r = rig(GLOBAL, { [A]: WITH_PANEL, [C]: { garbage: true } })
    for (const without of [B, C]) {
      r.path.value = A
      await settle()
      expect(r.tree.value).toBe(WITH_PANEL) // на экране раскладка соседа
      r.path.value = without
      await settle()
      expect(r.tree.value).toBe(GLOBAL)
    }
    // Показ — не правка: общая раскладка та же, ни одному файлу ничего не записано.
    expect(r.common.value).toBe(GLOBAL)
    expect(r.writes).toEqual([])
    r.scope.stop()
  })

  test('правка в файле со своей раскладкой становится общей: её показывает файл без своей', async () => {
    const r = rig(GLOBAL, { [A]: WITH_PANEL })
    r.path.value = A
    await settle()
    const edited = split(cell('tracks'), cell('files', 420))
    r.edit(edited)
    await settle()
    expect(r.writes).toEqual([{ path: A, tree: edited }])
    r.path.value = B
    await settle()
    expect(r.tree.value).toBe(edited)
    expect(r.writes).toHaveLength(1)
    r.scope.stop()
  })

  // UIP-D15 (находка 1 критика): у файла со своим видом общая раскладка другая, и переход на неё — не правка.
  test('общая сменилась вместе с вкладкой: показана раскладка файла, ни в один файл ничего не записано', async () => {
    const r = rig(GLOBAL, { [A]: WITH_PANEL })
    for (const [path, common] of [[A, GLOBAL], [B, cell('spectrum', 200)], [A, GLOBAL]] as const) {
      r.path.value = path
      r.common.value = common
      await settle()
      expect(r.tree.value).toBe(path === A ? WITH_PANEL : common)
      r.common.value = cell('spectrum', 1) // и позже, когда раскладка файла уже прочитана
      await settle()
    }
    expect(r.writes).toEqual([])
    r.scope.stop()
  })

  test('вкладку закрыли: на экране общая — правка без файла не делает общей раскладку закрытого', async () => {
    const r = rig(GLOBAL, { [A]: WITH_PANEL })
    r.path.value = A
    await settle()
    r.path.value = null
    await settle()
    expect(r.tree.value).toBe(GLOBAL)
    r.scope.stop()
  })

  test('(г) смена вкладки читает раскладку нового пути; возврат применяет раскладку первого файла', async () => {
    const r = rig(GLOBAL, { [A]: WITH_PANEL, [B]: cell('spectrum', 200) })
    r.path.value = A
    await settle()
    expect(r.tree.value).toBe(WITH_PANEL)
    r.path.value = B
    await settle()
    expect(r.reads).toEqual([A, B])
    expect(r.tree.value).toEqual(cell('spectrum', 200))
    r.path.value = A
    await settle()
    expect(r.reads).toEqual([A, B, A])
    expect(r.tree.value).toBe(WITH_PANEL)
    r.scope.stop()
  })

  test('(г) то же написание другого регистра и слэшей — та же вкладка: не перечитывается', async () => {
    const r = rig(GLOBAL, { [A]: WITH_PANEL })
    r.path.value = A
    await settle()
    r.path.value = 'c:\\ET26\\A.gnaural'
    await settle()
    r.path.value = 'C:/ET26/a.gnaural'
    await settle()
    expect(r.reads).toEqual([A])
    expect(r.assigned).toEqual([WITH_PANEL])
    r.scope.stop()
  })

  test('опоздавший ответ прежней вкладки не применяется', async () => {
    const r = rig(GLOBAL, { [A]: WITH_PANEL })
    r.path.value = A
    r.path.value = B // вкладка сменилась до того, как A прочиталась
    await settle()
    expect(r.reads).toEqual([B])
    expect(r.assigned).toEqual([])
    expect(r.tree.value).toBe(GLOBAL)
    r.scope.stop()
  })

  test('правка дерева владельцем пишется в файл активной вкладки; без вкладки — никуда', async () => {
    const r = rig(GLOBAL, {})
    r.edit(WITH_PANEL) // вкладки нет
    await settle()
    expect(r.writes).toEqual([])
    r.path.value = A
    await settle()
    const edited = cell('tracks', 123)
    r.edit(edited)
    await settle()
    expect(r.writes).toEqual([{ path: A, tree: edited }])
    r.scope.stop()
  })

  test('правка в одном такте со сменой вкладки, до окончания чтения, не пишется (restorePending)', async () => {
    const r = rig(GLOBAL, { [A]: WITH_PANEL })
    r.path.value = A
    r.edit(cell('tracks', 77))
    await settle()
    expect(r.writes).toEqual([])
    expect(r.tree.value).toBe(WITH_PANEL)
    r.scope.stop()
  })
})

describe('ET2.6: настоящая привязка строится через это правило и берёт путь активной вкладки', () => {
  const source = (aRel: string): string => readFileSync(new URL(aRel, import.meta.url), 'utf8')

  test('use-project-panel-layout.ts — через bindPanelLayoutToTab; AudioPage даёт путь активной вкладки', () => {
    const binding = source('./use-project-panel-layout.ts')
    expect(binding).toContain('bindPanelLayoutToTab({')
    expect(binding).toContain('followProjectSection(path, SECTION_NAME, onRead)')
    expect(binding).toContain('writeProjectSectionFor(path, SECTION_NAME')
    const page = source('../pages/AudioPage.vue')
    expect(page).toContain('bindProjectPanelLayout({ filePath: () => audio.activeTab?.path ?? null })')
  })

  test('осиротевшее удалено: в AudioPage нет spectrogramShared и секции viewAudio', () => {
    const page = source('../pages/AudioPage.vue')
    expect(page).not.toContain('spectrogramShared')
    expect(page).not.toContain('viewAudio')
    expect(page).not.toContain('bindProjectViewState')
  })
})

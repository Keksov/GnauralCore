// gnauralcity GCY4.3 (GCY-D22) — замок ключей вида компонента.
//
// Что запирается и почему это стоит замка. Ключи localStorage компонента — это сохранённый вид
// владельца в WebView2 MindWave (раскладка дорожек, настройки спектра, недавние файлы, вид браузера
// файлов…). Ошибка в имени не даёт ни исключения, ни красного: компонент молча читает пустоту и
// показывает умолчания — вид владельца «сбрасывается», хотя все байты лежат на месте под старым именем.
// Поэтому:
//   1. под префиксом 'mindwave-' ПОЛНЫЙ список ключей компонента побайтно равен списку, снятому с
//      GnauralCore 4bb93a2 (HEAD до GCY4.3), плюс список КЛЮЧЕЙ, ДОБАВЛЕННЫХ ПОСЛЕ (с шагом-автором) —
//      ни один не потерян, не добавлен мимо этого списка, не переименован;
//   2. под префиксом 'gnauralcity-' — те же ключи, отличается только префикс, и ни один не начинается
//      с 'mindwave';
//   3. префикс берётся ТОЛЬКО из функции хоста — умолчания нет;
//   4. мимо view-keys.ts ключ не строится: в коде модуля нет литерала 'mindwave-…', у вызовов
//      localStorage нет литерального ключа, файл, трогающий хранилище, берёт имена из view-keys.ts;
//   5. ни один модуль компонента не спрашивает имя ПРИ ИМПОРТЕ: Quasar вычисляет все boot-файлы с их
//      графами до первой boot-функции, то есть раньше, чем хост назовёт префикс (до GCY4.3 три модуля
//      читали хранилище прямо при импорте — use-follow-viewport, use-undo-journal-settings,
//      use-point-table-prefs).
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { FILE_OPEN_OWN_KEYS } from './panel-ids'
import { OWN_VIEW_NAMES } from './ui-profiles/profile-keys'
import {
  configureViewKeys,
  HOST_INDEPENDENT_VIEW_KEYS,
  MAIN_UNDO_JOURNAL_SOURCE_ID,
  SCHEDULE_VIEW_SETTINGS,
  scheduleViewKey,
  UNDO_JOURNAL_VIEW_SETTINGS,
  undoJournalViewKey,
  VIEW_KEY_NAMES,
  viewKey,
  type HostKeyFunction,
} from './view-keys'

// ---- снимок 4bb93a2 ---------------------------------------------------------------------------------

/**
 * Снято с GnauralCore 4bb93a2 (HEAD до GCY4.3) скриптом по коду `ui/` без тестов (TypeScript-разбор, не
 * греп: комментарии не в счёт): каждый строковый литерал 'mindwave-…', не оканчивающийся на '-' (те —
 * префиксы), плюс шаблоны `${STORAGE_PREFIX}…` (stores/fs-browser.ts) и `${LEGACY_PREFIX}…`
 * (stores/file-open-panel.ts), разрешённые по их префиксу 'mindwave-fs-browser-', плюс единственный
 * ключ без префикса — 'gnaural-track-editor-target'. Снято 46; здесь 44: 'mindwave-gtrack-lane-height'
 * ушёл с ui-profiles UIP1.3 (его читали, но с GAF3.5 никто не писал), а литерал
 * 'mindwave-point-table-clipboard-source' (composables/use-point-table-prefs.ts) был константой за
 * `void`, объявленной в TE3.4 и ни разу не прочитанной и не записанной (буфер точек нарочно не
 * сохраняется), — ключом хранения он не был и ушёл с GCY4.3.
 * Порядок — по алфавиту (сравнение идёт отсортированным списком).
 */
const KEYS_AT_4BB93A2 = [
  'gnaural-track-editor-target',
  'mindwave-audio-recent-files',
  'mindwave-follow-viewport',
  'mindwave-fs-browser-cols',
  'mindwave-fs-browser-dock-size',
  'mindwave-fs-browser-favorites',
  'mindwave-fs-browser-float',
  'mindwave-fs-browser-icon-size',
  'mindwave-fs-browser-last-dir',
  'mindwave-fs-browser-open',
  'mindwave-fs-browser-show-hidden',
  'mindwave-fs-browser-sort-dir',
  'mindwave-fs-browser-sort-key',
  'mindwave-fs-browser-type-filter',
  'mindwave-fs-browser-view',
  'mindwave-fs-browser-win-mode',
  'mindwave-gtrack-base-scale',
  'mindwave-gtrack-lane-spectrum',
  'mindwave-gtrack-lane-spectrum-range',
  'mindwave-gtrack-lane-spectrum-window',
  'mindwave-gtrack-lanes',
  'mindwave-gtrack-mix-excluded',
  'mindwave-gtrack-point-drag-mode',
  'mindwave-menu-mru',
  'mindwave-new-project-defaults',
  'mindwave-overall-spectrum-auto-range',
  'mindwave-panel-spectrum-settings-groups',
  'mindwave-point-table-tail-ask',
  'mindwave-point-table-tail-mode',
  'mindwave-spectrogram-active-preset',
  'mindwave-spectrogram-channel-overrides',
  'mindwave-spectrogram-overrides-link',
  'mindwave-spectrogram-settings',
  'mindwave-spectrogram-user-presets',
  'mindwave-tracks-minimap-hidden',
  'mindwave-tracks-overall-folded',
  'mindwave-tracks-spectrogram-track-heights',
  'mindwave-tracks-timeformat',
  'mindwave-tracks-track-layout',
  'mindwave-tracks-waveform',
  'mindwave-tracks-waveform-track-heights',
  'mindwave-undo-journal-branches-inline',
  'mindwave-undo-journal-settings',
  'mindwave-undo-journal-sort',
]

/**
 * Ключи, которых в 4bb93a2 не было, — добавлены ПОСЛЕ него, каждый с шагом-автором. Замок №1 держит
 * побайтно: список MindWave = 4bb93a2 + этот список, ни больше ни меньше. Новый ключ вписывается СЮДА
 * (с шагом) и в VIEW_KEY_NAMES; лишний или потерянный ключ красит замок. Порядок — по алфавиту.
 *   * editor-tabs ET4.2 (ET-D4, владелец п. 4): режим фоновой вкладки (composables/background-tab-mode.ts).
 *   * editor-tabs ET3.1 (ET-D6, владелец п. 8): открытые вкладки редактора (stores/editor-tabs-restore.ts).
 *   * lane-panel LNP1.1 (LNP-D6, LNP-D7, владелец пп. 5–6): «Внешний вид → Дорожки» — выпадашка скрытых в
 *     тулбаре и клик по имени дорожки (composables/lane-view-settings.ts).
 *   * ui-profiles UIP3.1 (UIP-D10): отметка о профиле вида (ui-profiles/start-ui-profile.ts).
 */
const KEYS_ADDED_AFTER_4BB93A2 = [
  'mindwave-editor-background-mode',
  'mindwave-editor-tabs',
  'mindwave-lane-hidden-toolbar-dropdown',
  'mindwave-lane-name-click-opens-panel',
  'mindwave-ui-profile-mark',
  'mindwave-ui-profile-switch',
]

// Семейства с частью времени исполнения — шаблоны 4bb93a2 ДОСЛОВНО:
//   components/GnauralScheduleView.vue: buildStorageKey → `mindwave-audio-${scope}-${key}`, key — одна из
//     трёх констант STORAGE_SCHEDULE_* того же файла;
//   components/UndoJournalPanel.vue: source.id === 'main' ? 'mindwave-undo-journal-sort'
//     : `mindwave-undo-journal-sort-${source.id}`, и так же '…-branches-inline'.
const SCHEDULE_SETTINGS_AT_4BB93A2 = ['schedule-layout-mode', 'schedule-scale-mode', 'schedule-track-panel-open']
const scheduleKeyAt4bb93a2 = (scope: string, key: string): string => `mindwave-audio-${scope}-${key}`
const undoSortKeyAt4bb93a2 = (id: string): string =>
  id === 'main' ? 'mindwave-undo-journal-sort' : `mindwave-undo-journal-sort-${id}`
const undoInlineKeyAt4bb93a2 = (id: string): string =>
  id === 'main' ? 'mindwave-undo-journal-branches-inline' : `mindwave-undo-journal-branches-inline-${id}`

/** Области вида расписания, которые есть в рабочем пространстве: умолчание компонента, страница
 *  мониторинга BodyMonitorCore, архив сеансов MindWave (`archive-replay-<id сеанса>`). */
const SCHEDULE_SCOPES = ['default', 'monitoring-page', 'archive-replay-20261016-101500']
/** Источники журнала: главный и история трека (`use-track-history-source.ts`). */
const JOURNAL_SOURCES = ['main', 'track-history'] as const

// ---- движение продакшена -----------------------------------------------------------------------------

/** То, что хост отдаёт плагином: `hostKey` оболочки — `${keyPrefix}${rest}` (HostKitCore/ui/app/host-keys.ts). */
const shellHostKey = (aPrefix: string): HostKeyFunction => (aRest) => `${aPrefix}${aRest}`

// bun делит модули между файлами: настройка этого файла возвращается в точности, null включительно.
const previousViewKeys = configureViewKeys(null)
afterAll(() => {
  configureViewKeys(previousViewKeys)
})

interface KeysUnder {
  /** Ключи без части времени исполнения, отсортированные. */
  readonly fixed: string[]
  /** Семейства на образцах областей и источников. */
  readonly families: string[]
}

/** Все ключи компонента под префиксом хоста — через те же функции, которыми их строит продакшен. */
function keysUnder(aPrefix: string): KeysUnder {
  configureViewKeys(shellHostKey(aPrefix))
  try {
    const fixed = [
      ...VIEW_KEY_NAMES.map((aName) => viewKey(aName)),
      ...UNDO_JOURNAL_VIEW_SETTINGS.map((aSetting) => undoJournalViewKey(aSetting, MAIN_UNDO_JOURNAL_SOURCE_ID)),
      ...HOST_INDEPENDENT_VIEW_KEYS,
    ].sort()
    const families = [
      ...SCHEDULE_SCOPES.flatMap((aScope) => SCHEDULE_VIEW_SETTINGS.map((aSetting) => scheduleViewKey(aScope, aSetting))),
      ...JOURNAL_SOURCES.flatMap((aId) => UNDO_JOURNAL_VIEW_SETTINGS.map((aSetting) => undoJournalViewKey(aSetting, aId))),
    ]
    return { fixed, families }
  } finally {
    configureViewKeys(null)
  }
}

describe('ключи вида MindWave побайтно прежние (GCY-D22: «сохранённый вид владельца остаётся на месте»)', () => {
  test('полный список ключей без части времени исполнения — ровно список 4bb93a2 плюс добавленные после него', () => {
    const { fixed } = keysUnder('mindwave-')
    expect(fixed).toEqual([...KEYS_AT_4BB93A2, ...KEYS_ADDED_AFTER_4BB93A2].sort())
    // Дубль имени в реестре сам по себе ключа не теряет, но два владельца одного ключа портят друг другу
    // значение — реестр обязан быть множеством.
    expect(new Set(VIEW_KEY_NAMES).size).toBe(VIEW_KEY_NAMES.length)
  })

  test('семейства: вид расписания по областям и журнал по источникам — шаблоны 4bb93a2', () => {
    expect<string[]>([...SCHEDULE_VIEW_SETTINGS]).toEqual(SCHEDULE_SETTINGS_AT_4BB93A2)
    expect<string[]>([...UNDO_JOURNAL_VIEW_SETTINGS].sort()).toEqual(['undo-journal-branches-inline', 'undo-journal-sort'])
    const { families } = keysUnder('mindwave-')
    expect(families).toEqual([
      ...SCHEDULE_SCOPES.flatMap((aScope) => SCHEDULE_SETTINGS_AT_4BB93A2.map((aKey) => scheduleKeyAt4bb93a2(aScope, aKey))),
      ...JOURNAL_SOURCES.flatMap((aId) => [undoSortKeyAt4bb93a2(aId), undoInlineKeyAt4bb93a2(aId)]),
    ])
  })
})

describe('Gnauralcity пишет под своим префиксом', () => {
  test('те же ключи, отличается только префикс; ни один не начинается с mindwave', () => {
    const mindwave = keysUnder('mindwave-')
    const gnauralcity = keysUnder('gnauralcity-')
    const swap = (aKey: string): string =>
      HOST_INDEPENDENT_VIEW_KEYS.includes(aKey) ? aKey : `gnauralcity-${aKey.slice('mindwave-'.length)}`
    expect(gnauralcity.fixed).toEqual(mindwave.fixed.map(swap).sort())
    expect(gnauralcity.families).toEqual(mindwave.families.map(swap))
    for (const key of [...gnauralcity.fixed, ...gnauralcity.families]) {
      expect(key.toLowerCase().startsWith('mindwave')).toBe(false)
      if (!HOST_INDEPENDENT_VIEW_KEYS.includes(key)) expect(key.startsWith('gnauralcity-')).toBe(true)
    }
  })
})

describe('префикс — только от хоста', () => {
  test('без функции хоста имя не строится вовсе; с ней — строится ею и ничем больше', () => {
    expect(() => viewKey('menu-mru')).toThrow('asked for before createGnauralPlugin({ hostKey }) was installed')
    expect(() => scheduleViewKey('default', 'schedule-scale-mode')).toThrow('before createGnauralPlugin')
    expect(() => undoJournalViewKey('undo-journal-sort', 'main')).toThrow('before createGnauralPlugin')
    configureViewKeys((aRest) => `<${aRest}>`)
    try {
      expect(viewKey('menu-mru')).toBe('<menu-mru>')
      expect(scheduleViewKey('default', 'schedule-scale-mode')).toBe('<audio-default-schedule-scale-mode>')
      expect(undoJournalViewKey('undo-journal-sort', 'track-history')).toBe('<undo-journal-sort-track-history>')
    } finally {
      configureViewKeys(null)
    }
  })
})

// ---- код модуля --------------------------------------------------------------------------------------

const UI_DIR = import.meta.dir

/** Продакшен-код модуля: .ts без тестов и деклараций, .vue; node_modules мимо. */
function productionFiles(): string[] {
  const out: string[] = []
  const walk = (aDir: string): void => {
    for (const entry of readdirSync(aDir)) {
      if (entry === 'node_modules') continue
      const path = join(aDir, entry)
      if (statSync(path).isDirectory()) walk(path)
      else if ((path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.endsWith('.d.ts')) || path.endsWith('.vue')) out.push(path)
    }
  }
  walk(UI_DIR)
  return out.sort()
}

const rel = (aPath: string): string => relative(UI_DIR, aPath).replaceAll('\\', '/')
const transpiler = new Bun.Transpiler({ loader: 'ts' })

/** Код файла без комментариев (транспилятор их снимает); у .vue — каждый блок <script>, с признаком setup. */
function codeBlocks(aPath: string): { readonly code: string, readonly setup: boolean }[] {
  const text = readFileSync(aPath, 'utf8')
  if (!aPath.endsWith('.vue')) return [{ code: transpiler.transformSync(text), setup: false }]
  return [...text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map((m) => ({
    code: transpiler.transformSync(m[2] ?? ''),
    setup: /\bsetup\b/.test(m[1] ?? ''),
  }))
}

/** Единственное место, где спрашивают состояние панели каркаса: там id закрыт списком panel-ids.ts. */
const PANEL_STATE_FILE = 'stores/panel-state.ts'
const IMPORTS_VIEW_KEYS = /\bfrom\s+['"](?:\.\.?\/)+(?:[\w-]+\/)*view-keys['"]/
const LITERAL_MINDWAVE = /["'`]mindwave[-.]/i
const LITERAL_STORAGE_KEY = /(?:localStorage|sessionStorage)\s*\.\s*(?:getItem|setItem|removeItem)\(\s*["'`]/
const TOUCHES_STORAGE = /\b(?:localStorage|sessionStorage)\b/
const NAMES_A_KEY = /\b(?:viewKey|scheduleViewKey|undoJournalViewKey)\(/
/** Транспилятор пишет строки в двойных кавычках. */
const OWN_KEY_BUILT = /\bviewKey\(["']([^"']+)["']\)/g

describe('ключ не строится мимо view-keys.ts', () => {
  test('в коде модуля нет литерала mindwave-…, у вызовов хранилища — литерального ключа; кто трогает хранилище, берёт имена из view-keys.ts', () => {
    const files = productionFiles()
    // Предпосылка: обход видит код модуля (пустой обход прошёл бы сам собой).
    expect(files.length).toBeGreaterThan(100)
    const offenders: string[] = []
    for (const file of files) {
      if (rel(file) === 'view-keys.ts') continue
      const raw = readFileSync(file, 'utf8')
      const blocks = codeBlocks(file)
      const code = blocks.map((b) => b.code).join('\n')
      if (LITERAL_MINDWAVE.test(code)) offenders.push(`${rel(file)}: литерал 'mindwave-…' в коде`)
      if (LITERAL_STORAGE_KEY.test(code)) offenders.push(`${rel(file)}: литеральный ключ у вызова localStorage/sessionStorage`)
      if (TOUCHES_STORAGE.test(code) && !IMPORTS_VIEW_KEYS.test(raw)) offenders.push(`${rel(file)}: трогает хранилище, но имён из view-keys.ts не берёт`)
      if (/\busePanelWindowState\(/.test(code) && rel(file) !== PANEL_STATE_FILE) offenders.push(`${rel(file)}: состояние панели мимо ${PANEL_STATE_FILE}`)
      // UIP-D15: у проекта бывает свой вид, и ключ, построенный в обход file-view.ts, покажет и запишет чужой.
      // Имена панели «Открыть файл» страница отдаёт каркасу панелей: он читает их через panel-storage.ts.
      for (const [, name] of code.matchAll(OWN_KEY_BUILT)) {
        if (OWN_VIEW_NAMES.has(name!) && !Object.values<string>(FILE_OPEN_OWN_KEYS).includes(name!)) offenders.push(`${rel(file)}: '${name}' читается мимо composables/file-view.ts`)
      }
      // Обычный <script> у .vue — уровень модуля, он вычисляется при импорте, до префикса хоста.
      if (blocks.some((b) => !b.setup && file.endsWith('.vue') && NAMES_A_KEY.test(b.code))) {
        offenders.push(`${rel(file)}: имя ключа строится в <script> без setup — при импорте`)
      }
    }
    expect(offenders).toEqual([])
  })
})

describe('ни один модуль не спрашивает имя при импорте', () => {
  test('все .ts модуля грузятся в отдельном процессе, и за весь импорт функция хоста не вызвана ни разу', () => {
    const files = productionFiles().filter((f) => f.endsWith('.ts'))
    const dir = mkdtempSync(join(tmpdir(), 'gnaural-view-keys-'))
    try {
      // Алиасы оболочки — как у фабрики хоста (SHELL_ALIASES в HostKitCore/ui/factory/host-ui.ts): без них
      // панельные сторы модуля в bun не грузятся. HostKitCore лежит рядом в рабочем пространстве.
      const hostKitUi = join(UI_DIR, '..', '..', 'HostKitCore', 'ui').replaceAll('\\', '/')
      const tsconfig = join(dir, 'tsconfig.json')
      writeFileSync(tsconfig, JSON.stringify({
        compilerOptions: { baseUrl: hostKitUi, paths: { '@panel/*': ['panel/*'], '@tooltip/*': ['tooltip/*'], '@hostkit/*': ['*'] } },
      }))
      const script = join(dir, 'import-all.mjs')
      writeFileSync(script, [
        `const files = ${JSON.stringify(files)}`,
        `const asked = []`,
        // Хранилище обязано БЫТЬ: в `localStorage.getItem(KEY())` вызываемое вычисляется раньше
        // аргумента, и без хранилища ReferenceError обрывает обращение до того, как спрошено имя, — замок
        // молчал бы на том самом случае, ради которого написан (проверено подложенным чтением при импорте).
        // Любое обращение к хранилищу при импорте пишется в тот же список.
        `const storage = (kind) => ({ getItem: (k) => { asked.push(kind + '.getItem ' + k); return null }, setItem: (k) => { asked.push(kind + '.setItem ' + k) }, removeItem: (k) => { asked.push(kind + '.removeItem ' + k) } })`,
        `globalThis.localStorage = storage('localStorage')`,
        `globalThis.sessionStorage = storage('sessionStorage')`,
        `if (globalThis.window === undefined) globalThis.window = globalThis`,
        `const keys = await import(${JSON.stringify(join(UI_DIR, 'view-keys.ts'))})`,
        // Записывающая функция ставится ДО импорта всего остального: любой вызов — это имя, спрошенное при импорте.
        `keys.configureViewKeys((r) => { asked.push(r); return 'import-time-' + r })`,
        `const loaded = [], failed = []`,
        `for (const f of files) { try { await import(f); loaded.push(f) } catch (e) { failed.push(f + ': ' + String(e && e.message || e).split('\\n')[0]) } }`,
        `console.log('RESULT ' + JSON.stringify({ loaded, failed, asked }))`,
        `process.exit(0)`,
      ].join('\n'))
      const run = Bun.spawnSync([process.execPath, '--tsconfig-override', tsconfig, script], { cwd: UI_DIR, timeout: 120_000 })
      const line = run.stdout.toString().split('\n').find((l) => l.startsWith('RESULT '))
      if (line === undefined) throw new Error(`no RESULT line; exit ${run.exitCode}; stderr:\n${run.stderr.toString()}`)
      const result = JSON.parse(line.slice('RESULT '.length)) as { loaded: string[], failed: string[], asked: string[] }
      expect(result.failed).toEqual([])
      expect(result.loaded.length).toBe(files.length)
      // Предпосылка: те три модуля, что до GCY4.3 читали хранилище при импорте, действительно загружены.
      for (const name of ['composables/use-follow-viewport.ts', 'composables/use-undo-journal-settings.ts', 'composables/use-point-table-prefs.ts']) {
        expect(result.loaded.map(rel)).toContain(name)
      }
      expect(result.asked).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 150_000)
})

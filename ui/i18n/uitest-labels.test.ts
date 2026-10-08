// Замок NP4.4 — ПОДПИСЬ, КОТОРОЙ uitest АДРЕСУЕТ ЭЛЕМЕНТ, ОБЯЗАНА БЫТЬ ЖИВОЙ ПОДПИСЬЮ ЭЛЕМЕНТА.
//
// ПОЧЕМУ ОН ПОЯВИЛСЯ. NP3.5 переименовал `audio.schedulePropsTitle` («Свойства расписания») в
// `audio.projectPropsTitle` («Свойства проекта»), NP4.2 — `audio.gtrackPointDialog` («Параметры
// точки») в «Свойства точки». Обе правки прошли свой verify и обе были правильны. Но подписи живут
// ЗДЕСЬ, в локалях GnauralCore, а тесты интерфейса — в ЧУЖОМ репозитории, `MindWaveCore/uitest`, и
// сверять их было некому: восемь селекторов `button[aria-label="…"]` два шага подряд искали кнопку
// с именем, которого в приложении больше нет. Playwright на такое не ругается — он ждёт таймаут и
// падает где-то дальше, а пробы, которые не гоняли в эти два шага, не падали вовсе.
//
// ПОЧЕМУ ЗАМОК ЗДЕСЬ, А НЕ В uitest. Ломает эту связь тот, кто правит подпись, — то есть работа
// идёт в GnauralCore, и красным обязан стать ЕГО прогон. `bun test ui server` — команда, которую по
// AGENTS.md набирают руками в verify каждого шага этого модуля, и она подхватит файл автоматически.
// В `MindWaveCore/uitest` замку места нет: по этому каталогу не проходит НИ ОДНА команда verify
// (у MindWaveCore/ui это `bun run typecheck` — продакшен и тесты UI-деревьев, но не uitest, — и
// `bun run build`; у HostKitCore — `bun test` без пути; у server — свой набор),
// и тест, который никто не зовёт, не выполняется вообще — F-0012 ровно об этом.
//
// ПОЧЕМУ НЕ ХВАТАЕТ ПРОВЕРКИ «ТАКОЕ ЗНАЧЕНИЕ В ЛОКАЛЯХ ЕСТЬ». Это и есть ловушка шага, и она
// зафиксирована тестом ниже. «Параметры точки» из локалей исчезли — наивная проверка их бы поймала.
// А «Свойства расписания» НИКУДА НЕ ДЕЛИСЬ: это значение `audio.undoKind_schedule-props`, живой
// ярлык ВИДА ШАГА в панели журнала (переименовывать его владелец не просил, и два места в uitest
// законно ищут по нему строки журнала). То есть значение живо, а КНОПКОЙ с таким именем перестало
// быть. Поэтому сверяется не «значение существует», а РОЛЬ: набор допустимых значений собирается
// только из тех ключей, которые разметка вправду привязывает к `aria-label`.
//
// КАК УСТРОЕН. Тем же способом, что key-references.test.ts (NP3.2) и editor-commands.test.ts
// (NP3.5): исходники читаются ТЕКСТОМ, ключи вынимаются регуляркой из самих вызовов. Никакого
// списка руками — список, который ведут руками, разъезжается.
//   1. из всех `.vue` UI-деревьев (модуль, хост, оболочка HostKitCore) берутся привязки
//      `:aria-label="…"`, из выражения привязки
//      вынимаются статические ключи `t('…')` / `$t('…')` и резолвятся в ru-значения → ДОПУСТИМЫЕ;
//   2. из всех `.ts` в `MindWaveCore/uitest/src` берутся литералы `aria-label="…"` из селекторов;
//   3. каждый литерал обязан быть допустимым.
//
// ГРАНИЦА НАЗВАНА ЯВНО — замок закрывает СЕМЕЙСТВО `aria-label`, и только его:
//   * `has-text("…")` / `getByText` / `text=` в uitest НЕ берутся: там подписи полей и ОБРЫВКИ фраз
//     («без видимых кривых», «не смог применить»), совпадающие по вхождению, а не по значению, —
//     проверять их этим способом значило бы завести ложные тревоги, а замок с ложными тревогами
//     хуже отсутствующего;
//   * заголовки панелей тоже не берутся: `:title` у PanelWindow сплошь вычисляемый
//     (`:title="title"` — к подписи приклеивается имя голоса, в режиме таблицы он другой целиком),
//     и статически он не резолвится. Единственное место в uitest, которое искало панель по
//     заголовку, на NP4.4 переведено на структурный селектор `:has(.point-inspector-panel)`;
//   * селектор, собирающий `aria-label` ИЗ ПЕРЕМЕННОЙ, замку невидим. Сейчас таких нет (на NP4.4
//     последний, `iconOf(aLabel)` в scenario-schedule-props.ts, переписан на локатор), и тест ниже
//     следит, чтобы они не завелись молча: их число печатается и растёт только осознанно;
//   * сверка идёт по RU: приложение в пробах русское, литералы русские. Паритет ru/en и
//     существование ключей — не эта работа, их держат vocabulary.test.ts и key-references.test.ts.
//
// ОСТАТОЧНЫЙ РИСК, тоже названный: значения сверяются МНОЖЕСТВОМ, а не попарно с ключом. Если
// переименованная подпись случайно совпадёт с другой подписью, тоже привязанной к `aria-label`,
// замок промолчит. Карта «литерал → ключ» закрыла бы и это, но её пришлось бы вести руками.
//
// ОТСУТСТВИЕ ЧУЖОГО ДЕРЕВА — ОТКАЗ, А НЕ ПРОПУСК. Нет локалей хоста или оболочки, разметки оболочки
// или каталога uitest — тест падает с объяснением. Молча выродиться в проверку пустого множества этот замок не имеет права.
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'

import ru from './ru.json'

type Tree = { readonly [key: string]: unknown }

/** Корень исходников модуля: .../GnauralCore/ui (этот файл лежит в .../GnauralCore/ui/i18n). */
const UI_ROOT = resolve(import.meta.dir, '..')
/** Корень рабочего пространства: .../KKMindWave (раскладка из AGENTS.md). */
const WORKSPACE_ROOT = resolve(import.meta.dir, '..', '..', '..')
/** Разметка хоста — там тоже есть привязки aria-label. */
const HOST_UI_SRC = join(WORKSPACE_ROOT, 'MindWaveCore', 'ui', 'src')
/** Локали хоста: в рантайме они склеены с нашими (MindWaveCore/ui/src/i18n/index.ts). */
const HOST_LOCALES_DIR = join(HOST_UI_SRC, 'i18n', 'locales')
/**
 * Разметка оболочки: каркас панелей @panel и подсказки @tooltip живут в HostKitCore с GCY1.3, сервисы
 * оболочки (голый макет, «Bun-действия», индикатор связи, выбор языка) — с GCY1.5.
 */
const SHELL_UI_ROOT = join(WORKSPACE_ROOT, 'HostKitCore', 'ui')
/**
 * Локали оболочки — склеены в рантайме вслед за хостовыми, в этом порядке
 * (`HostKitCore/ui/app/app-messages.ts`): сервисы оболочки (GCY1.5), затем каркас панелей (GCY1.3).
 */
const SHELL_LOCALES_DIRS = [join(SHELL_UI_ROOT, 'shell', 'locales'), join(SHELL_UI_ROOT, 'panel', 'locales')] as const
/** Тесты интерфейса — чужой репозиторий, ради связи с которым замок и существует. */
const UITEST_SRC = join(WORKSPACE_ROOT, 'MindWaveCore', 'uitest', 'src')

/** Подписи ЭТОГО шага: обе переименованы (NP3.5 и NP4.2), обе адресуются пробами. */
const NP44_LABELS = ['Свойства проекта', 'Свойства точки'] as const
/** Ярлык вида шага журнала: значение живо, но кнопкой с таким именем быть перестало. */
const JOURNAL_KIND_LABEL = 'Свойства расписания'

const isTree = (aValue: unknown): aValue is Tree =>
  typeof aValue === 'object' && aValue !== null && !Array.isArray(aValue)

function readLocale(aDir: string, aWhose: string, aLocale: string): Tree {
  const path = join(aDir, `${aLocale}.json`)
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Tree
  } catch (error) {
    throw new Error(
      `локали ${aWhose} не прочитаны (${path}): ${error instanceof Error ? error.message : String(error)}. ` +
        'Без них часть привязок aria-label не резолвилась бы — это отказ, а не пропуск.',
    )
  }
}

/** Та же склейка, что делает `MindWaveCore/ui/src/i18n/index.ts` в рантайме. */
function mergeTrees(aTarget: Tree, aSource: Tree): Tree {
  const result: Record<string, unknown> = { ...aTarget }
  for (const [key, value] of Object.entries(aSource)) {
    const existing = result[key]
    result[key] = isTree(existing) && isTree(value) ? mergeTrees(existing, value) : value
  }

  return result
}

/** В том же порядке, что в рантайме: хост, оболочка (все её наборы), модуль. */
const MESSAGES_RU: Tree = mergeTrees(
  SHELL_LOCALES_DIRS.reduce<Tree>(
    (aMerged, aDir) => mergeTrees(aMerged, readLocale(aDir, 'оболочки (HostKitCore)', 'ru')),
    readLocale(HOST_LOCALES_DIR, 'хоста', 'ru'),
  ),
  ru as Tree,
)

function resolveToString(aTree: Tree, aKey: string): string | null {
  let node: unknown = aTree
  for (const part of aKey.split('.')) {
    if (!isTree(node) || !(part in node)) return null
    node = node[part]
  }

  return typeof node === 'string' ? node : null
}

/** Все строковые значения дерева — ими показывается, что «значение живо» ещё ничего не доказывает. */
function collectValues(aTree: Tree, aSink: Set<string> = new Set()): Set<string> {
  for (const value of Object.values(aTree)) {
    if (typeof value === 'string') aSink.add(value)
    else if (isTree(value)) collectValues(value, aSink)
  }

  return aSink
}

const ALL_RU_VALUES = collectValues(MESSAGES_RU)

function listFiles(aDir: string, aSuffixes: readonly string[], aSink: string[] = []): string[] {
  for (const entry of readdirSync(aDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const path = join(aDir, entry.name)
    if (entry.isDirectory()) {
      listFiles(path, aSuffixes, aSink)
      continue
    }
    if (aSuffixes.some((aSuffix) => path.endsWith(aSuffix))) aSink.push(path)
  }

  return aSink
}

/** Привязка `:aria-label="<выражение>"`; выражение не переносится на другую строку (см. самопроверку). */
const ARIA_BINDING_RE = /:aria-label="([^"\n]*)"/g
/** Любое появление атрибута — им самопроверка ловит форму, которую регулярка выше не разобрала. */
const ARIA_BINDING_ANY_RE = /:aria-label=/g
/** `t('…')` / `$t("…")`, но не `split('…')` и не `…t(` в конце чужого идентификатора. */
const STATIC_KEY_RE = /(?<![A-Za-z0-9_$.])\$?t\(\s*(['"])((?:(?!\1).)*)\1/g
/** Литерал подписи в СЕЛЕКТОРЕ пробы: `[aria-label="…"]` / `button[aria-label="…"]`. */
const UITEST_ARIA_LITERAL_RE = /aria-label="([^"\n]*)"/g

// ---- 1. что разметка вправду привязывает к aria-label -------------------------------------------
const ariaBindingExpressions: { readonly file: string; readonly expression: string }[] = []
let ariaBindingOccurrences = 0

/** Разметка одного UI-дерева; чужое дерево, которого нет на диске, — отказ с объяснением. */
function listMarkup(aRoot: string): string[] {
  try {
    return listFiles(aRoot, ['.vue'])
  } catch (error) {
    throw new Error(
      `разметка не прочитана (${aRoot}): ${error instanceof Error ? error.message : String(error)}. ` +
        'Без неё часть привязок aria-label выпала бы из допустимых — это отказ, а не пропуск.',
    )
  }
}

for (const root of [UI_ROOT, HOST_UI_SRC, SHELL_UI_ROOT]) {
  for (const file of listMarkup(root)) {
    const text = readFileSync(file, 'utf8')
    const shortName = file.slice(WORKSPACE_ROOT.length + 1).replace(/\\/gu, '/')
    ariaBindingOccurrences += [...text.matchAll(ARIA_BINDING_ANY_RE)].length
    for (const match of text.matchAll(ARIA_BINDING_RE)) {
      ariaBindingExpressions.push({ file: shortName, expression: match[1] ?? '' })
    }
  }
}

const ariaLabelKeys = new Set<string>()
/** Привязки без единого статического ключа: вычисляемая подпись, из исходника не читается. */
const computedBindings: string[] = []
for (const { file, expression } of ariaBindingExpressions) {
  const keys = [...expression.matchAll(STATIC_KEY_RE)].map((aMatch) => aMatch[2] ?? '')
  if (keys.length === 0) computedBindings.push(`${file}: ${expression}`)
  for (const key of keys) ariaLabelKeys.add(key)
}

const ARIA_LABEL_VALUES = new Set(
  [...ariaLabelKeys].map((aKey) => resolveToString(MESSAGES_RU, aKey)).filter((aValue): aValue is string => aValue !== null),
)

// ---- 2. чем uitest адресует элементы ------------------------------------------------------------
interface UitestLabel {
  readonly file: string
  readonly line: number
  readonly label: string
}

function readUitestFiles(): string[] {
  try {
    return listFiles(UITEST_SRC, ['.ts'])
  } catch (error) {
    throw new Error(
      `каталог тестов интерфейса не прочитан (${UITEST_SRC}): ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        'Замок существует ради связи с ним — пустое множество здесь означало бы зелень ни о чём.',
    )
  }
}

const uitestLabels: UitestLabel[] = []
/** Селекторы, собирающие подпись из переменной: замку невидимы, считаются явно. */
const uitestDynamicSelectors: string[] = []
for (const file of readUitestFiles()) {
  const shortName = file.slice(WORKSPACE_ROOT.length + 1).replace(/\\/gu, '/')
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.forEach((aLine, aIndex) => {
    for (const match of aLine.matchAll(UITEST_ARIA_LITERAL_RE)) {
      const label = match[1] ?? ''
      if (label.includes('${')) {
        uitestDynamicSelectors.push(`${shortName}:${aIndex + 1}: ${label}`)
        continue
      }
      uitestLabels.push({ file: shortName, line: aIndex + 1, label })
    }
  })
}

describe('подписи uitest: aria-label из пробы обязан быть живой подписью элемента', () => {
  // ГЛАВНЫЙ ТЕСТ. Нарушения собираются и печатаются ЦЕЛИКОМ: иначе сообщение назвало бы первое, и
  // следующий прогон открывал бы второе.
  test('каждый литерал aria-label в uitest — значение ключа, привязанного к aria-label в разметке', () => {
    const dead = uitestLabels
      .filter(({ label }) => !ARIA_LABEL_VALUES.has(label))
      .map(({ file, line, label }) =>
        `${file}:${line}: «${label}» — ${
          ALL_RU_VALUES.has(label)
            ? 'значение в локалях есть, но подписью (aria-label) не является: роль перепутана'
            : 'такой подписи в локалях больше нет: её переименовали, селектор умер'
        }`)

    expect(dead).toEqual([])
  })

  // Поимённо — подписи, ради которых шаг заведён. Без этого главный тест остался бы зелёным и
  // тогда, когда селекторы просто УДАЛИЛИ: пустое множество нарушений ничего не доказывает.
  test('NP4.4: обе переименованные подписи вправду адресуются пробами', () => {
    const addressed = new Set(uitestLabels.map(({ label }) => label))
    expect([...NP44_LABELS].filter((aLabel) => !addressed.has(aLabel))).toEqual([])
  })
})

describe('подписи uitest: замок не проходит сам по себе', () => {
  // Память «Assertions that pass by themselves»: если регулярка перестанет совпадать
  // (переформатирование, другая форма привязки), главный тест станет зелёной пустотой.
  test('оба скана нашли материал: привязки в разметке и литералы в пробах', () => {
    expect(ariaBindingExpressions.length).toBeGreaterThan(100)
    expect(ARIA_LABEL_VALUES.size).toBeGreaterThan(70)
    expect(uitestLabels.length).toBeGreaterThan(10)
    expect(new Set(uitestLabels.map(({ file }) => file)).size).toBeGreaterThan(5)
  })

  // Форма привязки одна (`:aria-label="…"` в одну строку) — если появится другая (перенос строки,
  // `v-bind:aria-label`), часть разметки выпадет из ДОПУСТИМЫХ и замок начнёт врать в другую
  // сторону: обвинять живые селекторы. Считаем ВСЕ вхождения атрибута и требуем, чтобы разобрались
  // все до одного.
  test('разобраны все привязки aria-label, а не часть', () => {
    expect(ariaBindingExpressions.length).toBe(ariaBindingOccurrences)
  })

  // ЛОВУШКА ШАГА, зафиксированная как утверждение. «Свойства расписания» — живое значение локали
  // (ярлык вида шага журнала audio.undoKind_schedule-props), и проверка «значение существует»
  // пропустила бы мёртвый селектор кнопки. Проверка РОЛИ — не пропускает.
  test('ярлык журнала — законное значение локали, но подписью кнопки не является', () => {
    expect(resolveToString(MESSAGES_RU, 'audio.undoKind_schedule-props')).toBe(JOURNAL_KIND_LABEL)
    expect(ALL_RU_VALUES.has(JOURNAL_KIND_LABEL)).toBe(true)
    expect(ARIA_LABEL_VALUES.has(JOURNAL_KIND_LABEL)).toBe(false)
  })

  // Обратная сторона той же ловушки: два места в uitest ищут по этому ярлыку СТРОКИ ЖУРНАЛА, и
  // трогать их нельзя. Замок обязан их не видеть — они не aria-label.
  test('поиск строк журнала по этому ярлыку жив и замком не затронут', () => {
    const journalSites = readUitestFiles()
      .map((aFile) => ({ file: aFile, text: readFileSync(aFile, 'utf8') }))
      .filter(({ text }) => text.includes(JOURNAL_KIND_LABEL))
      .map(({ file }) => file.slice(WORKSPACE_ROOT.length + 1).replace(/\\/gu, '/'))

    expect(journalSites.length).toBeGreaterThan(0)
    expect(uitestLabels.filter(({ label }) => label === JOURNAL_KIND_LABEL)).toEqual([])
  })

  // Граница: вычисляемые подписи разметки и собранные из переменной селекторы ОПОЗНАНЫ, а не
  // потеряны. Числа печатаются в сообщении — рост виден и осознаётся, а не случается молча.
  test('вычисляемые подписи и динамические селекторы опознаны и не протекли в литералы', () => {
    expect([...ARIA_LABEL_VALUES].filter((aValue) => aValue.includes('${'))).toEqual([])
    expect(uitestLabels.filter(({ label }) => label.includes('${'))).toEqual([])
    // На NP4.4 динамических селекторов в uitest не осталось ни одного; вычисляемые привязки в
    // разметке есть и останутся (тумблеры вида «свернуть/развернуть» меняют подпись по состоянию).
    expect(`динамических селекторов: ${uitestDynamicSelectors.length}`).toBe('динамических селекторов: 0')
    expect(computedBindings.length).toBeGreaterThan(0)
  })

  // Склейка с локалями оболочки: без неё живая привязка `t('panel.close')` из разметки оболочки
  // (PanelWindow.vue, HostKitCore) не резолвилась бы, «Закрыть» выпало бы из ДОПУСТИМЫХ и первый же
  // прогон соблазнил бы ослабить замок. Привязка приходит ТОЛЬКО из HostKitCore — поэтому первое
  // утверждение заодно стережёт, что разметка оболочки вообще сканируется.
  test('локали оболочки подмешаны: чужой ключ панели резолвится только в объединённом дереве', () => {
    expect(ariaLabelKeys.has('panel.close')).toBe(true)
    expect(resolveToString(ru as Tree, 'panel.close')).toBe(null)
    expect(resolveToString(MESSAGES_RU, 'panel.close')).not.toBe(null)
  })
})

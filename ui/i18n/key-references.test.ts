// Замок NP3.2 — КЛЮЧ, НА КОТОРЫЙ ССЫЛАЕТСЯ КОД, ОБЯЗАН СУЩЕСТВОВАТЬ В ОБЕИХ ЛОКАЛЯХ.
//
// ПОЧЕМУ ОН ПОЯВИЛСЯ. На NP3.2 подписи отказа старта были заведены в разделе `settings` (рядом с
// формой Настроек NP3.1), а зовутся из AudioPage через `t('audio.newProjectStartupFailed')`. Ключа
// в разделе `audio` нет, и vue-i18n в таком случае отдаёт САМУ СТРОКУ КЛЮЧА: при старом сервере —
// ровно в том случае, ради которого эти подписи и написаны, — владелец увидел бы в красной плашке
// текст «audio.newProjectStartupRouteMissing». Молчаливый отказ вместо внятного.
//
// ПОЧЕМУ СУЩЕСТВУЮЩИЕ ЗАМКИ ЭТОГО НЕ ЛОВЯТ. vocabulary.test.ts смотрит на ЗНАЧЕНИЯ (запрещённые
// слова), паритет ru/en — на СОВПАДЕНИЕ НАБОРОВ. Обе локали были согласованно неправы, поэтому
// паритет 742/742 остался честным и ничего не заметил. Никто в репозитории не проверял, что
// ССЫЛКА из кода куда-то ведёт.
//
// КАК УСТРОЕН. Тем же способом, каким editor-commands.test.ts (NP3.5) сверяет подпись с
// потребителями: исходники читаются ТЕКСТОМ, ключи вынимаются регуляркой из самих вызовов `t(…)` /
// `$t(…)`. Никакого списка ключей руками — список, который ведут руками, и разъезжается.
//
// ГРАНИЦА ЗАМКА НАЗВАНА ЯВНО: берутся только СТАТИЧЕСКИЕ ключи-литералы. Вызовы с шаблонной
// строкой (`t(`audio.gtrackMode_${mode}`)` и ещё два десятка таких) пропускаются НАМЕРЕННО: их
// ключ известен только в рантайме, и попытка «досчитать» его дала бы ложные тревоги — а замок с
// ложными тревогами хуже отсутствующего. Отдельный тест ниже следит, чтобы динамические вызовы
// действительно опознавались и не протекали в статический список.
//
// ЛОКАЛИ СКЛЕИВАЮТСЯ С ХОСТОВЫМИ И С ОБОЛОЧКОЙ. В рантайме сообщения модуля сливаются с сообщениями
// MindWaveCore и каркаса панелей HostKitCore (`MindWaveCore/ui/src/i18n/index.ts`), и AudioPage
// законно зовёт чужой ключ `panel.tracksArea` — он принадлежит каркасу панелей, который с GCY1.3
// живёт в HostKitCore вместе со своими подписями. Сверять только со своими локалями значило бы
// объявить этот живой вызов битым. Отсутствие локалей хоста или оболочки — ОТКАЗ, а не пропуск:
// молча выродиться в проверку половины ссылок этот замок не имеет права.
// С GCY1.5 у оболочки ДВА набора локалей — сервисы оболочки (`HostKitCore/ui/shell/locales`:
// `common.*` индикатора и плашки связи, «Bun-действий», `language.*`) и каркас панелей
// (`HostKitCore/ui/panel/locales`); склеиваются оба, в порядке рантайма (`HostKitCore/ui/app/app-messages.ts`).
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'

import en from './en.json'
import ru from './ru.json'

type Tree = { readonly [key: string]: unknown }

/** Корень исходников модуля: .../GnauralCore/ui (этот файл лежит в .../GnauralCore/ui/i18n). */
const UI_ROOT = resolve(import.meta.dir, '..')
/** Локали хоста: .../MindWaveCore/ui/src/i18n/locales (раскладка рабочего пространства, AGENTS.md). */
const HOST_LOCALES_DIR = resolve(import.meta.dir, '..', '..', '..', 'MindWaveCore', 'ui', 'src', 'i18n', 'locales')
/**
 * Локали оболочки HostKitCore — в порядке склейки рантайма (`HostKitCore/ui/app/app-messages.ts`):
 * сервисы оболочки .../HostKitCore/ui/shell/locales (GCY1.5), затем каркас панелей
 * .../HostKitCore/ui/panel/locales (GCY1.3, GCY-D29).
 */
const SHELL_LOCALES_DIRS = [
  resolve(import.meta.dir, '..', '..', '..', 'HostKitCore', 'ui', 'shell', 'locales'),
  resolve(import.meta.dir, '..', '..', '..', 'HostKitCore', 'ui', 'panel', 'locales'),
] as const

/** Ключ, который AudioPage берёт у ОБОЛОЧКИ, — им проверяется, что склейка локалей вправду работает. */
const SHELL_OWNED_KEY = 'panel.tracksArea'
/** Ключ сервисов оболочки (плашка потери связи, GCY1.5) — им проверяется, что подмешан и второй набор. */
const SHELL_SERVICES_KEY = 'common.connectionLost'
/** Подписи этого шага: notify страницы Аудио, а не подписи формы Настроек. */
const NP32_KEYS = ['audio.newProjectStartupFailed', 'audio.newProjectStartupRouteMissing'] as const
/** QF9: где с F-0075 живёт выбор подписи сбоя старта (страница зовёт его). */
const STARTUP_RULE_FILE = 'composables/startup-failure-notice.ts'

function readLocale(aDir: string, aWhose: string, aLocale: string): Tree {
  const path = join(aDir, `${aLocale}.json`)
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Tree
  } catch (error) {
    throw new Error(
      `локали ${aWhose} не прочитаны (${path}): ${error instanceof Error ? error.message : String(error)}. ` +
        'Без них замок проверял бы только половину ссылок — это отказ, а не пропуск.',
    )
  }
}

const readHostLocale = (aLocale: string): Tree => readLocale(HOST_LOCALES_DIR, 'хоста', aLocale)

const isTree = (aValue: unknown): aValue is Tree =>
  typeof aValue === 'object' && aValue !== null && !Array.isArray(aValue)

/** Та же склейка, что делает `MindWaveCore/ui/src/i18n/index.ts` в рантайме. */
function mergeTrees(aTarget: Tree, aSource: Tree): Tree {
  const result: Record<string, unknown> = { ...aTarget }
  for (const [key, value] of Object.entries(aSource)) {
    const existing = result[key]
    result[key] = isTree(existing) && isTree(value) ? mergeTrees(existing, value) : value
  }

  return result
}

/** Все локали оболочки одного языка, склеенные в порядке рантайма. */
const readShellLocale = (aLocale: string): Tree =>
  SHELL_LOCALES_DIRS.map((aDir) => readLocale(aDir, 'оболочки (HostKitCore)', aLocale))
    .reduce<Tree>((aMerged, aShell) => mergeTrees(aMerged, aShell), {})

/** В том же порядке, что в рантайме: хост, оболочка, модуль. */
const MESSAGES: Record<'ru' | 'en', Tree> = {
  ru: mergeTrees(mergeTrees(readHostLocale('ru'), readShellLocale('ru')), ru as Tree),
  en: mergeTrees(mergeTrees(readHostLocale('en'), readShellLocale('en')), en as Tree),
}

/** Ключ считается живым, только если ведёт к СТРОКЕ: ветка дерева подписью не является. */
function resolvesToString(aTree: Tree, aKey: string): boolean {
  let node: unknown = aTree
  for (const part of aKey.split('.')) {
    if (!isTree(node) || !(part in node)) return false
    node = node[part]
  }

  return typeof node === 'string'
}

function listSourceFiles(aDir: string, aSink: string[] = []): string[] {
  for (const entry of readdirSync(aDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const path = join(aDir, entry.name)
    if (entry.isDirectory()) {
      listSourceFiles(path, aSink)
      continue
    }
    // Тесты не берутся нарочно: в них ключи бывают КОНСТАНТАМИ ЗАМКА (editor-commands.test.ts
    // держит OLD_KEY именно затем, чтобы проверить его отсутствие), и замок обвинял бы сам себя.
    if ((path.endsWith('.vue') || path.endsWith('.ts')) && !path.endsWith('.test.ts')) aSink.push(path)
  }

  return aSink
}

/**
 * `t('…')` / `$t("…")`, но НЕ `split('…')`, `concat('…')`, `trackMount('…')` — отсечка по символу
 * перед `t`: идентификатор или точка означают чужой вызов, просто оканчивающийся на «t».
 */
const STATIC_KEY_RE = /(?<![A-Za-z0-9_$.])\$?t\(\s*(['"])((?:(?!\1).)*)\1/g
/** Тот же вызов, но с шаблонной строкой: ключ известен только в рантайме. */
const DYNAMIC_CALL_RE = /(?<![A-Za-z0-9_$.])\$?t\(\s*`/g

interface KeyReference {
  readonly file: string
  readonly key: string
}

const staticReferences: KeyReference[] = []
const dynamicSites: string[] = []

for (const file of listSourceFiles(UI_ROOT)) {
  const text = readFileSync(file, 'utf8')
  const shortName = file.slice(UI_ROOT.length + 1).replace(/\\/g, '/')
  for (const match of text.matchAll(STATIC_KEY_RE)) {
    staticReferences.push({ file: shortName, key: match[2] ?? '' })
  }
  for (let i = [...text.matchAll(DYNAMIC_CALL_RE)].length; i > 0; i -= 1) dynamicSites.push(shortName)
}

const referencedKeys = new Set(staticReferences.map((aReference) => aReference.key))

describe('ссылки на подписи: ключ из кода обязан существовать в обеих локалях', () => {
  // ГЛАВНЫЙ ТЕСТ. Список нарушений собирается целиком и печатается целиком: иначе сообщение
  // называло бы первое, и следующий прогон открывал бы второе.
  test('каждый статический ключ резолвится и в ru, и в en', () => {
    const broken = staticReferences
      .filter(({ key }) => !resolvesToString(MESSAGES.ru, key) || !resolvesToString(MESSAGES.en, key))
      .map(({ file, key }) => `${file}: ${key} (ru=${resolvesToString(MESSAGES.ru, key)} en=${resolvesToString(MESSAGES.en, key)})`)

    expect(broken).toEqual([])
  })

  // NP3.2 поимённо: подписи отказа старта — notify СТРАНИЦЫ АУДИО, и живут там же, где остальные
  // notify этой страницы (audio.gtrackSaveFailed / audio.scheduleTrackPatchFailed /
  // audio.exportFailed), а не в разделе `settings`, где лежит форма Настроек NP3.1.
  test('NP3.2: обе подписи отказа старта — в разделе audio и в обеих локалях', () => {
    for (const key of NP32_KEYS) {
      expect(`${key} в ru: ${resolvesToString(MESSAGES.ru, key)}`).toBe(`${key} в ru: true`)
      expect(`${key} в en: ${resolvesToString(MESSAGES.en, key)}`).toBe(`${key} в en: true`)
      // Свои локали, без хостовых: подпись страницы принадлежит модулю, а не хосту.
      expect(resolvesToString(ru as Tree, key)).toBe(true)
      expect(resolvesToString(en as Tree, key)).toBe(true)
    }
  })

  // Проводка обязана ссылаться на них САМА — иначе тест выше остался бы зелёным и тогда, когда
  // AudioPage зовёт совсем другие ключи, а эти лежат сиротами.
  //
  // QF9 (F-0075): выбор подписи переехал из AudioPage в чистое правило
  // `composables/startup-failure-notice.ts` (его запирает юнит над обеими локалями), а страница зовёт
  // правило. Поэтому проводка — ДВА звена, и проверяются оба: правило ссылается на обе подписи,
  // страница зовёт правило. Без второго звена правило могло бы лежать сиротой рядом с прежним `t(…)`.
  test('NP3.2: на обе подписи ссылается правило старта, а AudioPage.vue зовёт это правило', () => {
    const fromStartupRule = new Set(
      staticReferences.filter(({ file }) => file === STARTUP_RULE_FILE).map(({ key }) => key),
    )
    const audioPage = readFileSync(join(UI_ROOT, 'pages', 'AudioPage.vue'), 'utf8')

    expect([...NP32_KEYS].filter((aKey) => !fromStartupRule.has(aKey))).toEqual([])
    expect(audioPage.includes("from '../composables/startup-failure-notice'")).toBe(true)
    expect(/\bstartupFailureMessage\(\s*outcome\.failure\s*,\s*outcome\.stage\b/.test(audioPage)).toBe(true)
  })
})

describe('ссылки на подписи: замок не проходит сам по себе', () => {
  // Память «Assertions that pass by themselves»: если регулярка однажды перестанет совпадать
  // (переформатирование, другой способ звать t), главный тест станет зелёной пустотой.
  test('сканер нашёл ссылки, и среди них — ссылки страницы Аудио', () => {
    const fromAudioPage = staticReferences.filter(({ file }) => file === 'pages/AudioPage.vue')

    expect(staticReferences.length).toBeGreaterThan(300)
    expect(fromAudioPage.length).toBeGreaterThan(20)
    expect(referencedKeys.has('audio.exportFailed')).toBe(true)
  })

  test('чужие вызовы, оканчивающиеся на «t(», за ключи не принимаются', () => {
    // trackMount(`GTrackView[${props.mode}]`) в components/GTrackView.vue — не i18n.
    expect([...referencedKeys].filter((aKey) => aKey.includes('GTrackView['))).toEqual([])
    // split('\n') / concat('…') и прочие: ни одна подпись не может быть переводом строки.
    expect([...referencedKeys].filter((aKey) => aKey.includes('\n'))).toEqual([])
  })

  // Граница замка: динамические ключи ОПОЗНАНЫ и пропущены осознанно, а не потеряны.
  test('вызовы с шаблонной строкой опознаны и в статический список не протекли', () => {
    expect(dynamicSites.length).toBeGreaterThan(0)
    expect([...referencedKeys].filter((aKey) => aKey.includes('${'))).toEqual([])
  })

  // Склейка с локалями оболочки: без неё живой вызов `t('panel.tracksArea')` из AudioPage выглядел бы
  // битым, и первый же прогон соблазнил бы «поправить» замок списком исключений.
  test('локали оболочки подмешаны: чужой ключ страницы резолвится только в объединённом дереве', () => {
    expect(referencedKeys.has(SHELL_OWNED_KEY)).toBe(true)
    expect(resolvesToString(ru as Tree, SHELL_OWNED_KEY)).toBe(false)
    expect(resolvesToString(en as Tree, SHELL_OWNED_KEY)).toBe(false)
    expect(resolvesToString(MESSAGES.ru, SHELL_OWNED_KEY)).toBe(true)
    expect(resolvesToString(MESSAGES.en, SHELL_OWNED_KEY)).toBe(true)
    // …и приходит он именно из локалей HostKitCore, куда подписи каркаса переехали вместе с ним.
    expect(resolvesToString(readShellLocale('ru'), SHELL_OWNED_KEY)).toBe(true)
    expect(resolvesToString(readShellLocale('en'), SHELL_OWNED_KEY)).toBe(true)
  })

  // GCY1.5: второй набор локалей оболочки (сервисы) подмешан так же, как в рантайме. Ключ плашки
  // потери связи — у оболочки, не у хоста и не у модуля: без этого набора он бы не резолвился.
  test('локали сервисов оболочки подмешаны: ключ плашки связи резолвится только через HostKitCore', () => {
    for (const locale of ['ru', 'en'] as const) {
      expect(`${locale}: ${resolvesToString(readHostLocale(locale), SHELL_SERVICES_KEY)}`).toBe(`${locale}: false`)
      expect(`${locale}: ${resolvesToString(readShellLocale(locale), SHELL_SERVICES_KEY)}`).toBe(`${locale}: true`)
      expect(`${locale}: ${resolvesToString(MESSAGES[locale], SHELL_SERVICES_KEY)}`).toBe(`${locale}: true`)
    }
  })
})

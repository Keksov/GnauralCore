// Замок словаря NP4.2 (план new-project, решение NP-D11: «Голос / Дорожка / Точка»; требование
// владельца п.11: «Термины: Голос / Дорожка / Точка; панель "Свойства вершины" переименовать»).
//
// Что стережётся. У точки графика было ТРИ имени: «вершина» (слово владельца из п.3, от которого
// решение отказалось), «узел»/"node" (подписи gtrackDeletePoint / gtrackMultiSelected /
// gtrackAddPointRight при ключах, которые уже назывались Point) и «точка». NP-D11 оставил одно.
// Проверка сама по себе дешёвая, а забыть её легко: следующий, кто заведёт подпись про точку,
// увидит в соседних ключах ровно то слово, которое ему подвернётся.
//
// Почему по ЗНАЧЕНИЯМ, а не по именам ключей. Имя ключа пользователь не видит; словарь — это то,
// что нарисовано на экране. Имена ключей здесь как раз и разошлись со значениями (ключ Point —
// подпись «узел»), и переименование ключей в область шага НЕ входит.
//
// Почему файл лежит здесь. Он стережёт ru.json/en.json и ничего больше — ни компонента, ни
// композабла за ним нет, так что место ему рядом с данными, которые он защищает, а не в
// ui/composables. `bun test ui server` обходит каталог рекурсивно и подхватывает его сам.
import { describe, expect, test } from 'bun:test'

import en from './en.json'
import ru from './ru.json'

type Tree = { readonly [key: string]: string | Tree }

/** Пара «как это назвать в отчёте» + «как это узнать». Без /g: .test() не хранит lastIndex. */
const FORBIDDEN: readonly { readonly word: string; readonly re: RegExp }[] = [
  // Слово владельца из п.3 («Вершина»), от которого NP-D11 отказался в пользу «Точки»: оно должно
  // исчезнуть, а не остаться синонимом.
  { word: 'вершин*', re: /вершин/i },
  // Третье имя той же вещи. «узел» и «узл*» — разные основы, поэтому две ветки.
  { word: 'узел/узл*', re: /узел|узл/i },
  // Английская половина того же: точка графика — это point, и только point.
  { word: 'vertex', re: /\bvert(ex|ices)\b/i },
  { word: 'node', re: /\bnodes?\b/i },
]

/**
 * Законные исключения — ПО ИМЕНИ КЛЮЧА, не по строке: строка «Плоская вершина» может завтра
 * появиться в другом ключе и там уже будет нарушением. Список нарочно короткий, и тест ниже
 * требует, чтобы каждая строка в нём была живой: исключение, переставшее срабатывать, — мусор,
 * который однажды прикроет настоящее нарушение.
 */
const EXEMPT: ReadonlyMap<string, string> = new Map([
  [
    'audio.spectrogramWinFuncOpt.flattop',
    // ru «Плоская вершина» — оконная функция flat-top в настройках спектра. Термин обработки
    // сигнала (вершина АЧХ окна), к точке графика отношения не имеет.
    'flat-top: оконная функция БПФ, а не точка графика',
  ],
  [
    'audio.trackEditorVoiceXmlEntryCount',
    // en «there are {actual} "entry" nodes» — узлы РАЗМЕТКИ файла .gnaural (теги <entry>), которые
    // пользователь видит в XML-люке редактора голоса. Это про документ, а не про точку графика.
    'XML-узлы документа (теги <entry>), а не точки графика',
  ],
])

function* leaves(tree: Tree, prefix = ''): Generator<readonly [string, string]> {
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix === '' ? key : `${prefix}.${key}`
    if (typeof value === 'string') yield [path, value]
    else yield* leaves(value, path)
  }
}

interface Violation { readonly locale: string; readonly key: string; readonly word: string; readonly value: string }

/**
 * Запрещённые слова обеих локалей проверяются в КАЖДОЙ: перепутанная локаль — такое же нарушение
 * словаря, а исключения именные и от языка не зависят. Новый ключ проходит здесь сам, без правки
 * какого-либо списка, — списком заданы только изъятия.
 */
function scan(locale: string, tree: Tree): Violation[] {
  const out: Violation[] = []
  for (const [key, value] of leaves(tree)) {
    if (EXEMPT.has(key)) continue
    for (const { word, re } of FORBIDDEN) {
      if (re.test(value)) out.push({ locale, key, word, value })
    }
  }
  return out
}

const LOCALES: readonly (readonly [string, Tree])[] = [['ru', ru as Tree], ['en', en as Tree]]

describe('NP-D11: словарь подписей — голос / дорожка / точка', () => {
  // Самопроверка конструкцией: зелень ниже обязана быть ДОБЫТОЙ. Ключ выдуман на месте и ни в
  // одном списке не значится — если он ловится, значит новое нарушение в новом ключе поймается
  // тоже, без правки этого файла.
  test('у замка есть зубы: нарушение в НОВОМ ключе ловится само', () => {
    const planted: Tree = {
      audio: {
        zzzВыдуманныйКлюч: 'Свойства вершины',
        zzzInventedKey: 'Delete node',
        zzzВыдуманныйКлюч2: 'Выбрано узлов: {count}',
      },
    }
    expect(scan('ru', planted).map((v) => `${v.key}:${v.word}`).sort()).toEqual([
      'audio.zzzInventedKey:node',
      'audio.zzzВыдуманныйКлюч2:узел/узл*',
      'audio.zzzВыдуманныйКлюч:вершин*',
    ])
  })

  test('в подписях нет ни «вершины», ни «узла», ни vertex/node', () => {
    for (const [locale, tree] of LOCALES) {
      // Печатает сам список нарушений: чинить можно по падению, не заглядывая в тест.
      expect({ locale, violations: scan(locale, tree) }).toEqual({ locale, violations: [] })
    }
  })

  test('каждое исключение живое: изъят ключ, который И ПРАВДА несёт запрещённое слово', () => {
    for (const [key, why] of EXEMPT) {
      const hits = LOCALES.flatMap(([locale, tree]) => {
        const value = [...leaves(tree)].find(([path]) => path === key)?.[1]
        if (value === undefined) return [{ locale, key, missing: true }]
        return FORBIDDEN.some(({ re }) => re.test(value)) ? [{ locale, key, missing: false }] : []
      })
      // Ключ обязан существовать в обеих локалях и хотя бы в одной нести то слово, ради которого
      // изъят. Иначе изъятие — мёртвая строка, прикрывающая будущее нарушение.
      expect({ key, why, exists: hits.filter((h) => h.missing).length }).toEqual({ key, why, exists: 0 })
      expect({ key, why, live: hits.length > 0 }).toEqual({ key, why, live: true })
    }
  })

  // NP4.2 п.5: обе локали правятся ВСЕГДА вместе. Сверяется МНОЖЕСТВО ключей, а не их число:
  // число — подогнанная константа, которая стареет при каждом новом ключе.
  test('паритет локалей: ru и en несут один и тот же набор ключей', () => {
    const keysRu = [...leaves(ru as Tree)].map(([k]) => k)
    const keysEn = [...leaves(en as Tree)].map(([k]) => k)
    const setEn = new Set(keysEn)
    const setRu = new Set(keysRu)
    expect({
      onlyRu: keysRu.filter((k) => !setEn.has(k)),
      onlyEn: keysEn.filter((k) => !setRu.has(k)),
    }).toEqual({ onlyRu: [], onlyEn: [] })
  })
})

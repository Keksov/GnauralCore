// ЗАМОК NP3.4 — ФОРМА ИМЕНИ ПРОЕКТА И ВЕТКА noname; NP7.3 — ПОЛНЫЙ ПУТЬ В ПОЛЕ И ПАПКА КОПИИ.
// (Разбор ОТКАЗА РУЧКИ переехал на NP7.3 в project-name-failure-text.test.ts.)
//
// ЗАЧЕМ ОН. Ровно то, что в этом шаге НЕЛЬЗЯ проверить глазами: имя, которое Windows молча
// превратит в другое имя (хвостовая точка), имя, которого на диске не будет вовсе (CON, NUL),
// длина, за которой `fs.rename` отвечает ENAMETOOLONG, и клетка таблицы «какой пункт меню какой
// ручкой ложится» — та, из-за которой у noname «Переименовать» обязано быть копией, а не
// переименованием.
//
// ГРАНИЦА. Здесь НЕТ ни сети, ни Pinia, ни панелей: модуль под замком чист. Живая проводка (стор,
// порядок шагов, перенос ключей localStorage) заперта соседним `stores/project-name.test.ts`,
// а окно — uitest-сценарием `scenario-np34-save-as-rename.ts`.
//
// ПОДПИСИ ПРОВЕРЯЮТСЯ ЗДЕСЬ, А НЕ ЗАМКОМ ССЫЛОК. `i18n/key-references.test.ts` вынимает ключи из
// вызовов `t('…')` регуляркой; наши ключи приходят в `t(…)` ПЕРЕМЕННОЙ (их выбирает функция по виду
// причины), и тот замок их не видит — не по ошибке, а по своей объявленной границе. Значит
// «ключ живёт в обеих локалях» обязаны проверить мы, иначе не проверяет никто.
import { describe, expect, test } from 'bun:test'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { ensureGnauralExtension } from '../project-api'
import {
  FORBIDDEN_NAME_CHARS,
  PROJECT_FILE_NAME_MAX_LENGTH,
  RESERVED_DEVICE_NAMES,
  checkProjectName,
  checkProjectTarget,
  isSameProjectPath,
  joinProjectPath,
  parseProjectDirectory,
  planProjectNameAction,
  projectBaseName,
  projectDirectory,
  projectFileName,
  projectNameProblemKey,
  projectPathKey,
  replaceFileName,
  resolveCopyTemplatePath,
  typedNamePart,
  type ProjectNameProblem,
} from './project-name-rules'

type Tree = { readonly [key: string]: unknown }

const isTree = (aValue: unknown): aValue is Tree =>
  typeof aValue === 'object' && aValue !== null && !Array.isArray(aValue)

/** Ключ живой, только если ведёт к СТРОКЕ: ветка дерева подписью не является. */
function resolvesToString(aTree: Tree, aKey: string): boolean {
  let node: unknown = aTree
  for (const part of aKey.split('.')) {
    if (!isTree(node) || !(part in node)) return false
    node = node[part]
  }

  return typeof node === 'string'
}

/** Короткая запись «что вышло»: и годность, и причина одним значением — падение печатает обе. */
const verdict = (aTyped: string): string => {
  const check = checkProjectName(aTyped)
  return check.ok ? `ok:${check.fileName}` : `bad:${check.problem}`
}

describe('checkProjectName — годное имя', () => {
  test('обычное имя получает расширение и уезжает в ручку как имя файла', () => {
    expect(checkProjectName('Лесная медитация')).toEqual({ ok: true, fileName: 'Лесная медитация.gnaural' })
  })

  test('обрамляющие пробелы срезаются молча — Windows их всё равно не сохранит', () => {
    expect(checkProjectName('  Вечер  ')).toEqual({ ok: true, fileName: 'Вечер.gnaural' })
  })

  test('точка ВНУТРИ имени расширением не считается', () => {
    expect(checkProjectName('my.preset')).toEqual({ ok: true, fileName: 'my.preset.gnaural' })
  })

  test('уже набранное расширение не удваивается, его регистр сохраняется', () => {
    expect(checkProjectName('Forest.gnaural')).toEqual({ ok: true, fileName: 'Forest.gnaural' })
    expect(checkProjectName('Forest.GNAURAL')).toEqual({ ok: true, fileName: 'Forest.GNAURAL' })
  })

  test('имя самого noname годно: «Сохранить как» под тем же именем отвергает СЕРВЕР, а не форма', () => {
    // Коллизия — состояние диска, а не форма имени: она приезжает 409-м и показывается причиной.
    expect(checkProjectName('noname')).toEqual({ ok: true, fileName: 'noname.gnaural' })
  })

  test('ровно предел длины проходит, один символ сверх — нет', () => {
    const fits = 'a'.repeat(PROJECT_FILE_NAME_MAX_LENGTH - '.gnaural'.length)
    expect(verdict(fits)).toBe(`ok:${fits}.gnaural`)
    expect(ensureGnauralExtension(fits).length).toBe(PROJECT_FILE_NAME_MAX_LENGTH)
    expect(verdict(`${fits}a`)).toBe('bad:too-long')
  })
})

describe('checkProjectName — негодное имя, с названной причиной', () => {
  test('пусто и одни пробелы', () => {
    expect(verdict('')).toBe('bad:empty')
    expect(verdict('   ')).toBe('bad:empty')
  })

  test('разделитель пути назван СВОЕЙ причиной, а не «запрещённым символом»', () => {
    // Оба разделителя входят и в запрещённый набор; причина у них своя — «это путь, а не имя».
    expect(verdict('папка/имя')).toBe('bad:separator')
    expect(verdict('C:\\docs\\имя')).toBe('bad:separator')
  })

  test('каждый запрещённый символ ловится, и символ назван в подробности', () => {
    for (const char of FORBIDDEN_NAME_CHARS) {
      const check = checkProjectName(`имя${char}файл`)
      const expectedProblem: ProjectNameProblem = char === '/' || char === '\\' ? 'separator' : 'forbidden-char'
      expect([char, check.ok ? 'ok' : check.problem]).toEqual([char, expectedProblem])
      if (!check.ok && expectedProblem === 'forbidden-char') expect(check.detail).toBe(char)
    }
  })

  test('набор запрещённых символов — ТОТ ЖЕ, что у сервера (local-name-rule.ts)', () => {
    // Копия факта обязана краснеть, а не расходиться молча: у сервера набор (с QF3 —
    // `WINDOWS_FORBIDDEN_NAME_CHARS`) лежит в другом репозитории, поэтому связь держит этот список.
    expect([...FORBIDDEN_NAME_CHARS]).toEqual(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])
  })

  test('управляющий байт ловится и называется кодом, а не собой', () => {
    const check = checkProjectName(`имя${String.fromCharCode(0x07)}файл`)
    expect(check.ok ? 'ok' : [check.problem, check.detail]).toEqual(['forbidden-char', '0x7'])
  })

  test('две точки подряд, точка в начале, точка в конце', () => {
    expect(verdict('имя..файл')).toBe('bad:dot-dot')
    expect(verdict('.скрытый')).toBe('bad:leading-dot')
    expect(verdict('.gnaural')).toBe('bad:leading-dot')
    // Именно СВОЯ причина: с дописанным расширением вышло бы «имя..gnaural», и владелец получил бы
    // отказ про две точки вместо отказа про точку, которую поставил сам.
    expect(verdict('имя.')).toBe('bad:trailing-dot')
  })

  test('зарезервированные имена устройств — в любом регистре и с любым расширением', () => {
    for (const reserved of RESERVED_DEVICE_NAMES) {
      expect([reserved, verdict(reserved)]).toEqual([reserved, 'bad:reserved'])
      expect([reserved, verdict(reserved.toLowerCase())]).toEqual([reserved, 'bad:reserved'])
      // Windows смотрит на имя ДО первой точки: «CON.backup» — по-прежнему консоль.
      expect([reserved, verdict(`${reserved}.backup`)]).toEqual([reserved, 'bad:reserved'])
    }
    // Похожее, но не зарезервированное, проходить обязано — иначе проверка съедала бы живые имена.
    expect(verdict('CONcert')).toBe('ok:CONcert.gnaural')
    expect(verdict('COM10')).toBe('ok:COM10.gnaural')
  })

  test('список имён устройств — все 24, как у сервера (local-name-rule.ts)', () => {
    // До QF3 (F-0067) сервер этих имён у «Переименовать» и «Сохранить как» не проверял вовсе; теперь
    // их отвергает его общее правило имени (отказ 400, заперт в MindWaveCore/server/project-store.test.ts),
    // а форма называет причину раньше — до нажатия. Список обязан совпадать с серверным целиком.
    expect(RESERVED_DEVICE_NAMES).toContain('NUL')
    expect(RESERVED_DEVICE_NAMES.length).toBe(24)
  })
})

describe('planProjectNameAction — какой пункт меню какой ручкой ложится (NP-D4/NP-D5)', () => {
  test('обычный проект: «Сохранить как» — копия, «Переименовать» — переименование', () => {
    expect(planProjectNameAction('save-as', false)).toEqual({ operation: 'copy', resetNoname: false })
    expect(planProjectNameAction('rename', false)).toEqual({ operation: 'rename', resetNoname: false })
  })

  // РЕШАЮЩАЯ КЛЕТКА ШАГА. NP-D5 дословно: «Для noname пункт „Переименовать“ ведёт себя как
  // „Сохранить как“ + сброс (п.13 владельца)». Переименовать noname нельзя: по п.6 владельца он
  // «всегда лежит на диске … и открывается при старте программы», а переименование УВОДИТ документ.
  test('noname: ОБА пункта — копия, и оба возвращают noname к заготовке', () => {
    expect(planProjectNameAction('save-as', true)).toEqual({ operation: 'copy', resetNoname: true })
    expect(planProjectNameAction('rename', true)).toEqual({ operation: 'copy', resetNoname: true })
  })
})

describe('арифметика путей', () => {
  test('сверка путей не зависит ни от разделителя, ни от регистра буквы диска', () => {
    expect(isSameProjectPath('C:/docs/a.gnaural', 'c:\\docs\\A.GNAURAL')).toBe(true)
    expect(isSameProjectPath('C:/docs/a.gnaural', 'C:/docs/b.gnaural')).toBe(false)
    expect(isSameProjectPath(null, 'C:/docs/a.gnaural')).toBe(false)
    expect(isSameProjectPath('C:/docs/a.gnaural', null)).toBe(false)
    expect(projectPathKey('C:/Docs/A.gnaural')).toBe('c:\\docs\\a.gnaural')
  })

  test('имя документа и имя без расширения', () => {
    expect(projectFileName('C:\\docs\\Лес.gnaural')).toBe('Лес.gnaural')
    expect(projectFileName('C:/docs/Лес.gnaural')).toBe('Лес.gnaural')
    expect(projectFileName('Лес.gnaural')).toBe('Лес.gnaural')
    expect(projectBaseName('C:\\docs\\Лес.gnaural')).toBe('Лес')
    // Снимается только СВОЁ расширение, и регистр его значения не имеет.
    expect(projectBaseName('C:\\docs\\Лес.GNAURAL')).toBe('Лес')
    expect(projectBaseName('C:\\docs\\my.preset.gnaural')).toBe('my.preset')
    expect(projectBaseName('C:\\docs\\forest.wav')).toBe('forest.wav')
  })

  test('подстановка имени сохраняет каталог И разделитель образца', () => {
    expect(replaceFileName('C:\\data\\documents\\noname.gnaural', 'Вечер.gnaural'))
      .toBe('C:\\data\\documents\\Вечер.gnaural')
    expect(replaceFileName('C:/data/documents/noname.gnaural', 'Вечер.gnaural'))
      .toBe('C:/data/documents/Вечер.gnaural')
    // Корень тома: разделитель принадлежит образцу и потому уцелел (память про realpath на «D:\»).
    expect(replaceFileName('D:\\noname.gnaural', 'Вечер.gnaural')).toBe('D:\\Вечер.gnaural')
    expect(replaceFileName('noname.gnaural', 'Вечер.gnaural')).toBe('Вечер.gnaural')
  })

  test('каталог копии — documents/ (NP-D1), а без ответа сервера — каталог текущего документа', () => {
    expect(resolveCopyTemplatePath('C:/data/documents/noname.gnaural', 'D:/music/forest.gnaural'))
      .toBe('C:/data/documents/noname.gnaural')
    expect(resolveCopyTemplatePath(null, 'D:/music/forest.gnaural')).toBe('D:/music/forest.gnaural')
    expect(resolveCopyTemplatePath('   ', 'D:/music/forest.gnaural')).toBe('D:/music/forest.gnaural')
  })
})

// NP7.3: разбор ОТКАЗА РУЧКИ в подпись (сколько причин, какой текст сервера какую причину даёт,
// и что в подписи нет ни слова сервера) заперт соседним `project-name-failure-text.test.ts` — по
// настоящим фразам project-store.ts и настоящему vue-i18n. Здесь остаётся форма имени и пути.

describe('NP7.3: папка документа и склейка пути', () => {
  test('каталог документа хранит корневой разделитель тома («D:\\», а не «D:»)', () => {
    expect(projectDirectory('C:\\data\\documents\\noname.gnaural')).toBe('C:\\data\\documents')
    expect(projectDirectory('C:/data/documents/noname.gnaural')).toBe('C:/data/documents')
    expect(projectDirectory('D:\\noname.gnaural')).toBe('D:\\')
    expect(projectDirectory('noname.gnaural')).toBe('')
  })

  test('склейка берёт разделитель папки и не удваивает корневой', () => {
    expect(joinProjectPath('C:\\data\\documents', 'Вечер.gnaural')).toBe('C:\\data\\documents\\Вечер.gnaural')
    expect(joinProjectPath('C:/data/documents', 'Вечер.gnaural')).toBe('C:/data/documents/Вечер.gnaural')
    expect(joinProjectPath('D:\\', 'Вечер.gnaural')).toBe('D:\\Вечер.gnaural')
    expect(joinProjectPath('', 'Вечер.gnaural')).toBe('Вечер.gnaural')
  })

  test('склейка папки документа и имени — ровно прежняя подстановка имени (replaceFileName)', () => {
    // Зубы: новая пара функций не имеет права разойтись со старой на тех путях, где та работала.
    for (const template of ['C:\\data\\documents\\noname.gnaural', 'C:/data/documents/noname.gnaural', 'D:\\noname.gnaural', 'noname.gnaural']) {
      expect([template, joinProjectPath(projectDirectory(template), 'Вечер.gnaural')])
        .toEqual([template, replaceFileName(template, 'Вечер.gnaural')])
    }
  })
})

describe('NP7.3: папка из пути — только абсолютная и годная для Windows', () => {
  const folder = (aDirectory: string): string => {
    const parsed = parseProjectDirectory(aDirectory)
    return parsed.ok ? `ok:${parsed.directory}` : `bad:${parsed.problem}:${parsed.detail}`
  }

  test('буква диска и сетевой ресурс; разделители нормализуются, корень тома сохраняет свой', () => {
    expect(folder('D:\\Музыка\\Вечер')).toBe('ok:D:\\Музыка\\Вечер')
    expect(folder('D:/Музыка//Вечер/')).toBe('ok:D:\\Музыка\\Вечер')
    expect(folder('D:\\')).toBe('ok:D:\\')
    expect(folder('D:/')).toBe('ok:D:\\')
    expect(folder('\\\\nas\\share\\music')).toBe('ok:\\\\nas\\share\\music')
    expect(folder('\\\\nas\\share')).toBe('ok:\\\\nas\\share')
  })

  test('относительный путь и путь от корня без буквы — отказ, а не «где-то у сервера»', () => {
    expect(folder('Музыка\\Вечер')).toBe('bad:relative-path:')
    expect(folder('\\Музыка')).toBe('bad:relative-path:')
    expect(folder('D:Музыка')).toBe('bad:relative-path:')
    expect(folder('\\\\nas')).toBe('bad:relative-path:')
    expect(folder('D:\\Музыка\\..\\Вечер')).toBe('bad:relative-path:')
    expect(folder('D:\\.\\Вечер')).toBe('bad:relative-path:')
  })

  test('имя папки проверяется правилами Windows: символ, хвост, устройство', () => {
    expect(folder('D:\\Му*зыка')).toBe('bad:forbidden-char:*')
    expect(folder('D:\\a:b')).toBe('bad:forbidden-char::')
    expect(folder('D:\\Музыка.\\Вечер')).toBe('bad:folder-name:Музыка.')
    expect(folder('D:\\Музыка \\Вечер')).toBe('bad:folder-name:Музыка ')
    expect(folder('D:\\con\\Вечер')).toBe('bad:folder-name:con')
    expect(folder('D:\\LPT1.old')).toBe('bad:folder-name:LPT1.old')
    // Похожее, но не зарезервированное, проходит — иначе проверка съедала бы живые папки.
    expect(folder('D:\\CONcerts')).toBe('ok:D:\\CONcerts')
  })
})

describe('NP7.3: поле формы — имя или полный путь (NP-D26)', () => {
  const DOCS = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents'

  const target = (aTyped: string, aOperation: 'copy' | 'rename' = 'copy'): string => {
    const check = checkProjectTarget(aTyped, DOCS, aOperation)
    return check.ok ? `ok:${check.path}` : `bad:${check.problem}@${check.directory}`
  }

  test('одно имя ложится в предложенную папку, как и раньше', () => {
    expect(target('Вечер')).toBe(`ok:${DOCS}\\Вечер.gnaural`)
    const check = checkProjectTarget('Вечер', DOCS, 'copy')
    expect(check.ok && [check.directory, check.fileName]).toEqual([DOCS, 'Вечер.gnaural'])
  })

  // ОТКАЗ, НАЙДЕННЫЙ ВЛАДЕЛЬЦЕМ, ДОСЛОВНО: «Невозможно сохранить проект, указав имя файла
  // C:\Users\1\AppData\Local\KKSoundCore\documents\noname1.gnaural — Имя не может содержать
  // разделители пути».
  test('полный путь владельца разбирается на папку и имя и принимается', () => {
    const owner = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\noname1.gnaural'
    const check = checkProjectTarget(owner, 'D:\\другая', 'copy')
    expect(check).toEqual({ ok: true, fileName: 'noname1.gnaural', directory: DOCS, path: owner })
  })

  test('папка из поля главнее предложенной; расширение дописывается, как у одного имени', () => {
    expect(target('D:\\Музыка\\Вечер')).toBe('ok:D:\\Музыка\\Вечер.gnaural')
    expect(target('D:/Музыка/Вечер')).toBe('ok:D:\\Музыка\\Вечер.gnaural')
    expect(target('D:\\Вечер')).toBe('ok:D:\\Вечер.gnaural')
    expect(target('\\\\nas\\share\\Вечер')).toBe('ok:\\\\nas\\share\\Вечер.gnaural')
  })

  test('путь из проводника («Копировать как путь») в кавычках принимается', () => {
    expect(target('"D:\\Музыка\\Вечер.gnaural"')).toBe('ok:D:\\Музыка\\Вечер.gnaural')
    expect(target('  "Вечер"  ')).toBe(`ok:${DOCS}\\Вечер.gnaural`)
  })

  test('относительный путь — своя причина; папка в подписи остаётся предложенной', () => {
    expect(target('Музыка\\Вечер')).toBe(`bad:relative-path@${DOCS}`)
    expect(target('..\\Вечер')).toBe(`bad:relative-path@${DOCS}`)
  })

  test('имя в конце пути проверяется ВСЕМИ прежними правилами; папка при этом уже разобрана', () => {
    expect(target('D:\\Музыка\\')).toBe('bad:empty@D:\\Музыка')
    expect(target('D:\\Музыка\\CON')).toBe('bad:reserved@D:\\Музыка')
    expect(target('D:\\Музыка\\имя.')).toBe('bad:trailing-dot@D:\\Музыка')
    expect(target('D:\\Музыка\\a?b')).toBe('bad:forbidden-char@D:\\Музыка')
  })

  // NP-D5: переименование — на месте. Путь в поле обещал бы переезд, которого ручка не сделает.
  test('у переименования разделитель по-прежнему отказ — и путь тоже', () => {
    expect(target('Вечер', 'rename')).toBe(`ok:${DOCS}\\Вечер.gnaural`)
    expect(target('D:\\Музыка\\Вечер', 'rename')).toBe(`bad:separator@${DOCS}`)
    expect(target('папка/Вечер', 'rename')).toBe(`bad:separator@${DOCS}`)
  })

  test('после выбора папки кнопкой в поле остаётся одно имя', () => {
    expect(typedNamePart('D:\\Музыка\\Вечер')).toBe('Вечер')
    expect(typedNamePart('"D:\\Музыка\\Вечер.gnaural"')).toBe('Вечер.gnaural')
    expect(typedNamePart('Вечер')).toBe('Вечер')
  })
})

describe('подписи шага живут в ОБЕИХ локалях', () => {
  const ALL_PROBLEMS: readonly ProjectNameProblem[] = [
    'empty', 'separator', 'relative-path', 'folder-name', 'forbidden-char', 'dot-dot',
    'leading-dot', 'trailing-dot', 'reserved', 'too-long',
  ]

  /** Ключи собираются ВЫЗОВОМ функций, а не переписываются сюда: замок обязан говорить «то, что
   *  код и правда попросит у i18n, существует», а не «строки, записанные в тесте, существуют».
   *  Заголовки и причины отказа ручки — в `project-name-failure-text.test.ts` (NP7.3). */
  const referenced = (): string[] => [...new Set<string>(ALL_PROBLEMS.map(projectNameProblemKey))]

  test('каждая причина негодного имени резолвится и в ru, и в en', () => {
    const broken = referenced().filter(
      (aKey) => !resolvesToString(ru as Tree, aKey) || !resolvesToString(en as Tree, aKey),
    )
    expect(broken).toEqual([])
  })

  test('замок не проходит сам по себе: у каждой причины свой ключ', () => {
    expect(referenced()).toHaveLength(ALL_PROBLEMS.length)
  })
})

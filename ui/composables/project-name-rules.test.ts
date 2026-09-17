// ЗАМОК NP3.4 — ФОРМА ИМЕНИ ПРОЕКТА, ВЕТКА noname И РАЗБОР ОТКАЗА.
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
import { ensureGnauralExtension, type ProjectApiFailure } from '../project-api'
import {
  FORBIDDEN_NAME_CHARS,
  PROJECT_FILE_NAME_MAX_LENGTH,
  RESERVED_DEVICE_NAMES,
  checkProjectName,
  describeProjectNameFailure,
  isSameProjectPath,
  planProjectNameAction,
  projectBaseName,
  projectFileName,
  projectNameProblemKey,
  projectPathKey,
  replaceFileName,
  resolveCopyTemplatePath,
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

  test('набор запрещённых символов — ТОТ ЖЕ, что у сервера (project-store.ts:57)', () => {
    // Копия факта обязана краснеть, а не расходиться молча: у сервера константа не экспортирована
    // и лежит в другом репозитории, поэтому связь держит этот список.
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

  test('у замка есть зубы: сервер этих имён НЕ проверяет — их отвергаем только мы', () => {
    // Проверено по коду: в `requireRenameFileName` (MindWaveCore/server/project-store.ts:379)
    // ветки зарезервированных имён нет вовсе. Без этой проверки владелец получил бы вместо
    // внятного отказа пятисотку из середины `fs.rename`.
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

describe('describeProjectNameFailure — отказ ручки в пару ключей', () => {
  const failure = (aKind: ProjectApiFailure['kind'], aMessage: string): ProjectApiFailure =>
    ({ kind: aKind, message: aMessage })

  test('операция называет заголовок, вид отказа — причину', () => {
    expect(describeProjectNameFailure(failure('route-missing', 'API route not found'), 'copy'))
      .toEqual({ titleKey: 'audio.projectNameCopyFailed', reasonKey: 'audio.projectNameReasonRouteMissing', params: {} })
    expect(describeProjectNameFailure(failure('route-missing', 'API route not found'), 'rename'))
      .toEqual({ titleKey: 'audio.projectNameRenameFailed', reasonKey: 'audio.projectNameReasonRouteMissing', params: {} })
  })

  // РАЗЛИЧЕНИЕ, КОТОРОЕ НЕ ДАЁТ СТАТУС. Коллизия имени и кросс-томный перенос — оба 409, и
  // отличает их только текст сервера (project-store.ts:349/:363 пишут в него EXDEV).
  test('409: занятое имя и перенос на другой том различаются по тексту сервера', () => {
    const busy = describeProjectNameFailure(failure('conflict', 'Cannot rename: a file already exists at C:\\a.gnaural'), 'rename')
    expect(busy.reasonKey).toBe('audio.projectNameReasonConflict')
    expect(busy.params).toEqual({ message: 'Cannot rename: a file already exists at C:\\a.gnaural' })

    const exdev = describeProjectNameFailure(
      failure('conflict', 'Cannot rename across volumes (EXDEV): c:\\ -> d:\\ — a different volume needs a copy, not a rename'),
      'rename',
    )
    expect(exdev.reasonKey).toBe('audio.projectNameReasonCrossVolume')
    // У кросс-томного отказа своя подпись целиком: сообщение сервера английское и техническое,
    // а совет («это делает „Сохранить как“») владельцу нужен человеческий.
    expect(exdev.params).toEqual({})
  })

  test('остальные виды отказа доносят сообщение сервера подробностью', () => {
    expect(describeProjectNameFailure(failure('gone', 'Project not found'), 'rename').reasonKey)
      .toBe('audio.projectNameReasonGone')
    expect(describeProjectNameFailure(failure('bad-request', 'newName is required'), 'rename'))
      .toEqual({
        titleKey: 'audio.projectNameRenameFailed',
        reasonKey: 'audio.projectNameReasonBadRequest',
        params: { message: 'newName is required' },
      })
    expect(describeProjectNameFailure(failure('network', 'Unable to connect'), 'copy'))
      .toEqual({
        titleKey: 'audio.projectNameCopyFailed',
        reasonKey: 'audio.projectNameReasonNetwork',
        params: { message: 'Unable to connect' },
      })
    expect(describeProjectNameFailure(failure('other', 'boom'), 'copy').reasonKey)
      .toBe('audio.projectNameReasonOther')
  })
})

describe('подписи шага живут в ОБЕИХ локалях', () => {
  const ALL_PROBLEMS: readonly ProjectNameProblem[] = [
    'empty', 'separator', 'forbidden-char', 'dot-dot',
    'leading-dot', 'trailing-dot', 'reserved', 'too-long',
  ]

  const ALL_FAILURES: readonly ProjectApiFailure['kind'][] = [
    'route-missing', 'gone', 'conflict', 'bad-request', 'network', 'other',
  ]

  /** Ключи собираются ВЫЗОВОМ функций, а не переписываются сюда: замок обязан говорить «то, что
   *  код и правда попросит у i18n, существует», а не «строки, записанные в тесте, существуют». */
  const referenced = (): string[] => {
    const keys = new Set<string>(ALL_PROBLEMS.map(projectNameProblemKey))
    for (const kind of ALL_FAILURES) {
      for (const operation of ['copy', 'rename'] as const) {
        const notice = describeProjectNameFailure({ kind, message: 'EXDEV' }, operation)
        keys.add(notice.titleKey)
        keys.add(notice.reasonKey)
        const plain = describeProjectNameFailure({ kind, message: 'x' }, operation)
        keys.add(plain.reasonKey)
      }
    }

    return [...keys]
  }

  test('каждая причина и каждый заголовок резолвятся и в ru, и в en', () => {
    const broken = referenced().filter(
      (aKey) => !resolvesToString(ru as Tree, aKey) || !resolvesToString(en as Tree, aKey),
    )
    expect(broken).toEqual([])
  })

  test('замок не проходит сам по себе: ключей ровно столько, сколько причин', () => {
    // 8 причин негодного имени + 2 заголовка операций + 7 причин отказа (EXDEV — отдельная).
    expect(referenced()).toHaveLength(17)
  })
})

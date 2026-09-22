// ЗАМОК NP3.3 — КРИТЕРИЙ «НЕПУСТ» И РЕШЕНИЕ ПУНКТА «ПРОЕКТ→НОВЫЙ» (NP-D3).
//
// verify шага требует «юнит на критерий «непуст»» дословно. Здесь он и живёт — вместе со второй
// половиной того же решения: ЧТО пункт меню делает, увидев тот или иной ответ.
//
// ПОЧЕМУ ЭТО ВООБЩЕ МОЖНО ЗАПЕРЕТЬ. Компонентных тестов в репозитории нет, поэтому правило,
// оставленное в разметке или в сторе, не проверяет ничто. Решение NP-D3 целиком выражено чистыми
// функциями без Vue, Pinia и сети — и потому проверяется, а не пересказывается.
//
// ЧЕГО ЗДЕСЬ НЕТ. Двух вещей, и обе заперты в других местах нарочно:
//   * ИСПОЛНЕНИЯ (какая ручка зовётся, в каком порядке, что делается после) — `stores/project-new.test.ts`;
//   * СТЫКА «модель заготовки == файл сервера»: подписи сравниваются здесь как СТРОКИ, и сойтись
//     они обязаны на живом движке — это `MindWaveCore/server/noname-template.test.ts`. Подменять
//     тот замок правдоподобной строкой здесь было бы проверкой собственной выдумки.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  nonameHasOwnData,
  planProjectNewAction,
  projectNewDialogLines,
  type NonameEmptinessEvidence,
  type ProjectNewDialogLines,
  type ProjectNewInput,
} from './project-new-rules'

/** `<userDataRoot>/documents/noname.gnaural` — то, что отдаёт `create-default` (NP-D1). */
const NONAME = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\noname.gnaural'
/** Файл владельца: НЕ noname ни по имени, ни по каталогу. */
const OWNER = 'D:\\music\\Лес.gnaural'

/** Подписи — непрозрачные строки: критерий их только СРАВНИВАЕТ, и разбирать ему в них нечего. */
const TEMPLATE_SIG = '{"title":"noname","…":"заготовка"}'
const EDITED_SIG = '{"title":"noname","…":"правка владельца"}'

/** По умолчанию — нетронутая заготовка: журнала нет, содержимое совпадает. */
const evidence = (aOverrides: Partial<NonameEmptinessEvidence> = {}): NonameEmptinessEvidence => ({
  journalStepCount: 0,
  contentSignature: TEMPLATE_SIG,
  templateSignature: TEMPLATE_SIG,
  ...aOverrides,
})

const plan = (aOverrides: Partial<ProjectNewInput> = {}): ReturnType<typeof planProjectNewAction> =>
  planProjectNewAction({
    currentPath: NONAME,
    defaultProjectPath: NONAME,
    evidence: evidence(),
    ...aOverrides,
  })

describe('NP-D3: критерий «непуст» — журнальная половина', () => {
  test('пустой журнал при содержимом заготовки — проект пуст', () => {
    expect(nonameHasOwnData(evidence())).toBe(false)
  })

  test('ОДНОГО шага достаточно: решение говорит «хотя бы один шаг», а не «несколько»', () => {
    expect(nonameHasOwnData(evidence({ journalStepCount: 1 }))).toBe(true)
    expect(nonameHasOwnData(evidence({ journalStepCount: 17 }))).toBe(true)
  })

  // Владелец наделал правок и отменил их все: содержимое вернулось к заготовке, а журнал остался.
  // Спросить обязаны — «Очистить» снесёт и его, а журнал это тоже работа.
  test('журнал есть, а содержимое равно заготовке — всё равно НЕПУСТО', () => {
    expect(nonameHasOwnData(evidence({ journalStepCount: 4, contentSignature: TEMPLATE_SIG }))).toBe(true)
  })
})

describe('NP-D3: критерий «непуст» — содержательная половина', () => {
  // Ровно тот случай, ради которого половина заведена: журнала нет (очищен настройкой, срезан
  // авточисткой, отвергнут при открытии или файл правили при закрытой программе), а работа есть.
  test('журнала нет, но содержимое отличается от заготовки — НЕПУСТО', () => {
    expect(nonameHasOwnData(evidence({ journalStepCount: 0, contentSignature: EDITED_SIG }))).toBe(true)
  })

  test('содержимое совпадает с заготовкой — половина молчит', () => {
    expect(nonameHasOwnData(evidence({ contentSignature: TEMPLATE_SIG }))).toBe(false)
  })

  // ГРАНИЦА, НАЗВАННАЯ ЯВНО: пока расписание не загружено, о содержимом не известно НИЧЕГО, и
  // выдумывать ответ нельзя. Работает только журнальная половина.
  test('модели ещё нет (подписи null) — вторая половина не отвечает, а молчит', () => {
    expect(nonameHasOwnData(evidence({ contentSignature: null }))).toBe(false)
    expect(nonameHasOwnData(evidence({ contentSignature: null, journalStepCount: 2 }))).toBe(true)
  })

  // Обе половины через ИЛИ, а не через И: одной достаточно, и они независимы.
  test('половины независимы: каждая сама по себе делает проект непустым', () => {
    expect(nonameHasOwnData(evidence({ journalStepCount: 1, contentSignature: TEMPLATE_SIG }))).toBe(true)
    expect(nonameHasOwnData(evidence({ journalStepCount: 0, contentSignature: EDITED_SIG }))).toBe(true)
    expect(nonameHasOwnData(evidence({ journalStepCount: 0, contentSignature: TEMPLATE_SIG }))).toBe(false)
  })
})

describe('NP-D3: что делает «Проект→Новый»', () => {
  test('текущий документ НЕ noname — переключаемся на noname, без вопросов', () => {
    expect(plan({ currentPath: OWNER, evidence: evidence({ journalStepCount: 42, contentSignature: EDITED_SIG }) }))
      .toEqual({ kind: 'switch', nonamePath: NONAME })
  })

  // Проект ещё не открылся (старый сервер, отказ сети, гонка на старте): «это noname» недоказуемо.
  // Ошибиться можно только в безопасную сторону — переключение ничего не разрушает, а ошибочное
  // «это noname» повело бы к кнопке, сносящей папку проекта.
  test('текущий проект неизвестен — читается как «не noname»', () => {
    expect(plan({ currentPath: null, evidence: evidence({ journalStepCount: 42 }) }))
      .toEqual({ kind: 'switch', nonamePath: NONAME })
  })

  test('noname и в нём есть шаги — СПРАШИВАЕМ, и обоснование едет с вопросом', () => {
    expect(plan({ evidence: evidence({ journalStepCount: 3 }) }))
      .toEqual({ kind: 'ask', nonamePath: NONAME, journalStepCount: 3, contentDiffers: false })
  })

  test('noname без журнала, но с чужим содержимым — СПРАШИВАЕМ, и вопрос знает, почему', () => {
    expect(plan({ evidence: evidence({ journalStepCount: 0, contentSignature: EDITED_SIG }) }))
      .toEqual({ kind: 'ask', nonamePath: NONAME, journalStepCount: 0, contentDiffers: true })
  })

  test('noname и он пуст — ни вопроса, ни действия (первая половина verify шага)', () => {
    expect(plan()).toEqual({ kind: 'already-fresh', nonamePath: NONAME })
  })

  // РАЗВИЛКУ ДЕРЖИТ ИМЕННО КРИТЕРИЙ: единственное, что отличает эти прогоны, — его вход.
  test('между «спросить» и «уже пуст» решает ТОЛЬКО критерий — любой его половиной', () => {
    expect(plan().kind).toBe('already-fresh')
    expect(plan({ evidence: evidence({ journalStepCount: 1 }) }).kind).toBe('ask')
    expect(plan({ evidence: evidence({ contentSignature: EDITED_SIG }) }).kind).toBe('ask')
  })

  test('сервер не сказал, где noname — ни переключения, ни вопроса', () => {
    expect(plan({ defaultProjectPath: null, currentPath: OWNER })).toEqual({ kind: 'unknown-noname' })
    // Пустая строка — тот же случай: путь, по которому нечего открыть, не путь.
    expect(plan({ defaultProjectPath: '   ', currentPath: OWNER })).toEqual({ kind: 'unknown-noname' })
    // И это решается ПЕРВЫМ: даже когда всё остальное на месте, ответа «переключаюсь» быть не может.
    expect(plan({ defaultProjectPath: null, evidence: evidence({ journalStepCount: 9 }) }))
      .toEqual({ kind: 'unknown-noname' })
  })

  // «Это noname» сверяется ТОЙ ЖЕ функцией, что у NP3.4 (isSameProjectPath): пути приходят с
  // разными разделителями и с разным регистром буквы диска, и строкой их сравнивать нельзя.
  // Второго правила о том же в программе нет — расхождение здесь стоило бы владельцу журнала.
  test('написание пути не меняет ответа: слэши и регистр буквы диска — то же самое', () => {
    const spelled = 'c:/Users/1/AppData/Local/KKSoundCore/documents/noname.gnaural'
    expect(plan({ currentPath: spelled, evidence: evidence({ journalStepCount: 2 }) }))
      .toEqual({ kind: 'ask', nonamePath: NONAME, journalStepCount: 2, contentDiffers: false })
    expect(plan({ currentPath: NONAME, defaultProjectPath: spelled }))
      .toEqual({ kind: 'already-fresh', nonamePath: spelled })
  })

  // Сосед по каталогу — другой проект: подстрока не годится ни в какую сторону.
  test('файл с похожим именем рядом с заготовкой за noname не принимается', () => {
    const neighbour = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\noname-2.gnaural'
    expect(plan({ currentPath: neighbour, evidence: evidence({ journalStepCount: 5 }) }))
      .toEqual({ kind: 'switch', nonamePath: NONAME })
  })
})

// ЗАМОК НАХОДКИ ПРИЁМКИ NP7.1 — ЧТО ФОРМА ГОВОРИТ, КОГДА СПРАШИВАЕТ.
//
// Владелец: noname с ОДНОЙ правкой, «Новый» → «Шагов в журнале: 1» и тут же «Журнала нет, но
// содержимое файла отличается от заготовки». Критерий был верен (после правки срабатывают обе его
// половины), лгал ПОКАЗ: строка «журнала нет» стояла под голым `contentDiffers`.
//
// Строки считаются ЦЕПОЧКОЙ, как в приложении: свидетельства → критерий → план → строки. Руками
// выписанный запрос проверял бы выдумку о том, что план отдаёт форме.
describe('NP7.1: строки обоснования в форме «Новый»', () => {
  /** `null` — формы нет вовсе (план не `ask`). */
  const dialogLinesFor = (aEvidence: NonameEmptinessEvidence): ProjectNewDialogLines | null => {
    const decided = plan({ evidence: aEvidence })
    return decided.kind === 'ask' ? projectNewDialogLines(decided) : null
  }

  // Случай владельца. Предпосылка проверяется ОТДЕЛЬНО: обе половины критерия правда сработали —
  // иначе «строки нет» было бы верно само собой (память «Assertions that pass by themselves»).
  test('шаги есть И содержимое отличается — только строка шагов, «журнала нет» НЕ говорим', () => {
    const edited = evidence({ journalStepCount: 1, contentSignature: EDITED_SIG })
    expect(plan({ evidence: edited })).toMatchObject({ kind: 'ask', journalStepCount: 1, contentDiffers: true })
    expect(dialogLinesFor(edited)).toEqual({ journalSteps: 1, noJournalButContentDiffers: false })
  })

  test('шаги есть, содержимое равно заготовке (правки отменены) — только строка шагов', () => {
    expect(dialogLinesFor(evidence({ journalStepCount: 4, contentSignature: TEMPLATE_SIG })))
      .toEqual({ journalSteps: 4, noJournalButContentDiffers: false })
  })

  test('шагов нет, содержимое отличается — только строка «журнала нет»', () => {
    expect(dialogLinesFor(evidence({ journalStepCount: 0, contentSignature: EDITED_SIG })))
      .toEqual({ journalSteps: null, noJournalButContentDiffers: true })
  })

  test('ни шагов, ни отличий — не спрашиваем вовсе, строк нет', () => {
    expect(dialogLinesFor(evidence())).toBeNull()
    // Запроса нет — сказать нечего: тот же ответ, что давали прежние `?? 0` и `=== true` формы.
    expect(projectNewDialogLines(null)).toEqual({ journalSteps: null, noJournalButContentDiffers: false })
  })

  // Правило, которым форма не пользуется, не запирает ничего. Компонентов `bun test` не монтирует,
  // поэтому связь проверяется по ИСХОДНИКУ: обе строки стоят под полями правила, и каждая одна.
  test('ProjectNewDialog.vue показывает обе строки ЭТИМ правилом, а не полями запроса', () => {
    const dialog = readFileSync(resolve(import.meta.dir, '..', 'components', 'ProjectNewDialog.vue'), 'utf8')
      .replace(/\r\n/gu, '\n')
      .replace(/<!--[\s\S]*?-->/gu, ' ')
    /** `v-if` элемента, внутри которого произносится ключ: от его `<` до самого ключа. */
    const guardOf = (aKey: string): string | null => {
      const at = dialog.indexOf(`t('${aKey}'`)
      if (at < 0) return null
      return /\sv-if="([^"]*)"/u.exec(dialog.slice(dialog.lastIndexOf('<', at), at))?.[1] ?? null
    }
    const uses = (aKey: string): number => dialog.split(`t('${aKey}'`).length - 1

    expect([uses('audio.projectNewJournalSteps'), uses('audio.projectNewContentDiffers')]).toEqual([1, 1])
    expect(guardOf('audio.projectNewJournalSteps')).toBe('lines.journalSteps !== null')
    expect(dialog.includes(`t('audio.projectNewJournalSteps', { count: lines.journalSteps })`)).toBe(true)
    expect(guardOf('audio.projectNewContentDiffers')).toBe('lines.noJournalButContentDiffers')
    expect(dialog.includes('projectNewDialogLines(request.value)')).toBe(true)
  })
})

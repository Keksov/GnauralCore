// new-project NP3.3 (NP-D3 «Проект→Новый») — ЧИСТЫЕ ПРАВИЛА ПУНКТА «НОВЫЙ».
//
// ЧТО ЗДЕСЬ ЖИВЁТ. Три решения, которые можно принять БЕЗ окна, без сети и без Vue:
//   1. КРИТЕРИЙ «НЕПУСТ» — есть ли в noname данные, которыми владелец дорожит (nonameHasOwnData);
//   2. ЧТО ДЕЛАЕТ ПУНКТ МЕНЮ — переключиться, спросить, промолчать или сказать, что не может
//      (planProjectNewAction);
//   3. ЧТО ФОРМА ГОВОРИТ, когда спрашивает, — какие строки обоснования показать
//      (projectNewDialogLines; находка приёмки NP7.1).
//
// Модуль не знает ни Vue, ни Quasar, ни панелей — по той же причине и тем же способом, что
// `project-name-rules.ts` (NP3.4) и `startup-default-project.ts` (NP3.2): правило, запертое юнитом,
// не должно требовать ни Pinia, ни DOM, ни алиаса `@panel` (он в `bun test` не резолвится).
//
// ЕДИНСТВЕННЫЙ ИМПОРТ — `isSameProjectPath`, И ОН НЕ СЛУЧАЕН. Вопрос «текущий документ — это
// noname?» уже решён на NP3.4 и решён ровно так: сверить путь документа с путём, который сервер
// назвал в ЭТОМ запуске (`stores/startup-project.defaultProjectPath`), нормализовав разделители и
// регистр буквы диска. Второго правила о том же здесь нет и быть не должно: ошибочный ответ «да»
// стоит владельцу журнала (NP-D3 «Очистить» сносит папку проекта целиком).
import { isSameProjectPath } from './project-name-rules'

/** Чем меряется «непуст»: обе половины NP-D3 приходят сюда как ДАННЫЕ, а не как зависимости. */
export interface NonameEmptinessEvidence {
  /** Сколько шагов журнала знает редактор о текущем документе (`use-gtrack-lanes.undoSteps`). */
  readonly journalStepCount: number
  /**
   * Подпись содержимого ТЕКУЩЕГО расписания (`model.currentSignature`). `null` — модели ещё нет
   * (расписание не загружено): о содержимом в этот момент не известно НИЧЕГО, и вторая половина
   * критерия молчит, а не выдумывает ответ.
   */
  readonly contentSignature: string | null
  /**
   * Подпись содержимого ЗАГОТОВКИ — `nonameTemplateSignature(defaults)` из
   * `composables/noname-template.ts`, единственного места, где заготовка описана.
   */
  readonly templateSignature: string
}

/**
 * КРИТЕРИЙ «НЕПУСТ» (NP-D3) — ГЛАВНОЕ РЕШЕНИЕ ЭТОГО ШАГА.
 *
 * Дословно из NP-D3: «журнал содержит хотя бы один шаг после последнего снимка-шаблона ИЛИ
 * содержимое отличается от шаблона». Обе половины здесь, и каждая нужна отдельно:
 *
 *   * ЖУРНАЛЬНАЯ отвечает за главный сценарий владельца (п.6: «может несколько дней работать над
 *     ним, закрывать программу, открывать её заново») — журнал лежит в папке проекта на сервере и
 *     усыновляется при открытии (`planUndoLogAdoption`), поэтому вчерашние правки видны как шаги и
 *     сегодня. Она же ловит правку ИЗВНЕ при живом окне: та становится шагом вида `external`
 *     (`adoptExternalChange`). И она СТРОЖЕ содержательной там, где владелец отменил все свои
 *     правки: содержимое уже равно заготовке, а спросить всё равно надо — журнал, который сотрут,
 *     это тоже работа;
 *   * СОДЕРЖАТЕЛЬНАЯ отвечает за случай «журнала нет, а данные есть», и он не теоретический. Пять
 *     достижимых причин, по которым журнал исчезает, а содержимое остаётся:
 *       1. в Настройках включено «очищать журнал при закрытии проекта»
 *          (`use-undo-journal-settings.clearOnClose`; по умолчанию выключено);
 *       2. владелец сам очистил журнал («Исходное состояние» → `resetToInitialAndClearHistory`,
 *          `clearUndoHistory`);
 *       3. журнал срезала авточистка по сроку или размеру: `trimUndoJournal`
 *          (`gtrack-model.ts`) в обеих своих ветках нижнего порога не имеет и может унести всё
 *          (при `maxSteps > 0` хотя бы один шаг остаётся);
 *       4. журнал отвергнут при открытии — точки не ребейзятся на состояние файла
 *          (`rebaseRefused`, `journalReplayRefused`): история на диске есть, но редактор ею не
 *          пользуется, и на экране её нет;
 *       5. файл правили ИЗВНЕ, пока программа не была запущена, — шагу `external` взяться неоткуда.
 *     До NP3.3 каждая из пяти означала «Очистить» стирает работу, не спросив.
 *
 * ПОЧЕМУ СРАВНЕНИЕ ЗАКОННО, ХОТЯ МОДЕЛЬ ПРИШЛА ИЗ ФАЙЛА, А ЗАГОТОВКА — ИЗ ШЕСТИ ЧИСЕЛ. Подпись
 * заготовки считает `nonameTemplateSignature`, и она проводит числа через те же две ступени
 * округления, что и живой путь «умолчания → файл → дамп движка» (разбор и источники — в шапке
 * `composables/noname-template.ts`). Стык заперт замком на ЖИВОМ движке
 * (`MindWaveCore/server/noname-template.test.ts`): подпись модели заготовки сверяется с подписью
 * файла, который сервер из неё же и записал, — в том числе на умолчаниях с семью знаками после
 * запятой, где обе ступени видны.
 *
 * ГРАНИЦЫ, КОТОРЫЕ ОСТАЛИСЬ, и обе безопасны — они ошибаются в сторону ЛИШНЕГО ВОПРОСА:
 *   * СМЕНА УМОЛЧАНИЙ В НАСТРОЙКАХ. Сравнение идёт с СЕГОДНЯШНЕЙ заготовкой. Если владелец завёл
 *     noname на одних умолчаниях, а потом поменял их в Настройках, нетронутый noname станет
 *     «непустым» и «Новый» спросит. Это верно по букве решения («содержимое отличается от
 *     шаблона») и безопасно по существу: худшее — лишний вопрос;
 *   * МОДЕЛЬ ЕЩЁ НЕ ЗАГРУЖЕНА (`contentSignature === null`) — вторая половина молчит, работает
 *     только журнальная. Пункт меню, нажатый в первые доли секунды после открытия noname, может
 *     ответить «уже пуст»; цена нулевая, потому что этот ответ НИЧЕГО НЕ ДЕЛАЕТ (см.
 *     `already-fresh` ниже) — ни файла, ни журнала он не трогает.
 */
export function nonameHasOwnData(aEvidence: NonameEmptinessEvidence): boolean {
  if (aEvidence.journalStepCount > 0) return true

  return aEvidence.contentSignature !== null && aEvidence.contentSignature !== aEvidence.templateSignature
}

/** Что пункт «Проект→Новый» делает прямо сейчас. */
export type ProjectNewPlan =
  /**
   * Текущий документ — НЕ noname: переключиться на noname без вопросов (NP-D3, п.13 владельца
   * «Открытие другого файла при непустом noname — ничего не спрашивать»).
   */
  | { readonly kind: 'switch'; readonly nonamePath: string }
  /** Текущий документ — noname, и в нём есть данные: диалог «Очистить / Сохранить как / Отмена». */
  | {
    readonly kind: 'ask'
    readonly nonamePath: string
    readonly journalStepCount: number
    /** Сказала ли «непусто» СОДЕРЖАТЕЛЬНАЯ половина критерия — свидетельство, а не текст формы:
     *  после правки срабатывают обе половины, и что из этого произнести, решает
     *  `projectNewDialogLines` (находка приёмки NP7.1). */
    readonly contentDiffers: boolean
  }
  /** Текущий документ — noname и он пуст: новый проект уже открыт, делать и спрашивать нечего. */
  | { readonly kind: 'already-fresh'; readonly nonamePath: string }
  /** Сервер не сказал, где лежит noname (старт отказал, старая сборка): ни переключиться, ни
   *  сравнить. Молчать нельзя — вызывающий обязан сказать это человеку. */
  | { readonly kind: 'unknown-noname' }

export interface ProjectNewInput {
  /**
   * Путь ТЕКУЩЕГО документа — `useProject().currentProject.source.path`, тот же источник, по
   * которому NP3.4 опознаёт noname. `null` («проект ещё не открылся») читается как «не noname»:
   * переключение на noname ничего не разрушает, а ошибочное «это noname» стоило бы журнала.
   */
  readonly currentPath: string | null
  /** Путь noname, который сервер назвал в этом запуске (`stores/startup-project`). */
  readonly defaultProjectPath: string | null
  /** Обе половины критерия «непуст» — см. `nonameHasOwnData`. */
  readonly evidence: NonameEmptinessEvidence
}

/**
 * ЧТО ДЕЛАЕТ ПУНКТ МЕНЮ. Всё решение NP-D3 целиком, одной чистой функцией: у стора не остаётся
 * ни одной развилки, которую нельзя было бы проверить юнитом.
 *
 * ПОРЯДОК ВОПРОСОВ ОСМЫСЛЕН. Первым спрашивается путь заготовки, а не вид текущего документа:
 * без него ОБЕ ветки невыполнимы — переключаться некуда и сравнивать не с чем, — и ответ «не
 * знаю, где noname» честнее, чем «переключаюсь» в никуда.
 */
export function planProjectNewAction(aInput: ProjectNewInput): ProjectNewPlan {
  const nonamePath = aInput.defaultProjectPath
  if (nonamePath === null || nonamePath.trim() === '') return { kind: 'unknown-noname' }

  if (!isSameProjectPath(aInput.currentPath, nonamePath)) {
    return { kind: 'switch', nonamePath }
  }

  const evidence = aInput.evidence
  if (!nonameHasOwnData(evidence)) return { kind: 'already-fresh', nonamePath }

  return {
    kind: 'ask',
    nonamePath,
    journalStepCount: evidence.journalStepCount,
    contentDiffers: evidence.contentSignature !== null && evidence.contentSignature !== evidence.templateSignature,
  }
}

/** Обоснование вопроса — то, с чем ветка `ask` приходит в форму (`stores/project-new.request`). */
export interface ProjectNewReasons {
  readonly journalStepCount: number
  readonly contentDiffers: boolean
}

/** Какие строки обоснования форма «Новый» показывает над кнопками. */
export interface ProjectNewDialogLines {
  /** «Шагов в журнале: N» — число, когда строка есть; `null` — строки нет. */
  readonly journalSteps: number | null
  /** «Журнала нет, но содержимое файла отличается от заготовки» — ТОЛЬКО когда журнала правда нет. */
  readonly noJournalButContentDiffers: boolean
}

/**
 * ЧТО ФОРМА ГОВОРИТ ВЛАДЕЛЬЦУ (находка приёмки NP7.1). Показ — отдельное правило, а не пересказ
 * полей запроса, потому что `contentDiffers` отвечает на ДРУГОЙ вопрос: «сработала ли содержательная
 * половина критерия», а после первой же правки срабатывают ОБЕ половины сразу. Прежняя разметка
 * ставила вторую строку под голый `contentDiffers`, и форма говорила «Шагов в журнале: 1» и тут же
 * «Журнала нет…» — строка утверждает ОТСУТСТВИЕ журнала и потому законна только при нуле шагов.
 *
 * Поля запроса при этом не меняются нарочно: `contentDiffers` — свидетельство критерия, и живая проба
 * (`MindWaveCore/uitest/src/scenario-np33-project-new.ts`, фаза 3) сверяет его как свидетельство.
 *
 * Когда журнал есть, отдельной новости о содержимом форма не даёт: «Очистить» снесёт журнал вместе с
 * файлом, и строка о шагах уже называет то, что пропадёт. `null` (запроса нет) — строк нет.
 */
export function projectNewDialogLines(aReasons: ProjectNewReasons | null): ProjectNewDialogLines {
  if (aReasons === null) return { journalSteps: null, noJournalButContentDiffers: false }

  const hasJournal = aReasons.journalStepCount > 0

  return {
    journalSteps: hasJournal ? aReasons.journalStepCount : null,
    noJournalButContentDiffers: !hasJournal && aReasons.contentDiffers,
  }
}

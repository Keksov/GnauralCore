// new-project NP3.4 (NP-D4/NP-D5) — «СОХРАНИТЬ КАК…» И «ПЕРЕИМЕНОВАТЬ…»: ЗАПРОС, ХОД, ИСХОД.
//
// ЧТО ЭТО. Одна точка, через которую проходят ОБА пункта меню раздела «Проект» и — по требованию
// порядка шагов — чужой диалог NP3.3 («Проект→Новый» предлагает кнопку «Сохранить как», и у неё
// обязан быть вызываемый извне обработчик, а не копия механики внутри пункта меню). Наружу отсюда
// смотрят ровно два имени: `requestSaveAs()` и `requestRename()`. NP7.4 (NP-D27): диалог NP3.3 зовёт
// `requestSaveAs('hand-over')` — после копии он открывает чистый noname сам (см. `ProjectNameAfterCopy`).
//
// ПОЧЕМУ СТОР, А НЕ КОМПОЗАБЛ ФОРМЫ. Запрос переживает форму: панель @panel размонтируется на уходе
// со вкладки «Аудио» (вкладки хоста живут без `<keep-alive>` — разбор в
// `composables/startup-default-project.ts`), а начатый разговор «как назвать проект» терять при
// этом нельзя. Pinia же даёт замку свежее состояние на каждый тест, чего модульный синглтон не даёт.
//
// ЧЕГО ЗДЕСЬ НЕТ НАРОЧНО:
//  * ПАНЕЛИ. Стор не знает ни `PanelWindow`, ни `usePanelWindowState`: они приходят через алиас
//    `@panel`, который в `bun test` не резолвится (проверено пробой: `Cannot find module '@panel/…'`),
//    и один такой импорт унёс бы весь замок. Форму монтирует страница по `request !== null`.
//  * `audio.selectExternalPath`. Открытие нового пути идёт ШТАТНОЙ точкой
//    (`useAudioFileSelection().selectExternalPath`) и приходит сюда портом — запрет прямого вызова
//    записан в шапке `composables/use-audio-file-selection.ts` (F-0041).
//  * ТЕКСТОВ. Отказ уезжает наружу ПАРОЙ КЛЮЧЕЙ (`describeProjectNameFailure`), слова живут в i18n.
//
// ПОЧЕМУ ОТКАЗ НЕ ЗАКРЫВАЕТ ФОРМУ. Самый частый отказ этих ручек — 409 «имя занято»: владелец
// набрал имя, которое уже есть. Закрыть форму значило бы заставить его начинать сначала, поэтому
// отказ садится в `failure` и показывается В ФОРМЕ, а обещание запроса не разрешается: разговор не
// кончился. Кончают его только «сделано», «отмена» и «стало не с чем работать».
import { ref } from 'vue'
import { defineStore } from 'pinia'

import type { AudioFileKind, ProjectInfo } from '../protocol'
import type { UiTranslate } from '../i18n'
import { describeProjectApiFailure, projectApi, type ProjectApiFailure } from '../project-api'
import { resetNonameWithView } from '../composables/noname-view-template'
import { renameStoredFileKeys } from '../composables/per-path-storage'
import { unwrittenProjectSectionsFailure, useProject, writeUnwrittenSectionsTo } from '../composables/use-project'
import {
  checkProjectTarget,
  describeProjectNameFailure,
  isSameProjectPath,
  parseProjectDirectory,
  planProjectNameAction,
  projectBaseName,
  projectDirectory,
  resolveCopyTemplatePath,
  type ProjectNameFailureNotice,
  type ProjectNameMode,
  type ProjectNameOperation,
  type ProjectNamePlan,
  type ProjectNameProblem,
} from '../composables/project-name-rules'
import { isUnwrittenEditsError, writeFailureCauseKey, type WriteFailureCause } from '../composables/write-retry'
import { useAudioStore } from './audio'
import { useNewProjectDefaultsStore } from './new-project-defaults'
import { useStartupProjectStore } from './startup-project'

/**
 * NP7.4 (NP-D27): что делается ПОСЛЕ удачной копии — и кем.
 *
 * Решение владельца дословно: «Проект → Новый → „Сохранить как“: после копии открывается чистый
 * noname» — с обоснованием «владелец нажимал „Новый“ и ждёт новый проект». Обычное «Сохранить как»
 * (NP-D4: «работа продолжается в копии») при этом НЕ меняется. Один и тот же разговор формы имени
 * кончается двумя разными ходами, и различает их не флаг-синглтон, а ПАРАМЕТР запроса, объявленный
 * тем, кто форму попросил: он едет в самом запросе и умирает вместе с ним.
 */
export type ProjectNameAfterCopy =
  /** Пункт меню (NP-D4): открыть копию, у noname затем вернуть его к заготовке. */
  | 'open-copy'
  /**
   * Кнопка «Сохранить как» формы «Новый» (NP-D27): копия легла на диск — и разговор ПЕРЕДАЁТСЯ
   * вызывающему. Стор копию НЕ открывает и noname НЕ сбрасывает: это делает стор «Нового» своим
   * «Очистить» (сброс + вид заготовки + забыть журнал + перечитать), то есть той же дорогой, что и
   * его кнопка «Очистить», а не второй копией её хвоста здесь.
   *
   * Передаётся ТОЛЬКО копия noname: у обычного документа сбрасывать нечего, и «Сохранить как» над
   * ним — просто «Сохранить как». Запрос несёт уже ДЕЙСТВУЮЩИЙ ход (см. `open`).
   */
  | 'hand-over'

/** Живой запрос: что спросили и у КАКОГО проекта. Адресат снимается в момент открытия формы и
 *  больше не пересматривается — см. проверку «проект не сменился» в `commit`. */
export interface ProjectNameRequest {
  /** Какой пункт меню нажали. Показывается формой; на выбор ручки влияет через `plan`. */
  readonly mode: ProjectNameMode
  readonly projectId: string
  /** Путь документа на момент открытия формы. */
  readonly sourcePath: string
  /** Что стоит в поле при открытии: имя документа БЕЗ `.gnaural`. */
  readonly initialName: string
  /** Какая ручка позовётся и надо ли после неё вернуть noname к заготовке (NP-D4/NP-D5). */
  readonly plan: ProjectNamePlan
  /** Путь-образец для копии: у него берутся каталог и разделитель (NP-D1 — `documents/`). */
  readonly templatePath: string
  /** Папка, которую форма предлагает при открытии: каталог образца у копии (NP-D1 — это
   *  умолчание, а не единственный вариант: NP-D26), каталог самого документа у переименования. */
  readonly initialFolder: string
  /** Текущий проект — это noname. Форма говорит об этом владельцу прямо: работа уедет в копию. */
  readonly noname: boolean
  /** NP-D27: кто продолжает после копии. Форма по нему говорит, ЧТО откроется, — копия или новый
   *  проект. У переименования и у обычного документа всегда `'open-copy'`. */
  readonly afterCopy: ProjectNameAfterCopy
}

/** Почему разговор кончился ничем. Отдельные значения: «нечего переименовывать» и «пока вы
 *  набирали имя, открылся другой проект» — разные вещи и для подписи, и для NP3.3. */
export type ProjectNameUnavailableReason =
  /** Открытого проекта нет вовсе (документ не загружен / проект не завёлся). */
  | 'no-project'
  /** За время набора открылся другой документ: адресат запроса больше не текущий. */
  | 'project-changed'
  /** Поверх пришёл новый запрос — прежний разговор закончен не своим ответом. */
  | 'superseded'

export type ProjectNameOutcome =
  | {
    readonly kind: 'done'
    readonly operation: ProjectNameOperation
    /** Абсолютный путь документа, в котором продолжается работа. */
    readonly path: string
    /** noname действительно вернулся к заготовке. */
    readonly nonameReset: boolean
    /** Сброс noname был нужен, но не удался: копия при этом СОСТОЯЛАСЬ. */
    readonly resetFailure: ProjectApiFailure | null
    /**
     * QF13 (F-0084): у КОПИИ — настройки вида, которые исходный проект принять не смог, уехали в копию,
     * а исходник (он живёт дальше) остался без них. Сказать владельцу (`projectNameViewCarriedText`).
     * Нет поля — говорить не о чем.
     */
    readonly viewCarried?: ProjectNameViewCarried
  }
  /**
   * NP-D27 (`afterCopy: 'hand-over'`): копия ЛЕГЛА на диск, а открывать и сбрасывать — вызывающему.
   * Отдельный вид, а не `done`: «работа продолжается в копии» здесь неправда, и обработчик, который
   * говорит это про `done`, обязан про этот исход промолчать (скажет вызывающий).
   */
  | { readonly kind: 'copied'; readonly path: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly notice: ProjectNameFailureNotice }
  | { readonly kind: 'invalid-name'; readonly problem: ProjectNameProblem; readonly detail: string }
  | { readonly kind: 'unavailable'; readonly reason: ProjectNameUnavailableReason }

/** QF13 (F-0084): настройки вида, не легшие в исходный проект, — в копии. */
export interface ProjectNameViewCarried {
  /** Почему их не принял исходный проект (причина последнего отказа его серии). */
  readonly cause: WriteFailureCause
  /** Почему они не легли и в копию (серия продолжается уже там) — или null: легли. */
  readonly copyCause: WriteFailureCause | null
}

/** QF13 (F-0084): сообщение после копии про перенесённые настройки вида — словами интерфейса. Переводчик
 *  назван `t`, чтобы замок key-references видел ключи этой функции как статические ссылки. */
export function projectNameViewCarriedText(aCarried: ProjectNameViewCarried, t: UiTranslate): string {
  const cause = t(writeFailureCauseKey(aCarried.cause))
  return aCarried.copyCause === null
    ? t('audio.projectNameViewCarried', { cause })
    : t('audio.projectNameViewCarriedUnsaved', { cause, copyCause: t(writeFailureCauseKey(aCarried.copyCause)) })
}

/**
 * Всё, чего стор не умеет сам, — портами от страницы. Оба ОБЯЗАТЕЛЬНЫ: необязательный порт это
 * правило, которое новый вызывающий молча потеряет, а прогон при этом останется зелёным (та же
 * причина, по которой обязателен `watchChannelLiveness` у `useAudioFileSelection`).
 */
export interface ProjectNameCommitPorts {
  /**
   * ШТАТНАЯ точка выбора файла — `useAudioFileSelection().selectExternalPath`. Тип совпадает с ней
   * буква в букву нарочно: так на месте вызова нельзя подсунуть `audio.selectExternalPath` по
   * ошибке «сигнатуры же одинаковые» (F-0041).
   */
  readonly openPath: (aPath: string, aFileKind: AudioFileKind) => void
  /**
   * Довести до диска ВСЁ незаписанное — обычно `gtracks.flushPendingWritesBeforeExit()`.
   *
   * Это не предосторожность «на всякий случай», а условие правильности обеих операций. Копия
   * читает папку проекта С ДИСКА, а запись самого документа идёт своим дебаунсом в 250 мс
   * (write-through в use-gtrack-lanes) — незаписанная правка просто не попала бы в копию, и
   * владелец получил бы «сохранил как» без последней минуты работы. У переименования беда другая:
   * дописка журнала, поставленная в очередь до переезда, доехала бы до СТАРОГО пути и воссоздала бы
   * папку, которую сервер только что переименовал (F-0013).
   */
  readonly flushBeforeWrite: () => Promise<void>
}

export const useProjectNameStore = defineStore('project-name', () => {
  /** Живой запрос; `null` — формы нет. По нему страница и монтирует ProjectNameDialog. */
  const request = ref<ProjectNameRequest | null>(null)
  /** Ручка в работе: форма гасит кнопки, чтобы второй раз не позвали то же самое. */
  const busy = ref(false)
  /** Отказ ПОСЛЕДНЕЙ попытки — показывается в форме, пока владелец не изменит имя. */
  const failure = ref<ProjectNameFailureNotice | null>(null)
  /**
   * NP7.3 (NP-D26): папка, куда ляжет копия, если в поле набрано ТОЛЬКО имя. Открывается
   * `request.initialFolder`, меняется кнопкой выбора папки (`chooseFolder`). Живёт в сторе, а не в
   * форме, по той же причине, что и сам запрос: форма размонтируется на уходе со вкладки, а выбор
   * владельца терять при этом нельзя — и стор зовёт по ней ручку на подтверждении.
   */
  const folder = ref('')
  /**
   * Счётчик выборов папки кнопкой. Форма по нему убирает папку из поля: выбранное кнопкой главнее
   * набранного раньше. Счётчик, а не сама папка: выбор ТОЙ ЖЕ папки не меняет `folder`, а путь в
   * поле, оставшись, перебил бы выбор, который владелец только что сделал.
   */
  const folderPicks = ref(0)
  /**
   * NP7.16-fix (приёмка владельца 2026-10-02): папка формы ДО того, как владелец открыл обозреватель
   * кнопкой выбора папки. Пока обозреватель открыт ради выбора, папка формы СЛЕДУЕТ за ним вживую
   * (`chooseFolder` на каждый шаг — страница зовёт его по событию обозревателя), и если разговор с
   * обозревателем кончился БЕЗ выбора («Отмена», крестик, «Открыть файл» из меню), форма обязана
   * вернуться к тому, что было, — иначе прогулка по папкам молча переложила бы копию. `null` —
   * обозреватель сейчас не выбирает папку этой форме.
   */
  let folderBeforePick: string | null = null

  const project = useProject()

  /** Обещание живого запроса. Разрешается ровно один раз — «сделано», «отмена» или «не с чем». */
  let settle: ((aOutcome: ProjectNameOutcome) => void) | null = null

  /** Закрыть форму и разрешить обещание запроса. Единственное место, где разговор заканчивается. */
  function finish(aOutcome: ProjectNameOutcome): ProjectNameOutcome {
    const resolve = settle
    settle = null
    request.value = null
    failure.value = null
    folder.value = ''
    folderBeforePick = null
    busy.value = false
    resolve?.(aOutcome)

    return aOutcome
  }

  /**
   * ОТКРЫТЬ ФОРМУ. Единственный вход для обоих пунктов меню и для чужого диалога NP3.3.
   *
   * Обещание разрешается ТЕМ, ЧЕМ КОНЧИЛСЯ ВЕСЬ РАЗГОВОР, а не первой попыткой: отказ ручки его не
   * разрешает (форма остаётся открытой, владелец правит имя). Вызывающему, которому исход не нужен,
   * достаточно `void`.
   */
  function open(aMode: ProjectNameMode, aAfterCopy: ProjectNameAfterCopy): Promise<ProjectNameOutcome> {
    const info = project.currentProject.value
    if (info === null) {
      // Формы не открываем вовсе: «как назвать то, чего нет» — это не вопрос, а недоразумение.
      return Promise.resolve(finish({ kind: 'unavailable', reason: 'no-project' }))
    }

    // Прежний разговор закончен не своим ответом — но ЗАКОНЧЕН: обещание обязано разрешиться,
    // иначе вызывающий (NP3.3) ждал бы его вечно.
    if (settle !== null) finish({ kind: 'unavailable', reason: 'superseded' })

    const startup = useStartupProjectStore()
    const sourcePath = info.source.path
    // NP-D1: путь noname клиент знает ровно из одного места — из ответа `create-default`, который
    // стор старта (NP3.2) положил сюда. Признака «это noname» в `ProjectInfo` нет (проверено по
    // `SharedPasCore/ts/protocol.ts`), и выдумывать его на клиенте — вторая правда о том же файле.
    const defaultProjectPath = startup.defaultProjectPath
    const noname = isSameProjectPath(sourcePath, defaultProjectPath)
    const plan = planProjectNameAction(aMode, noname)
    const templatePath = plan.operation === 'copy'
      ? resolveCopyTemplatePath(defaultProjectPath, sourcePath)
      : sourcePath

    request.value = {
      mode: aMode,
      projectId: info.id,
      sourcePath,
      initialName: projectBaseName(sourcePath),
      plan,
      templatePath,
      initialFolder: projectDirectory(templatePath),
      noname,
      // NP-D27: передать можно только копию noname — ту, после которой есть что сбрасывать. Запрос
      // несёт ДЕЙСТВУЮЩИЙ ход, чтобы форма и `commit` читали одно и то же, а не пересчитывали.
      afterCopy: aAfterCopy === 'hand-over' && plan.operation === 'copy' && plan.resetNoname ? 'hand-over' : 'open-copy',
    }
    folder.value = request.value.initialFolder
    folderBeforePick = null
    failure.value = null
    busy.value = false

    return new Promise<ProjectNameOutcome>((aResolve) => {
      settle = aResolve
    })
  }

  /**
   * Пункт меню «Проект→Сохранить как…» И кнопка «Сохранить как» диалога NP3.3. Различает их
   * `aAfterCopy` (NP-D27): пункт меню зовёт без него — «работа продолжается в копии» (NP-D4); форма
   * «Новый» передаёт `'hand-over'` и продолжает сама.
   */
  const requestSaveAs = (aAfterCopy: ProjectNameAfterCopy = 'open-copy'): Promise<ProjectNameOutcome> =>
    open('save-as', aAfterCopy)

  /** Пункт меню «Проект→Переименовать…». У noname ведёт в ту же копию (NP-D5) — и открывает её:
   *  передавать после переименования некому. */
  const requestRename = (): Promise<ProjectNameOutcome> => open('rename', 'open-copy')

  function cancel(): void {
    if (settle === null && request.value === null) return
    finish({ kind: 'cancelled' })
  }

  /** Память «Отказ принадлежит значению, а не полю»: любая смена имени гасит прошлый отказ. */
  function clearFailure(): void {
    failure.value = null
  }

  /**
   * NP7.3 (NP-D26): папка, выбранная КНОПКОЙ в штатном обозревателе. Только у копии: переименование
   * переименовывает на месте (NP-D5), и папку ему сменить нечем — форма кнопку и не показывает, а
   * этот отказ страхует чужого вызывающего. Путь проходит те же правила, что и набранный в поле:
   * обозреватель отдаёт абсолютный путь, но стор не обязан на это полагаться.
   *
   * Возвращает, принят ли выбор. Отказ ручки при этом гаснет: он принадлежал прежнему ЗНАЧЕНИЮ
   * (память «Отказ принадлежит значению, а не полю»), а значение — куда ляжет копия — сменилось.
   */
  function chooseFolder(aDirectory: string): boolean {
    const pending = request.value
    if (pending === null || pending.plan.operation !== 'copy' || busy.value) return false

    const parsed = parseProjectDirectory(aDirectory)
    if (!parsed.ok) {
      console.warn('[project-name] выбранная папка не принята:', aDirectory, parsed.problem)
      return false
    }

    folder.value = parsed.directory
    folderPicks.value += 1
    failure.value = null

    return true
  }

  /**
   * NP7.16-fix: владелец открыл обозреватель кнопкой выбора папки — запомнить папку, к которой
   * вернуться, если выбора не будет. Повторное нажатие кнопки, пока выбор уже идёт, исходную
   * папку не перезаписывает: возвращаться надо к той, что была ДО всей прогулки.
   */
  function beginFolderPick(): void {
    const pending = request.value
    if (pending === null || pending.plan.operation !== 'copy') return
    if (folderBeforePick === null) folderBeforePick = folder.value
  }

  /**
   * NP7.16-fix: разговор с обозревателем кончился. `aChosen` — кончился выбором («Выбрать эту
   * папку»): папка формы — та, к которой он привёл. Иначе (отмена) — папка формы возвращается к той,
   * что была до кнопки, вместе со всеми живыми шагами обозревателя.
   */
  function endFolderPick(aChosen: boolean): void {
    const before = folderBeforePick
    folderBeforePick = null
    if (aChosen || before === null || request.value === null || busy.value) return
    folder.value = before
  }

  /**
   * ПОДТВЕРЖДЕНИЕ. Возвращает то, что случилось ИМЕННО СЕЙЧАС, — это не то же самое, чем
   * разрешится обещание запроса: отказ ручки возвращается вызывающему (он покажет плашку), но
   * разговор не заканчивает.
   */
  async function commit(aTypedName: string, aPorts: ProjectNameCommitPorts): Promise<ProjectNameOutcome> {
    const pending = request.value
    // `busy` сюда же: форма гасит кнопку на время ручки, но чужой вызывающий (NP3.3) этого не
    // видит, а второй `copy` тем же телом завёл бы вторую копию под тем же именем. Обе ветки
    // означают «просить сейчас нечего» — и отвечают одним и тем же «не с чем работать».
    if (pending === null || busy.value) {
      return { kind: 'unavailable', reason: 'no-project' }
    }

    // NP7.3: набранное — это имя ИЛИ (у копии) полный путь; папку без пути в поле даёт `folder`.
    const check = checkProjectTarget(aTypedName, folder.value, pending.plan.operation)
    if (!check.ok) {
      // Кнопка формы при негодном имени серая, поэтому сюда приходят только чужие вызывающие —
      // им отвечаем причиной, а не молчанием.
      return { kind: 'invalid-name', problem: check.problem, detail: check.detail }
    }

    // АДРЕСАТ СНЯТ ПРИ ОТКРЫТИИ, А ПАНЕЛЬ НЕ МОДАЛЬНА: пока владелец набирал имя, он мог открыть
    // другой файл. Позвать ручку со СТАРЫМ id значило бы переименовать (или скопировать) не тот
    // проект и увести редактор с того, что он смотрит сейчас.
    const info = project.currentProject.value
    if (info === null || info.id !== pending.projectId || !isSameProjectPath(info.source.path, pending.sourcePath)) {
      return finish({ kind: 'unavailable', reason: 'project-changed' })
    }

    const audio = useAudioStore()
    const newProjectDefaults = useNewProjectDefaultsStore()
    const { operation, resetNoname } = pending.plan

    busy.value = true
    failure.value = null

    // Флаш — СВОЕЙ попыткой: он и так лучшее-из-возможного (внутри гонка со сроком и `.catch`),
    // и объявлять его отказ отказом операции значило бы приписать ручке чужую беду.
    //
    // QF1 (F-0070, замечание критика 5) — ОДНО исключение: незаписанная правка. Копия читает ДИСК, и
    // правка, не легшая в файл (он занят другой программой, сервер не отвечает), в неё не попала бы;
    // редактор затем открыл бы копию — и правки не осталось бы ни в копии, ни в исходнике. То же у
    // переименования: открывается переименованный файл без неё. Молча этого делать нельзя: операция
    // отказывает с причиной, форма остаётся — владелец повторит, когда файл освободится.
    try {
      await aPorts.flushBeforeWrite()
    } catch (error) {
      if (isUnwrittenEditsError(error)) {
        const titleKey = operation === 'copy' ? 'audio.projectNameCopyFailed' : 'audio.projectNameRenameFailed'
        const notice: ProjectNameFailureNotice = {
          titleKey,
          reasonKey: error.writeCause === 'busy' ? 'audio.projectNameReasonUnwrittenBusy' : 'audio.projectNameReasonUnwritten',
          params: {},
        }
        console.info(`[project-name] ${operation} отложена: правки не записаны в исходный файл (${error.writeCause}):`, error.message)
        failure.value = notice
        busy.value = false
        return { kind: 'failed', notice }
      }
      console.warn('[project-name] запись перед операцией не завершилась штатно:', error)
    }

    // QF8 (замечание 7 критика) — та же гарантия для СЕКЦИЙ проекта (вид: раскладка дорожек,
    // приглушение, исключение из микса). Копия берёт секции исходника С ДИСКА: недописанная в неё не
    // попала бы, а её повтор лёг бы потом в исходник; у переименования — ушёл бы за проектом, но
    // операция тогда открыла бы его без неё. Флаш выше уже дописывал их (с бюджетом «занят»).
    //
    // QF13 (F-0084, решение координатора по QF-D9): отказывать — ТОЛЬКО при «занят»: такая запись,
    // вероятно, вот-вот ляжет, и совет «дождитесь» правдив. Прочие отказы (403 «только для чтения»,
    // 400) повтором не лечатся, и прежний отказ блокировал операцию навсегда — хотя «Сохранить как» в
    // другое место и есть выход из такого проекта. Тогда операция идёт, а недописанное уезжает туда,
    // где продолжается работа (writeUnwrittenSectionsTo ниже).
    const unsavedView = unwrittenProjectSectionsFailure(pending.projectId)
    if (unsavedView !== null && unsavedView.kind === 'busy') {
      const notice: ProjectNameFailureNotice = {
        titleKey: operation === 'copy' ? 'audio.projectNameCopyFailed' : 'audio.projectNameRenameFailed',
        reasonKey: 'audio.projectNameReasonUnsavedView',
        params: {},
      }
      console.info(`[project-name] ${operation} отложена: настройки вида проекта не записаны (${unsavedView.cause}):`, unsavedView.message)
      failure.value = notice
      busy.value = false
      return { kind: 'failed', notice }
    }

    let path: string
    let target: ProjectInfo
    try {
      // `targetPath` — АБСОЛЮТНЫЙ путь: папка — из поля или выбранная кнопкой (по умолчанию каталог
      // образца, NP-D1), имя — у владельца. `newName` — ИМЯ ФАЙЛА С РАСШИРЕНИЕМ: сервер его требует и
      // не дописывает (project-api.ts).
      const result = operation === 'copy'
        ? await projectApi.copyProject(pending.projectId, check.path)
        : await projectApi.renameProject(pending.projectId, check.fileName)
      path = result.path
      target = result.project
    } catch (error) {
      const apiFailure = describeProjectApiFailure(error)
      const notice = describeProjectNameFailure(apiFailure, operation)
      // Подпись — на языке интерфейса и без текста сервера (NP7.3); сам текст нужен тому, кто будет
      // разбирать отказ, и он остаётся здесь, а не в плашке владельца. `info`, а не `warn`: отказ —
      // штатный исход разговора (занятое имя), а предупреждение консоли — провал любого прогона
      // uitest (ворота VWG-D4, без списка исключений).
      console.info(`[project-name] отказ ручки ${operation} (${apiFailure.kind}):`, apiFailure.message)
      failure.value = notice
      busy.value = false

      return { kind: 'failed', notice }
    }

    // QF13 (F-0084): недописанное исходником — туда, где продолжается работа, СЕЙЧАС, до открытия: копия
    // (новый проект) получает значения, которые исходник не принял, а его серия гаснет; у переименования
    // серии уже переехали за проектом (project-api, 'renamed') и здесь только пишутся без паузы.
    // Изменения, ждавшие базы (F-0086), читают её у цели — у копии это секции исходника с диска.
    let viewCarried: ProjectNameViewCarried | null = null
    if (unsavedView !== null) {
      const moved = await writeUnwrittenSectionsTo(pending.projectId, target, path)
      if (moved.refused !== null) viewCarried = { cause: moved.refused.cause, copyCause: moved.failure?.cause ?? null }
    }

    // КЛИЕНТСКАЯ ПОЛОВИНА ПЕРЕИМЕНОВАНИЯ, и только его. Копия исходный документ не трогает: он
    // продолжает жить, его per-path состояние обязано остаться на своём пути (шапка
    // composables/per-path-storage.ts), и в «недавних» ему по-прежнему место.
    if (operation === 'rename') {
      // СТРОГО ДО открытия: `restoreOrDefault` в use-gtrack-lanes читает `loadAllStored()[path]`
      // СИНХРОННО на открытии, и ключ, перенесённый после, опоздал бы ровно на ту отрисовку, ради
      // которой переносится.
      renameStoredFileKeys(pending.sourcePath, path)
      audio.renameRecentFile(pending.sourcePath, path)
    }

    // Форма уходит ДО открытия: дальше работает уже другой документ, и висящая над ним форма со
    // старым именем — ложь. Обещание разрешится в самом конце, когда станет известен сброс noname.
    request.value = null
    failure.value = null
    busy.value = false

    // NP-D27: копия легла — дальше ведёт тот, кто просил передать (форма «Новый»). Ни открытия копии,
    // ни сброса здесь: редактор остаётся на noname, и вызывающий очищает его ТОЙ ЖЕ дорогой, что и
    // кнопка «Очистить» (сброс, вид заготовки, забыть журнал, перечитать). Сделай это стор здесь —
    // вышла бы вторая копия того хвоста, которую никто не сверяет с первой.
    if (pending.afterCopy === 'hand-over') return finish({ kind: 'copied', path })

    // editor-tabs ET3.2 (ET-D2): «Переименовать» и «Сохранить как» МЕНЯЮТ ПУТЬ ВКЛАДКИ — вкладка документа
    // остаётся на своём месте в полосе и дальше ведёт новый путь; открытие ниже её лишь активирует.
    // Без этого рядом с документом осталась бы вкладка старого пути (у переименования — несуществующего).
    audio.renameTab(pending.sourcePath, path, 'gnaural')

    try {
      aPorts.openPath(path, 'gnaural')
    } catch (error) {
      // Операция СОСТОЯЛАСЬ — на диске новый документ; не открылся он уже своей бедой. Выдавать её
      // за отказ ручки нельзя: искали бы не там (та же оговорка в сторе старта NP3.2).
      console.warn('[project-name] новый путь не открылся:', error)
    }

    // NP-D4: «для noname дополнительно `reset-default`». ПОСЛЕ открытия копии, а не до: пока
    // редактор смотрит на noname, подмена его файла заготовкой прилетела бы правкой ИЗВНЕ (шаг
    // журнала `external`), а папку журнала сброс в этот самый момент сносит.
    //
    // NP7.15 (NP-D44, выбор владельца «Сбрасывать и раскладку»): сбрасывается noname ЦЕЛИКОМ — файл
    // И раскладка графиков, как у «Очистить» (NP-D30), и той же функцией, что у неё
    // (`resetNonameWithView`). Вид — исполнением «в хранилища»: на экране уже КОПИЯ, и ни наложить на
    // неё заготовку, ни поставить метку, которую снимет перестройка копии, нельзя. Иначе следующее
    // открытие noname (и после перезапуска, где `created: false`) подняло бы прежнюю раскладку.
    let nonameReset = false
    let resetFailure: ProjectApiFailure | null = null
    if (resetNoname) {
      try {
        // QF12: `resetNoname` — только у копии САМОГО noname, его путь и есть исходник (на случай без ответа).
        await resetNonameWithView(newProjectDefaults.defaults, 'stored', pending.sourcePath)
        nonameReset = true
      } catch (error) {
        // Копия уже состоялась — это НЕ отказ операции: владелец получил, что просил, а noname
        // остался со старым содержимым. Говорим об этом отдельной подписью, не отменяя успеха.
        resetFailure = describeProjectApiFailure(error)
      }
    }

    // QF13 (F-0084): сказать, что исходник остался без настроек вида, есть смысл, только если он живёт
    // дальше: у копии — да, а сброшенный noname их и так лишился (заготовка). У переименования проект тот
    // же: значения при нём (не легли сейчас — их серия продолжается со своей плашкой).
    const tell = operation === 'copy' && viewCarried !== null && !nonameReset ? { viewCarried } : {}
    return finish({ kind: 'done', operation, path, nonameReset, resetFailure, ...tell })
  }

  return {
    request,
    busy,
    failure,
    folder,
    folderPicks,
    requestSaveAs,
    requestRename,
    commit,
    cancel,
    clearFailure,
    chooseFolder,
    beginFolderPick,
    endFolderPick,
  }
})

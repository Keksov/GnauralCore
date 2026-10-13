// new-project NP3.3 (NP-D3) — «ПРОЕКТ→НОВЫЙ»: ЗАПРОС, ХОД, ИСХОД.
//
// ЧТО ЭТО. Одна точка, через которую проходит пункт меню «Новый» и три кнопки его диалога
// («Очистить», «Сохранить как», «Отмена»). Наружу смотрят четыре имени: `start()`, `clear()`,
// `saveAs()` и `cancel()`.
//
// ПОЧЕМУ СТОР, А НЕ КОМПОЗАБЛ ФОРМЫ — та же причина, что у `stores/project-name.ts` (NP3.4):
// запрос переживает форму (панель @panel размонтируется на уходе со вкладки «Аудио», вкладки хоста
// живут без `<keep-alive>`), а Pinia даёт замку свежее состояние на каждый тест.
//
// ЧЕГО ЗДЕСЬ НЕТ НАРОЧНО:
//  * ПАНЕЛИ. Стор не знает ни `PanelWindow`, ни `usePanelWindowState`: они приходят через алиас
//    `@panel`, который в `bun test` не резолвится, и один такой импорт унёс бы весь замок.
//  * `audio.selectExternalPath`. Открытие идёт ШТАТНОЙ точкой (`useAudioFileSelection`) и приходит
//    сюда портом — запрет прямого вызова записан в шапке `composables/use-audio-file-selection.ts`
//    (F-0041).
//  * СВОЕЙ КОПИИ «СОХРАНИТЬ КАК». Кнопка диалога зовёт `useProjectNameStore().requestSaveAs()` —
//    ту самую точку входа, которую NP3.4 завёл ради этого шага, — с ходом `'hand-over'` (NP7.4,
//    NP-D27: «Проект → Новый → „Сохранить как“: после копии открывается чистый noname»). Копию
//    делает форма имени; открывать её и сбрасывать noname она в этом ходе НЕ берётся, а отдаёт
//    разговор сюда, и дальше идёт ТОТ ЖЕ ход, что у кнопки «Очистить» (`resetNonameAndReopen`).
//    Итог для владельца: «Сохранить как» из «Нового» = копия + «Очистить».
//  * СВОЕЙ КОПИИ ШЕСТИ УМОЛЧАНИЙ. Тело `reset-default` собирается из стора Настроек NP3.1 —
//    единственного их источника (NP-D16).
//
// ПОЧЕМУ ОТКАЗ «ОЧИСТИТЬ» НЕ ЗАКРЫВАЕТ ФОРМУ. У владельца в этот момент на руках ВТОРОЙ законный
// выход — «Сохранить как». Закрыв форму, мы заставили бы его звать пункт меню заново, чтобы
// увидеть те же три кнопки; поэтому отказ садится в `failure`, показывается В ФОРМЕ, а обещание
// запроса не разрешается: разговор не кончился.
import { ref } from 'vue'
import { defineStore } from 'pinia'

import type { AudioFileKind } from '../protocol'
import { describeProjectApiFailure, type ProjectApiFailure } from '../project-api'
import { useProject } from '../composables/use-project'
import { resetNonameWithView } from '../composables/noname-view-template'
import { planProjectNewAction } from '../composables/project-new-rules'
import { nonameTemplateSignature } from '../composables/noname-template'
import { useNewProjectDefaultsStore } from './new-project-defaults'
import { useAudioStore } from './audio'
import { useProjectNameStore, type ProjectNameOutcome } from './project-name'
import { useStartupProjectStore } from './startup-project'

/** Живой запрос: форма есть ровно тогда, когда он не null. */
export interface ProjectNewRequest {
  /** Путь noname — тот, который сервер назвал в этом запуске. Форма показывает его владельцу. */
  readonly nonamePath: string
  /** Сколько шагов журнала стоит за словом «непуст» — форма называет число, а не просто пугает. */
  readonly journalStepCount: number
  /** Вторая половина критерия NP-D3 сказала «содержимое отличается от заготовки». Отдельной строкой
   *  «журнала нет, но файл не тот» форма говорит это ТОЛЬКО при нуле шагов — правило показа
   *  `projectNewDialogLines` (находка приёмки NP7.1: при шагах строка спорила со счётом). */
  readonly contentDiffers: boolean
}

export type ProjectNewOutcome =
  /** Текущий документ был не noname — переключились на noname без вопросов (NP-D3). */
  | { readonly kind: 'switched'; readonly path: string }
  /** Уже в пустом noname: новый проект открыт, делать нечего. Это и есть «без вопросов». */
  | { readonly kind: 'already-fresh'; readonly path: string }
  /** «Очистить» состоялось: файл вернулся к заготовке, папка проекта (с журналом) снесена. */
  | { readonly kind: 'cleared'; readonly path: string }
  /** Ушли в «Сохранить как», а копии не вышло (отмена, «не с чем работать») — или вышла обычная
   *  (текущий документ оказался не noname). Исход — тот, которым кончился разговор ФОРМЫ ИМЕНИ. */
  | { readonly kind: 'saved-as'; readonly outcome: ProjectNameOutcome }
  /** NP-D27: копия легла на диск (`copyPath`), noname очищен и открыт чистым (`path`). */
  | { readonly kind: 'copied-and-cleared'; readonly copyPath: string; readonly path: string }
  /** NP-D27: копия легла, а «Очистить» после неё отказало — открыт прежний noname, копия цела. */
  | { readonly kind: 'copied-clear-failed'; readonly copyPath: string; readonly failure: ProjectApiFailure }
  | { readonly kind: 'cancelled' }
  /** Поверх пришёл новый вызов пункта меню — прежний разговор закончен не своим ответом. */
  | { readonly kind: 'superseded' }
  /** Сервер не сказал, где лежит noname: переключаться некуда и сравнивать не с чем. */
  | { readonly kind: 'unknown-noname' }
  /** Ручка `reset-default` отказала. Форма при этом ОСТАЁТСЯ: «Сохранить как» никуда не делось. */
  | { readonly kind: 'clear-failed'; readonly failure: ProjectApiFailure }
  /** Просить сейчас нечего: формы нет или её кнопка уже нажата. */
  | { readonly kind: 'unavailable' }

/**
 * Всё, чего стор не умеет сам, — портами от страницы. Все ОБЯЗАТЕЛЬНЫ: необязательный порт это
 * правило, которое новый вызывающий молча потеряет, а прогон при этом останется зелёным.
 */
export interface ProjectNewPorts {
  /** Сколько шагов журнала у текущего документа — `use-gtrack-lanes().undoSteps.value.length`. */
  readonly journalStepCount: () => number
  /**
   * Подпись содержимого ТЕКУЩЕГО расписания — `model.currentSignature`; `null`, пока модели нет.
   *
   * Портом, а не своим чтением модели: `useSharedGtrackLanes()` — композабл страницы, и стор о нём
   * не знает по тому же устройству, по которому не знает о панелях. Сравнивается она с подписью
   * ЗАГОТОВКИ, которую стор считает сам (`nonameTemplateSignature` — единственное её описание).
   */
  readonly contentSignature: () => string | null
  /**
   * ШТАТНАЯ точка выбора файла — `useAudioFileSelection().selectExternalPath`. Тип совпадает с ней
   * буква в букву нарочно: так на месте вызова нельзя подсунуть `audio.selectExternalPath` по
   * ошибке «сигнатуры же одинаковые» (F-0041).
   */
  readonly openPath: (aPath: string, aFileKind: AudioFileKind) => void
  /**
   * ПЕРЕЧИТАТЬ ТЕКУЩИЙ ФАЙЛ. Отдельный порт, а не второй вызов `openPath`, и причина измеримая:
   * после «Очистить» путь документа НЕ МЕНЯЕТСЯ, а `audio.loadGnauralSchedule` на известном пути
   * без `force` возвращается из кэша (stores/audio.ts) — редактор остался бы показывать
   * содержимое, которого на диске уже нет. NP-D3 требует «переоткрыть», и переоткрытие
   * неменяющегося пути — это именно принудительное перечитывание.
   */
  readonly reloadSchedule: (aPath: string) => void
  /**
   * Довести до диска ВСЁ незаписанное — обычно `gtracks.flushPendingWritesBeforeExit()`.
   *
   * Перед «Очистить» это НЕ забота о данных (их и так сейчас сотрут), а условие правильности:
   * дописка журнала, поставленная в очередь до сноса папки, доехала бы ПОСЛЕ него и воссоздала бы
   * папку, которую сервер только что удалил (F-0013). Побочно флаш снимает `dirty`, а значит
   * отложенная запись файла (write-through, дебаунс 250 мс) не перезапишет свежую заготовку.
   */
  readonly flushBeforeWrite: () => Promise<void>
  /**
   * Забыть журнал, которого больше нет, — `gtracks.forgetJournalAfterProjectDelete()`.
   *
   * `reset-default` сносит папку проекта вместе с логом. Полагаться на то, что перестройка модели
   * очистит историю сама, нельзя: если владелец отменил все свои правки, содержимое файла УЖЕ
   * равно заготовке, перестройка увидит ту же подпись и историю СОХРАНИТ («buildModel: skip — dump
   * equals the model BASE»). Тогда в панели остались бы шаги, за которыми на сервере ничего нет, а
   * следующая правка ушла бы в удалённую цепочку — ровно беда F-0013.
   */
  readonly forgetJournal: () => void
}

export const useProjectNewStore = defineStore('project-new', () => {
  /** Живой запрос; `null` — формы нет. По нему страница и монтирует ProjectNewDialog. */
  const request = ref<ProjectNewRequest | null>(null)
  /** Ручка в работе: форма гасит кнопки, чтобы второй раз не позвали то же самое. */
  const busy = ref(false)
  /** Отказ последней попытки «Очистить» — показывается в форме. */
  const failure = ref<ProjectApiFailure | null>(null)

  const project = useProject()

  /** Обещание живого запроса. Разрешается ровно один раз. */
  let settle: ((aOutcome: ProjectNewOutcome) => void) | null = null

  /** Закрыть форму и разрешить обещание. Единственное место, где разговор заканчивается. */
  function finish(aOutcome: ProjectNewOutcome): ProjectNewOutcome {
    const resolve = settle
    settle = null
    request.value = null
    failure.value = null
    busy.value = false
    resolve?.(aOutcome)

    return aOutcome
  }

  /**
   * ПУНКТ МЕНЮ «ПРОЕКТ→НОВЫЙ». Решение целиком принимает чистая функция
   * (`composables/project-new-rules.planProjectNewAction`) — здесь только исполнение.
   *
   * Обещание разрешается ТЕМ, ЧЕМ КОНЧИЛСЯ ВЕСЬ РАЗГОВОР: три из четырёх веток кончаются сразу,
   * четвёртая («спросить») — кнопкой формы.
   */
  function start(aPorts: ProjectNewPorts): Promise<ProjectNewOutcome> {
    // Прежний разговор закончен не своим ответом — но ЗАКОНЧЕН: обещание обязано разрешиться,
    // иначе вызывающий ждал бы его вечно.
    if (settle !== null) finish({ kind: 'superseded' })

    const plan = planProjectNewAction({
      // Тот же источник, по которому NP3.4 опознаёт noname: путь ПРОЕКТА текущего документа.
      currentPath: project.currentProject.value?.source.path ?? null,
      defaultProjectPath: useStartupProjectStore().defaultProjectPath,
      evidence: {
        journalStepCount: aPorts.journalStepCount(),
        contentSignature: aPorts.contentSignature(),
        // Заготовка — ВСЕГДА из текущих умолчаний Настроек (NP-D16): второго их источника нет, а
        // сравнение с вчерашними значило бы сравнивать с заготовкой, которой больше не существует.
        templateSignature: nonameTemplateSignature({ ...useNewProjectDefaultsStore().defaults }),
      },
    })

    switch (plan.kind) {
      case 'unknown-noname':
        return Promise.resolve(finish({ kind: 'unknown-noname' }))
      case 'already-fresh':
        // НИЧЕГО НЕ ДЕЛАЕМ НАРОЧНО. Сбросить «на всякий случай» значило бы снести пустую папку
        // журнала и переоткрыть файл ради нулевого результата; спросить — задать вопрос о данных,
        // которых нет. Вызывающий скажет об этом человеку — молчащий пункт меню неотличим от
        // сломанного.
        return Promise.resolve(finish({ kind: 'already-fresh', path: plan.nonamePath }))
      case 'switch':
        // NP-D13/п.13: без вопросов. Флаша здесь НЕТ намеренно: это обычная смена файла, такая же,
        // как выбор из «недавних», и заводить для одного маршрута гарантию, которой нет у
        // остальных, — тот самый расходящийся адаптер. Незаписанное доводит write-through и
        // `pagehide`, как на любом другом переключении.
        aPorts.openPath(plan.nonamePath, 'gnaural')
        return Promise.resolve(finish({ kind: 'switched', path: plan.nonamePath }))
      case 'ask':
        request.value = {
          nonamePath: plan.nonamePath,
          journalStepCount: plan.journalStepCount,
          contentDiffers: plan.contentDiffers,
        }
        failure.value = null
        busy.value = false
        return new Promise<ProjectNewOutcome>((aResolve) => {
          settle = aResolve
        })
    }
  }

  /**
   * «ОЧИСТИТЬ» (NP-D3): `POST /api/projects/reset-default` — папка проекта сносится вместе с
   * журналом, файл переписывается заготовкой, путь и id остаются прежними.
   *
   * Возвращает то, что случилось ИМЕННО СЕЙЧАС: отказ ручки возвращается вызывающему (он покажет
   * плашку), но разговор не заканчивает.
   */
  async function clear(aPorts: ProjectNewPorts): Promise<ProjectNewOutcome> {
    const pending = request.value
    // `busy` сюда же: форма гасит кнопку на время ручки, но второй вызов тем же телом снёс бы
    // папку дважды. Обе ветки означают «просить сейчас нечего».
    if (pending === null || busy.value) return { kind: 'unavailable' }

    busy.value = true
    failure.value = null

    const result = await resetNonameAndReopen(aPorts)
    if (!result.ok) {
      failure.value = result.failure
      busy.value = false

      return { kind: 'clear-failed', failure: result.failure }
    }

    return finish({ kind: 'cleared', path: result.path })
  }

  /**
   * ХОД «ОЧИСТИТЬ» ЦЕЛИКОМ — от флаша до перечитывания. Один на ДВА входа: кнопку «Очистить» и
   * хвост «Сохранить как» из этой формы (NP7.4, NP-D27: после копии открывается чистый noname). Два
   * хвоста, написанные дважды, — ровно та пара, что расходится молча (память «Adapter must replicate
   * guarantees»): порядок «забыть журнал, потом перечитать», вид заготовки, флаш ДО сноса папки.
   *
   * Отказ ручки возвращается как есть: что с ним делать (оставить форму или сказать плашкой), решает
   * вход, а не ход.
   */
  async function resetNonameAndReopen(
    aPorts: ProjectNewPorts,
  ): Promise<{ readonly ok: true; readonly path: string } | { readonly ok: false; readonly failure: ProjectApiFailure }> {
    const newProjectDefaults = useNewProjectDefaultsStore()

    // Флаш — СВОЕЙ попыткой: он и так лучшее-из-возможного, и объявлять его отказ отказом
    // операции значило бы приписать ручке чужую беду.
    try {
      await aPorts.flushBeforeWrite()
    } catch (error) {
      console.warn('[project-new] запись перед очисткой не завершилась штатно:', error)
    }

    // NP5.4/NP5.6 (NP-D9): файл переписывается заготовкой, а папка проекта сносится вместе с её
    // секциями — значит у ВИДА этого документа нет ни своего значения, ни того, кто о нём
    // расскажет. Вид заготовки (дорожка голоса base+beat; волна свёрнута, спектр открыт) ставится
    // тем же ходом, что и сброс, — «на экран»: путь документа при «Очистить» НЕ МЕНЯЕТСЯ,
    // наблюдатель смены файла не сработает, и без этого экран остался бы с прежним видом, а следующее
    // открытие засеяло бы в секции вчерашнюю работу — раскладку дорожек из per-path записи
    // localStorage и ГЛОБАЛЬНОЕ предпочтение владельца по общим блокам (обе ветки миграции).
    //
    // Общий ключ localStorage общих блоков при этом не трогается: их раскладка принадлежит ЭТОМУ
    // проекту и не имеет права стать умолчанием для остальных файлов владельца. У дорожек общего
    // ключа нет вовсе — их запись ключуется путём, и чужие документы ей недоступны по устройству.
    //
    // NP7.15 (NP-D44): сброс и вид — ОДНОЙ функцией (`resetNonameWithView`), общей с «Сохранить
    // как…» пункта меню; там noname не на экране, и вид уходит в его хранилища.
    let path: string
    try {
      // QF12: путь noname — на случай, когда сервер не ответит: его недописанное тогда выбрасывается.
      path = await resetNonameWithView(newProjectDefaults.defaults, 'on-screen', request.value?.nonamePath)
    } catch (error) {
      return { ok: false, failure: describeProjectApiFailure(error) }
    }

    // ПОРЯДОК: сначала забыть журнал, потом перечитать файл. Наоборот было бы окном, в котором
    // модель уже перестроилась на заготовку, а зеркало серверного лога всё ещё указывает на
    // коммиты снесённой папки.
    aPorts.forgetJournal()

    // Форма уходит ДО перечитывания: дальше на экране уже другое содержимое, и висящий над ним
    // вопрос «что сделать с данными» — ложь.
    request.value = null
    failure.value = null
    busy.value = false

    aPorts.reloadSchedule(path)

    return { ok: true, path }
  }

  /**
   * «СОХРАНИТЬ КАК» (NP-D3 → NP-D4, уточнено NP-D27). Зовёт точку входа NP3.4 с ходом `'hand-over'`:
   * форма имени делает КОПИЮ и отдаёт разговор сюда, не открывая копию и не сбрасывая noname.
   * Дальше — тот же ход, что у кнопки «Очистить» (`resetNonameAndReopen`): владелец нажимал «Новый» и
   * ждёт новый проект (обоснование NP-D27), а копия его работы остаётся на диске.
   *
   * Своя форма уходит ДО открытия формы имени: два окна об одном и том же — это вопрос поверх
   * вопроса, и «Отмена» в них означала бы разное.
   *
   * Исход копии говорит ВЫЗЫВАЮЩИЙ (плашка страницы по возврату отсюда): обработчик формы имени про
   * `copied` молчит — «работа продолжается в копии» здесь была бы неправдой.
   */
  async function saveAs(aPorts: ProjectNewPorts): Promise<ProjectNewOutcome> {
    if (request.value === null || busy.value) return { kind: 'unavailable' }

    request.value = null
    failure.value = null
    busy.value = false

    // Обещание NP3.4 разрешается КОНЦОМ ВСЕГО разговора формы имени: отказ ручки его не разрешает
    // (форма остаётся открытой), поэтому ждать здесь безопасно — и отклонено оно не бывает.
    const outcome = await useProjectNameStore().requestSaveAs('hand-over')
    // Копии нет (отмена, «не с чем работать») или она обычная (форма имени не признала noname и
    // открыла копию сама) — очищать нечего и незачем.
    if (outcome.kind !== 'copied') return finish({ kind: 'saved-as', outcome })

    // Вторая «Очистить» поверх этого хода снесла бы папку дважды — та же защита, что у кнопки.
    busy.value = true
    const result = await resetNonameAndReopen(aPorts)

    // NP7.15 (NP-D45, выбор владельца «Добавлять»): копию — в «Недавние», хотя открыта не она:
    // владелец сохранил работу и захочет к ней вернуться, а noname и так открыт. ПОСЛЕ перечитывания:
    // оно открывает noname штатной точкой, а та записывает его в начало списка; копия встаёт перед
    // ним — первой, как самое свежее решение владельца. При отказе очистки копия всё равно на диске,
    // и вернуться к ней нужно так же.
    useAudioStore().rememberRecentFile(outcome.path)

    return finish(result.ok
      ? { kind: 'copied-and-cleared', copyPath: outcome.path, path: result.path }
      : { kind: 'copied-clear-failed', copyPath: outcome.path, failure: result.failure })
  }

  function cancel(): void {
    if (settle === null && request.value === null) return
    finish({ kind: 'cancelled' })
  }

  /** Память «Отказ принадлежит значению, а не полю»: повторная попытка гасит прошлый отказ. */
  function clearFailure(): void {
    failure.value = null
  }

  return {
    request,
    busy,
    failure,
    start,
    clear,
    saveAs,
    cancel,
    clearFailure,
  }
})

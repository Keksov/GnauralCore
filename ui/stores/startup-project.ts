// new-project NP3.2 (NP-D2) — ЗАПУСК ПРОГРАММЫ ОТКРЫВАЕТ noname.
//
// ЧТО ДЕЛАЕТ. Один раз за запуск программы просит у сервера проект по умолчанию
// (`POST /api/projects/create-default`, NP2.1) и отдаёт его путь наружу — ШТАТНОЙ точке выбора
// файла. Сам `audio.selectExternalPath` отсюда не зовётся НИКОГДА: правило «выбор файла
// останавливает живую сессию» записано в `composables/use-audio-file-selection.ts`, вебсокет стору
// недоступен по устройству, и вызов в обход общей точки вернул бы дефект F-0041 ровно тем способом,
// каким он появился (шапка того файла говорит это прямым текстом). Поэтому открытие приходит
// КОЛЛБЭКОМ от страницы, у которой композабл есть.
//
// ПОЧЕМУ СТОР, А НЕ КОМПОЗАБЛ СТРАНИЦЫ. Признак «запуск программы» обязан пережить размонтирование
// AudioPage (вкладки хоста рендерятся без `<keep-alive>` — разбор в
// `composables/startup-default-project.ts`), а модульный синглтон вместо стора протёк бы между
// тестами: свежая Pinia даёт свежее состояние, свежий модуль — нет.
//
// SF20 НЕ ОТМЕНЁН И НЕ ОБОЙДЁН. Восстановления ПОСЛЕДНЕГО файла здесь нет ни в каком виде: сервер
// отвечает всегда одним и тем же путём `<userDataRoot>/documents/noname.gnaural` (NP-D1), и открыт
// будет он, а не то, что владелец смотрел вчера. Ровно это и требует вторая половина verify шага.
//
// ОТКАЗ НЕ РВЁТ ИНИЦИАЛИЗАЦИЮ. Ручка новая, и сервер прошлой сборки отвечает на неё 404 «API route
// not found» — память «Новая ручка ломает mounted» (голый `.json()` на новой ручке однажды унёс
// весь `mounted`, и владелец увидел это как «не работает мышка»). Здесь наружу не летит НИЧЕГО:
// действие возвращает исход, а вид отказа разбирает `describeProjectApiFailure` (NP2.4).
import { effectScope, ref, watch } from 'vue'
import { defineStore } from 'pinia'

import type { AudioFileKind } from '../protocol'
import { describeProjectApiFailure, projectApi, type ProjectApiFailure } from '../project-api'
import {
  decideEditorVacancy,
  decideStartupDefaultProject,
  type StartupDefaultProjectDecision,
  type StartupDefaultProjectSettledDecision,
  type StartupDefaultProjectSkipReason,
} from '../composables/startup-default-project'
import { applyNonameViewTemplate, storeNonameViewTemplate } from '../composables/noname-view-template'
import type { StartupFailureStage } from '../composables/startup-failure-notice'
import {
  WRITE_BUSY_NOTICE_AFTER_MS,
  describeWriteFailure,
  realWriteRetryClock,
  writeRetryDelayMs,
  type WriteRetryClock,
} from '../composables/write-retry'
import { useAudioStore } from './audio'
import { useNewProjectDefaultsStore } from './new-project-defaults'

export interface StartupDefaultProjectOptions {
  /**
   * ШТАТНАЯ точка выбора файла — `useAudioFileSelection().selectExternalPath`. Тип совпадает с ней
   * буква в букву нарочно: так на месте вызова нельзя подсунуть `audio.selectExternalPath` по
   * ошибке «сигнатуры же одинаковые» — читатель видит имя параметра и комментарий выше.
   */
  readonly openPath: (aPath: string, aFileKind: AudioFileKind) => void
}

export type StartupDefaultProjectOutcome =
  | { readonly kind: 'opened'; readonly path: string; readonly created: boolean }
  | { readonly kind: 'skipped'; readonly reason: StartupDefaultProjectSkipReason }
  /** `stage` (QF9): отказ ручки (`request`) и поломка открытия (`open`) — разные беды, и сообщение
   *  старта (composables/startup-failure-notice.ts) не имеет права выдать вторую за сбой сервера. */
  | { readonly kind: 'failed'; readonly failure: ProjectApiFailure; readonly stage: StartupFailureStage }

/** `idle` — попытки ещё не было; `waiting` — попытка ждёт снимка движка (SLS-D2); `skipped` — был
 *  возврат на вкладку или занятый редактор. */
export type StartupProjectState = 'idle' | 'waiting' | 'opening' | 'opened' | 'skipped' | 'failed'

/**
 * SLS-D2/SLS-D3 (F-0091): ДОЖДАТЬСЯ решения, которое можно исполнить. Без таймаута: ожидание
 * кончается, когда сменится вход — придёт снимок движка (сервер шлёт его на каждом подключении) или
 * владелец выберет файл (`selection-taken`). Таймаут вернул бы ту же ошибку при медленном сервере.
 *
 * ОТДЕЛЬНЫЙ (detached) effectScope — не украшение. Действие зовут из `setup` AudioPage, и `watch`,
 * созданный там напрямую, принадлежал бы СТРАНИЦЕ: уход на другую вкладку остановил бы его, и старт
 * повис бы навсегда, хотя признак попытки уже взведён. Ожидание принадлежит запуску программы, а не
 * монтированию страницы.
 */
function settledDecision(
  aRead: () => StartupDefaultProjectDecision,
): Promise<StartupDefaultProjectSettledDecision> {
  const now = aRead()
  if (now.kind !== 'wait') return Promise.resolve(now)

  return new Promise((aResolve) => {
    const scope = effectScope(true)
    scope.run(() => {
      watch(aRead, (aDecision) => {
        if (aDecision.kind === 'wait') return
        scope.stop()
        aResolve(aDecision)
      })
    })
  })
}

/** QF13: часы паузы повтора create-default по «занят». Замок ставит свои. */
let startupBusyRetryClock: WriteRetryClock = realWriteRetryClock

/** Только для тестов: свои часы паузы повтора старта. Возвращает возврат прежних. */
export function setStartupBusyRetryClockForTests(aClock: WriteRetryClock): () => void {
  const parked = startupBusyRetryClock
  startupBusyRetryClock = aClock
  return () => {
    startupBusyRetryClock = parked
  }
}

/**
 * QF13 (nit 6 критика QF13, решение координатора): create-default отвечает «занят» не только когда
 * держат сам noname (409 «held by another process»), но и, с QF13 (F-0087), когда при поиске его
 * проекта занят файл ДРУГОГО проекта (503 «held by another process (EBUSY)»). Это определённый отказ,
 * а не неизвестный исход (QF12: без ответа повтор запрещён — тот приходит не сюда): сервер ничего не
 * записал, повтор безопасен. Повтор — по правилу QF1, в его МОЛЧАЛИВОЙ части (250 → 500 → 1000 мс, пока
 * правило не велело бы сказать): держатель, переживший её, — уже программа, и о нём говорит сообщение
 * старта (у старта нет плашки «повторяю», а висеть без слова он не имеет права).
 */
async function createDefaultProjectRetryingBusy(aDefaults: Parameters<typeof projectApi.createDefaultProject>[0]) {
  const clock = startupBusyRetryClock
  const since = clock.now()
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await projectApi.createDefaultProject(aDefaults)
    } catch (error) {
      const pause = writeRetryDelayMs('busy', attempt)
      if (describeWriteFailure(error).kind !== 'busy' || clock.now() - since + pause > WRITE_BUSY_NOTICE_AFTER_MS) throw error
      console.warn(`[startup-project] проект по умолчанию: занят — повтор через ${pause} мс (попытка ${attempt})`)
      await new Promise<void>((aResolve) => {
        clock.setTimeout(aResolve, pause)
      })
    }
  }
}

export const useStartupProjectStore = defineStore('startup-project', () => {
  const state = ref<StartupProjectState>('idle')
  const failure = ref<ProjectApiFailure | null>(null)
  /** Путь noname, который сервер назвал В ЭТОМ запуске. Не второй источник правды: источник —
   *  сервер (NP-D1), здесь лежит его последний ответ, чтобы NP3.3/NP3.4 не спрашивали заново. */
  const defaultProjectPath = ref<string | null>(null)

  /**
   * ПРИЗНАК ЗАПУСКА. Обычная переменная замыкания, а не `ref`: её не показывают, на неё не
   * подписываются, и реактивность дала бы ложное обещание, что кто-то имеет право её читать.
   * Взводится ДО первого `await` — иначе два синхронных вызова подряд (двойное монтирование)
   * успели бы проскочить оба.
   */
  let startupAttempted = false

  /**
   * Позвать РОВНО ОДИН РАЗ за запуск программы. Повторные вызовы (каждое монтирование AudioPage)
   * дёшевы и ничего не делают. Не бросает никогда — ни при отказе ручки, ни при поломке открытия.
   */
  async function openDefaultProjectAtStartup(
    aOptions: StartupDefaultProjectOptions,
  ): Promise<StartupDefaultProjectOutcome> {
    // Оба стора берутся ДО единственного `await`: после него активной Pinia может уже не быть
    // (страница ушла), а сами объекты — живые прокси, и свежие значения читаются через них.
    const audio = useAudioStore()
    // ЕДИНСТВЕННЫЙ источник умолчаний — стор Настроек NP3.1. Своих значений здесь нет и быть не
    // может: вторая копия шести чисел и есть то расхождение, ради которого написано NP-D16.
    const newProjectDefaults = useNewProjectDefaultsStore()

    // SLS-D2 (F-0091): обе сверки читают ОДИН вход, и в нём — знает ли окно состояние движка.
    const readVacancy = (): StartupDefaultProjectDecision =>
      decideEditorVacancy({
        selectedPath: audio.selectedPath,
        playbackBusy: audio.canStop,
        engineStateKnown: audio.engineStateKnown,
      })

    const decision = decideStartupDefaultProject({
      startupAttempted,
      selectedPath: audio.selectedPath,
      playbackBusy: audio.canStop,
      engineStateKnown: audio.engineStateKnown,
    })
    if (decision.kind === 'skip') {
      // Состояние трогаем только если попытка вообще была нашей: иначе возврат на вкладку стирал бы
      // `opened`/`failed` предыдущего старта, и по стору нельзя было бы узнать, чем кончился запуск.
      if (!startupAttempted) state.value = 'skipped'

      return { kind: 'skipped', reason: decision.reason }
    }

    // Признак — ДО ожидания: возврат на вкладку, пока ждём снимка, — это уже не старт.
    startupAttempted = true

    // SLS-D2: ПЕРВАЯ СВЕРКА ждёт снимка движка. Решение «свободно» до него было бы догадкой — ровно
    // она открывала noname поверх играющей сессии (F-0091).
    if (decision.kind === 'wait') {
      state.value = 'waiting'
      const settled = await settledDecision(readVacancy)
      if (settled.kind === 'skip') {
        state.value = 'skipped'

        return { kind: 'skipped', reason: settled.reason }
      }
    }

    state.value = 'opening'
    failure.value = null

    // QF10 (F-0076): снимок умолчаний — ОДИН объект на запрос и на вид заготовки ниже. Голоса
    // заготовки, чью раскладку пишет `applyNonameViewTemplate`, обязаны быть голосами ТОГО файла,
    // который сервер написал по этому телу, а не по значениям, успевшим поменяться за `await`.
    const sentDefaults = { ...newProjectDefaults.defaults }
    let result
    try {
      // Умолчания уходят В ТЕЛЕ этого же запроса — сервер запоминает их прямо здесь
      // (server.ts: «умолчания запоминаются ЗДЕСЬ»). Поэтому ждать отдельной отправки NP3.1
      // (`PUT /api/new-project-defaults`) не надо и НЕЛЬЗЯ: это было бы второе условие на один факт.
      result = await createDefaultProjectRetryingBusy(sentDefaults)
    } catch (error) {
      const parsed = describeProjectApiFailure(error)
      failure.value = parsed
      state.value = 'failed'
      console.warn('[startup-project] проект по умолчанию не получен:', parsed.message)

      return { kind: 'failed', failure: parsed, stage: 'request' }
    }

    defaultProjectPath.value = result.path

    // ВТОРАЯ СВЕРКА, И ОНА НЕ ФОРМАЛЬНОСТЬ: пока летел запрос, владелец мог открыть свой файл
    // диалогом. Разбор причин — в чистом правиле. SLS-D2: если за время запроса связь оборвалась,
    // знание о движке устарело — сверка снова ждёт снимка нового подключения.
    const vacancyNow = readVacancy()
    const vacancy = vacancyNow.kind === 'wait' ? await settledDecision(readVacancy) : vacancyNow
    if (vacancy.kind === 'skip') {
      state.value = 'skipped'
      // QF10 (F-0076, замечание 1 критика): файл noname сервер УЖЕ написал заготовкой — а экран занят
      // владельцем. Экрана мы не трогаем (меток и наложения нет), но вид заготовки принадлежит самому
      // noname и уходит в ЕГО хранилища тем же исполнением, что у «Сохранить как» (NP7.15): иначе
      // следующий запуск (`created: false`, меток нет) открыл бы noname с умолчанием, а не заготовкой.
      if (result.created) storeNonameViewTemplate(result.path, sentDefaults)

      return { kind: 'skipped', reason: vacancy.reason }
    }

    // NP5.4/NP5.6 (NP-D9): ЗАГОТОВКА ТОЛЬКО ЧТО ЗАПИСАНА — у неё свой ВИД (дорожка голоса
    // base+beat; волна свёрнута, спектр открыт), и поставить его может ТОЛЬКО тот, кто дёргал
    // ручку. `created` — это и есть тот единственный признак: `false` означает «файл уже лежал, и
    // его НЕ тронули», то есть вчерашнюю работу владельца, которой вид заготовки не принадлежит.
    //
    // Ставится ДО открытия — иначе метка дорожек опоздала бы к перестройке модели на новом файле —
    // и НЕ ПОРТИТ ГЛОБАЛЬНОЕ ПРЕДПОЧТЕНИЕ: значения уходят в секции проекта, а общий ключ
    // localStorage не трогается вовсе — иначе свёрнутая волна заготовки свернула бы волну и во всех
    // остальных файлах владельца (ровно то, что NP-D9 запрещает оговоркой «чтобы это не ломало
    // глобальное предпочтение пользователя»).
    //
    // ПОСЛЕ второй сверки, а не до неё: пока летел запрос, владелец мог открыть свой файл — и тогда
    // мы не открываем noname, а значит не имеем права менять то, что у него сейчас на экране. Это
    // запрет на ЭКРАННУЮ половину (метки и наложение общих блоков); хранилищам noname экран владельца
    // не мешает, и в ветке `skip` выше они получают вид заготовки (QF10).
    //
    // QF10 (F-0076): умолчания нужны виду, чтобы раскладка дорожек легла в хранилища noname СРАЗУ
    // (per-path запись — ключ этого документа, а не общее предпочтение). Без неё владелец, открывший
    // свой файл раньше, чем дамп noname доехал до редактора, навсегда оставлял noname с умолчанием.
    if (result.created) {
      applyNonameViewTemplate(result.path, sentDefaults)
    }

    try {
      // `created === false` — «файл уже лежал, и его НЕ тронули» (project-api.ts). Это НЕ отказ:
      // вчерашняя работа владельца в noname открывается как есть, затирать её старт не имеет права.
      // Вид файла известен по построению: документ проекта — всегда `.gnaural` (NP-D1).
      aOptions.openPath(result.path, 'gnaural')
    } catch (error) {
      // Отказ РУЧКИ и поломка ОТКРЫТИЯ — разные беды, и вторую нельзя выдавать за «сервер не
      // ответил»: `describeProjectApiFailure` назвал бы её `network`, и искали бы не там.
      const parsed: ProjectApiFailure = {
        kind: 'other',
        message: error instanceof Error ? error.message : String(error),
      }
      failure.value = parsed
      state.value = 'failed'
      console.warn('[startup-project] проект по умолчанию не открылся:', parsed.message)

      return { kind: 'failed', failure: parsed, stage: 'open' }
    }

    state.value = 'opened'

    return { kind: 'opened', path: result.path, created: result.created }
  }

  /**
   * editor-tabs ET3.2 (ET-D6, ET-D26): УЗНАТЬ путь noname, НЕ открывая его. С вкладками перезапуск
   * восстанавливает вкладки прошлого запуска, и старт noname не открывает (редактор занят) — а путь
   * noname нужен «Проект → Новый» (NP3.3) и «Сохранить как» / «Переименовать» noname (NP3.4): только по
   * нему они опознают noname. Та же ручка, что у старта (идемпотентна: файл создаётся, только если его
   * нет), — и, как во второй сверке старта, родившийся из заготовки noname получает вид заготовки в своих
   * хранилищах, экрана владельца не трогая (QF10). Путь уже известен — запроса нет. Не бросает.
   */
  async function learnDefaultProjectPath(): Promise<string | null> {
    if (defaultProjectPath.value !== null) return defaultProjectPath.value
    const sentDefaults = { ...useNewProjectDefaultsStore().defaults }
    try {
      const result = await createDefaultProjectRetryingBusy(sentDefaults)
      defaultProjectPath.value = result.path
      if (result.created) storeNonameViewTemplate(result.path, sentDefaults)
      return result.path
    } catch (error) {
      console.warn('[startup-project] путь noname не получен:', describeProjectApiFailure(error).message)
      return null
    }
  }

  return {
    state,
    failure,
    defaultProjectPath,
    openDefaultProjectAtStartup,
    learnDefaultProjectPath,
  }
})

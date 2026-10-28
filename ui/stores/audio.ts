import { computed, onScopeDispose, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import type {
  AudioErrorEvent,
  AudioExitEvent,
  AudioFileKind,
  AudioProgressEvent,
  AudioRenderState,
  AudioScheduleChangedEvent,
  AudioScheduleLoadedEvent,
  AudioStartedBy,
  AudioStatusEvent,
  AudioTransportState,
  GnauralScheduleData,
} from '../protocol'
import { audioApi } from '../audio-api'
import { closeCurrentProject, openProjectForFile } from '../composables/use-project'
import { seedProjectVoiceState } from '../composables/use-voice-state'
import { playRegionAction, regionSurvivesSeek, type PlayRegion } from '../composables/play-region'
// JF8.1: the schedule reload is the START of every graph redraw — the reload key each view watches
// is bumped from it. Which reload this is (our own post-save one, or the server file watcher
// answering that same write) is the difference between one redraw and two, so the trail says so.
import { resynthDiag, RESYNTH_DIAG_ENABLED } from '../composables/resynth-diag'
import { viewKey } from '../view-keys'
import { isSameProjectPath } from '../composables/project-name-rules'

// SF20: recent files (most-recent first, cap 5) for the toolbar quick-pick dropdown.
// Replaces the old single "restore last selected path" (which auto-loaded on tab open).
// GCY4.3: the name is the host's (`<prefix>audio-recent-files`, MindWave 'mindwave-audio-recent-files').
const STORAGE_AUDIO_RECENT_FILES = (): string => viewKey('audio-recent-files')
const RECENT_FILES_LIMIT = 5

const loadRecentFiles = (): string[] => {
  try {
    const raw = localStorage.getItem(STORAGE_AUDIO_RECENT_FILES())
    if (raw === null) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((p): p is string => typeof p === 'string' && p !== '').slice(0, RECENT_FILES_LIMIT)
  } catch {
    return []
  }
}

type AudioContextCtor = typeof AudioContext

const getAudioContextCtor = (): AudioContextCtor | null => {
  if (typeof window === 'undefined') {
    return null
  }

  const webkitAudioContext = (window as Window & { webkitAudioContext?: AudioContextCtor }).webkitAudioContext
  return window.AudioContext ?? webkitAudioContext ?? null
}

let decodeContext: AudioContext | null = null

const getDecodeContext = (): AudioContext | null => {
  if (decodeContext !== null) {
    return decodeContext
  }

  const AudioContextCtor = getAudioContextCtor()
  if (AudioContextCtor === null) {
    return null
  }

  decodeContext = new AudioContextCtor()
  return decodeContext
}

const createAudioElement = (): HTMLAudioElement | null => {
  if (typeof Audio === 'undefined') {
    return null
  }

  const element = new Audio()
  element.preload = 'auto'
  return element
}

// audio-panel-cleanup AC-D4: the presets tree was removed, so the store no longer resolves a file
// from a tree node. `selectedNode` keeps only the minimal shape its consumers need (fileKind, isDir),
// built from a path + fileKind by both select functions.
interface SelectedAudioFile {
  readonly path: string
  readonly fileKind: AudioFileKind
  readonly isDir: boolean
}

/** editor-tabs ET2.1 (ET-D1): вкладка редактора — открытый в нём файл. Один файл — не больше одной вкладки. */
export interface EditorTab {
  readonly path: string
  readonly fileKind: AudioFileKind
}

// audio-panel-cleanup AC-D3: recent-files clicks call selectPath with only a path, so the file kind
// is derived from the extension (mirrors selectExternalPath, which gets it from the open dialog).
const AUDIO_FILE_EXTENSIONS = new Map<string, AudioFileKind>([
  ['.wav', 'wav'],
  ['.flac', 'flac'],
  ['.gnaural', 'gnaural'],
])

const getFileKindFromPath = (path: string): AudioFileKind | null => {
  const dot = path.lastIndexOf('.')
  return dot < 0 ? null : AUDIO_FILE_EXTENSIONS.get(path.slice(dot).toLowerCase()) ?? null
}

/**
 * FSC3.4 (план file-selection-command, решение FSC-D9 п.6) — СВЕЖАЯ КОМАНДА ВЫБОРА.
 *
 * ЧТО ИМЕННО ЗАЩИЩАЕТ ОТ «ФЛАГА». Урок QA-I48 дословно: «флаг переживает ровно одну гонку и
 * залипает на второй». Здесь хранится НЕ признак «команда была», а САМА ПОСЛЕДНЯЯ КОМАНДА целиком
 * (какой файл и какого вида выбрали). Каждый новый выбор заменяет её целиком, а исполненная
 * становится `null`, — поэтому залипнуть нечему: сверять всегда есть с ЧЕМ, а не только «да/нет».
 *
 * ПОЛЕ `generation` УДАЛЕНО НА ШАГЕ FSC3.6. Его не читала ни одна строка продукта (измерено
 * мутацией M-E на FSC3.5: замена константой не уронила ни одной проверки), а рецензент (FSC4.1,
 * вопрос 2) искал гонку, которую поймал бы счётчик, и не нашёл: сопоставлять ответ с номером
 * команды физически нечем — снимки сервера номеров не несут. Мёртвое поле хуже отсутствующего:
 * читатель ищет защиту, которой нет.
 */
interface FreshSelectionCommand {
  /** Что выбрал пользователь. `null` — выбор снят. */
  readonly path: string | null
  readonly fileKind: AudioFileKind | null
}

type LocalAudioFileKind = Exclude<AudioFileKind, 'gnaural'>

const isLocalAudioFileKind = (
  aFileKind: AudioFileKind | null | undefined,
): aFileKind is LocalAudioFileKind => {
  return aFileKind === 'wav' || aFileKind === 'flac'
}

/** ET3.1: один файл — одна вкладка (ET-D1): пути сравниваются правилом `isSameProjectPath`. */
const sameTabPath = (aLeft: string, aRight: string): boolean => isSameProjectPath(aLeft, aRight)

export const useAudioStore = defineStore('audio', () => {
  const audioElement = createAudioElement()
  // ET1.1: загрузки расписаний отменяются ПО ПУТИ (в редакторе будет несколько открытых файлов, и загрузка
  // одного не должна обрывать загрузку другого). `id` — номер заявки из общего счётчика: поздний ответ
  // вытесненной заявки того же пути узнаётся по несовпадению с `pending.get(path).id`.
  let gnauralScheduleRequestSeq = 0
  const gnauralSchedulePending = new Map<string, { readonly id: number; readonly controller: AbortController }>()
  let wavLoadRequestId = 0
  let wavLoadAbortController: AbortController | null = null
  // SF20: no auto-load on Audio-tab open — the last file is NOT restored into the selection.
  const selectedPath = ref<string | null>(null)
  const recentFiles = ref<string[]>(loadRecentFiles())
  const selectedNode = ref<SelectedAudioFile | null>(null)
  const remoteTransportState = ref<AudioTransportState>('idle')
  const localTransportState = ref<AudioTransportState>('idle')
  const renderState = ref<AudioRenderState>('idle')
  const activeFilePath = ref<string | null>(null)
  const activeFileKind = ref<AudioFileKind | null>(null)
  const remoteFilePath = ref<string | null>(null)
  const remoteFileKind = ref<AudioFileKind | null>(null)
  // ET1.3/ET-D20: кто запустил `remoteFilePath` — пользователь (`client`) или хост (`host`: ЭЭГ-режимы и
  // replay MindWave). Едет вместе с путём: снимок без пути его не трогает.
  const remoteStartedBy = ref<AudioStartedBy | null>(null)
  const remotePositionSec = ref(0)
  // TP2.2: 1-based current loop reported by gnaural during multi-loop playback (null when idle or a
  // single-loop / older cli). The position resets each loop, so the client cannot derive this.
  const remoteCurrentLoop = ref<number | null>(null)
  const localPositionSec = ref(0)
  const remoteDurationSec = ref(0)
  const localDurationSec = ref(0)
  const localFileKind = ref<LocalAudioFileKind | null>(null)
  const wavLoading = ref(false)
  const wavObjectUrl = ref<string | null>(null)
  const wavSourcePath = ref<string | null>(null)
  const gnauralScheduleCache = ref<Record<string, GnauralScheduleData>>({})
  // ET1.1: пути, расписание которых грузится СЕЙЧАС (раньше — один путь). Запись заменяется целиком,
  // как кэш выше.
  const gnauralScheduleLoadingPaths = ref<Record<string, true>>({})
  const gnauralScheduleErrorPath = ref<string | null>(null)
  const gnauralScheduleErrorMessage = ref<string | null>(null)
  const pendingLocalStartPath = ref<string | null>(null)
  const spectrogramError = ref<string | null>(null)
  const lastError = ref<string | null>(null)
  const lastExitCode = ref<number | null>(null)

  // ── FSC3.3 + FSC3.4 — ЕДИНСТВЕННАЯ ТОЧКА СВЕРКИ «СВЕЖИЙ ВЫБОР ПРОТИВ СНИМКА СЕРВЕРА» ─────────
  //
  // ЗАЧЕМ ОНА ЗДЕСЬ, А НЕ В СЛОЕ, У КОТОРОГО ЕСТЬ ВЕБСОКЕТ. Сверять надо ДВА факта: что пользователь
  // только что выбрал и что сервер сообщает о движке. Оба видны отсюда: `selectPath` кладёт первый,
  // `handleStatus` приносит второй (его ПУШИТ снаружи обработчик ws — `ws-routes.ts`, до GCY1.4
  // хостовый register-ws-handlers.ts). Вебсокет для
  // РЕШЕНИЯ не нужен — он нужен для ДЕЙСТВИЯ, и действие остаётся снаружи: стор только объявляет
  // долг остановки, а отправляет его use-audio-transport, у которого сервис есть. Так правило
  // QA-I47 («остановка живой сессии — это сообщение по вебсокету, стору он недоступен») остаётся
  // в силе, а сверка не размазывается по маршрутам (FSC-D3).
  //
  // ЧТО ЭТО ЗАКРЫВАЕТ ОДНИМ КОДОМ:
  //   * F-0045 — первый снимок после подключения приходит с `playing` и СТАРЫМ файлом, хотя
  //     пользователь уже выбрал другой;
  //   * позднюю половину F-0043 — после того как признак живости (FSC3.2a) переподключит сокет,
  //     придёт РОВНО ТАКОЙ ЖЕ снимок. Это одно и то же место, и оно одно.
  //
  // ГЛАВНАЯ ЛОВУШКА, ОТ КОТОРОЙ ЗДЕСЬ ЗАЩИЩАЕМСЯ (FSC-D6). Соблазн «игнорировать первый снимок»
  // чинит F-0045 и ЛОМАЕТ честное восстановление: вторая вкладка, возврат после сна, просто запуск
  // приложения при живой сессии — там первый снимок законный и единственный механизм синхронизации.
  // Поэтому перекрывается ТОЛЬКО снимок, противоречащий СВЕЖЕЙ команде пользователя: пока
  // `freshSelection` пуст, `handleStatus` работает буква в букву как раньше. На свежей странице он
  // пуст всегда — выбор при загрузке не восстанавливается (SF20, см. `selectedPath` выше).
  //
  // ET2.1 (ET-D25): показ больше не приколот к движку, и свежий выбор не перебивает прикол, а только
  // запрещает вкладке играющего файла (`engineTab`) заменить выбранную, пока сервер не подчинился; долг
  // остановки он объявляет по-прежнему. Пересматривается вместе с замками F-0041/F-0045 в ET3.4.
  const freshSelection = ref<FreshSelectionCommand | null>(null)

  /**
   * FSC3.6 — ПОДТВЕРЖДЁННЫЙ ПРОСТОЙ ПРОТИВ ПРЕДПОЛАГАЕМОГО. Ключевое различие всей этой правки.
   *
   * `remoteTransportState` при загрузке равен `idle` просто потому, что это значение по умолчанию:
   * клиент ещё НИЧЕГО не знает о сервере. Отличить «сервер сказал, что молчит» от «мы пока не
   * спрашивали» по нему нельзя — а разница решающая:
   *   * ПРЕДПОЛАГАЕМЫЙ простой (снимка ещё не было) — это состояние F-0045: сервер на самом деле
   *     играет, и свежую команду надо взвести, иначе первый снимок перекроет выбор;
   *   * ПОДТВЕРЖДЁННЫЙ простой (снимок был и сказал `idle`) — останавливать нечего и арбитраж не
   *     нужен; взводить команду здесь — и есть регрессия, найденная рецензентом (FSC4.1 §6.4):
   *     снять её потом нечем (серверу не о чем отчитываться), и любой позднейший ЧУЖОЙ запуск
   *     выглядит непослушанием, из-за чего окно само шлёт `audio_stop` и убивает чужой звук.
   *
   * Поэтому однострочное предложение «при `idle` не взводить» в чистом виде НЕВЕРНО — оно заново
   * открыло бы F-0045. Взводим, пока сервер не подтвердил простой ХОТЬ ОДНИМ снимком.
   */
  let remoteStateConfirmed = false

  /**
   * SLS-D2 (startup-live-session, F-0091) — ИЗВЕСТНО ЛИ СОСТОЯНИЕ ДВИЖКА В ТЕКУЩЕМ ПОДКЛЮЧЕНИИ.
   *
   * Родственник `remoteStateConfirmed`, но НЕ его копия, и различие несущее. Тот отвечает на вопрос
   * «был ли хоть один снимок за жизнь окна» и не сбрасывается никогда (FSC3.6 судит по нему о
   * простое). Этот — «пришёл ли снимок ПОСЛЕ последнего подключения»: связь оборвалась — знание
   * устарело, пока сервер не скажет о себе заново. Сервер шлёт `audio_status` на КАЖДОЕ открытие
   * `/ws/ui` — это `open` ws-части серверного модуля GnauralCore (`GnauralCore/server/server-ws.ts`,
   * с GCY3.7; до него — `handleUiOpen` в MindWaveCore/server/ui-ws-handler.ts), у любого хоста, который
   * модуль смонтировал, — поэтому ожидание этого признака кончается вместе с подключением, а не по
   * таймауту (SLS-D3).
   *
   * Зачем он: до первого снимка `canStop` ЛОЖЕН НЕ ОТТОГО, ЧТО ДВИЖОК СВОБОДЕН, а оттого, что о нём
   * ещё ничего не известно. Стартовый noname (stores/startup-project) решал по такому `canStop`
   * «свободно» при медленном подключении и открывался поверх играющей сессии — окно само слало
   * `audio_stop` (F-0091). Сбрасывает его транспорт (`ws-routes.ts`, `handleConnectionState`).
   * Реактивный нарочно: стор старта ЖДЁТ его, а не опрашивает.
   */
  const engineStateKnown = ref(false)

  /**
   * FSC3.3 — ДОЛГ ОСТАНОВКИ: «сервера попросили остановиться, и он ещё не подтвердил».
   *
   * ЭТО ДВОИЧНОЕ СОСТОЯНИЕ, а не поколение, и называть его надо именно так. Читается только «есть
   * долг / нет долга»: `oweRemoteStop()` при непогашенном долге вообще ничего не меняет, а номер
   * (`stopDebtCounter`) не читает ни одна строка — измерено мутацией M-E (FSC3.5) и подтверждено
   * рецензентом (FSC4.1, вопрос 2). Формулировка «долг хранит поколение, а не флаг» в сообщении
   * коммита 53c43e3 НЕВЕРНА; здесь она исправлена.
   *
   * Двоичность тут правильна по существу: невыплаченная остановка — это «да/нет», а опасность из
   * QA-I48 («флаг залипает») к ней не относится, потому что гасит долг определённое событие
   * СЕРВЕРА (статус `idle` или выход движка), а не наша собственная догадка.
   *
   * Зачем долг вообще нужен: на полуоткрытом сокете `send()` возвращает `true`, а команда не
   * доезжает (измерено 19 из 19). Источник правды здесь — не возврат отправки, а ОТСУТСТВИЕ
   * подтверждения. Долг гасится только статусом `idle` от сервера; до тех пор он переотправляется
   * на каждом новом подключении (сторож живёт в use-audio-transport).
   */
  const remoteStopDebt = ref<number | null>(null)
  let stopDebtCounter = 0

  // ── editor-tabs ET2.1/ET3.1 (ET-D1, ET-D2, ET-D10, ET-D25) — ВКЛАДКИ ─────────────────────────────────
  //
  // Вкладку открывает выбор файла: `selectPath`/`selectExternalPath` сохраняют имя и смысл «открыть этот
  // файл в редакторе» = открыть или активировать (ET-D1). С ET3.1 вкладок несколько: открытый файл
  // остаётся во вкладке, пока её не закрыли (`closeTab`); `selectPath(null)` закрывает все.
  //
  // АКТИВНАЯ вкладка пользователя — по-прежнему выбор (`selectedNode`), ВЫВЕДЕННАЯ из него: копия
  // расходилась бы с выбором у всякого, кто ставит его мимо `selectPath` (так делают юниты на настоящих
  // синглтонах — измерено в ET2.1: 43 красных при отдельном списке). Список открытых (`openTabs`) хранит
  // порядок; вкладка выбора, которой в нём нет (поставлена мимо `selectPath`), считается открытой неявно —
  // в конце списка.
  const openTabs = ref<EditorTab[]>([])
  const userTab = computed<EditorTab | null>(() => {
    const node = selectedNode.value
    return node === null || node.isDir ? null : { path: node.path, fileKind: node.fileKind }
  })

  const selectedFileKind = computed(() => selectedNode.value?.fileKind ?? null)
  const activePlaybackMode = computed<AudioFileKind | null>(() => {
    if (remoteTransportState.value !== 'idle') {
      return 'gnaural'
    }

    if (localTransportState.value !== 'idle' || wavLoading.value) {
      if (localFileKind.value !== null) {
        return localFileKind.value
      }

      return isLocalAudioFileKind(selectedFileKind.value) ? selectedFileKind.value : null
    }

    return null
  })
  // ── ET2.1 (ET-D3, ET-D20, ET-D21, ET-D25): ПОКАЗАН = АКТИВНАЯ ВКЛАДКА, ИГРАЕТ — ОТДЕЛЬНО ───────────
  //
  // До ET2.1 показ был ПРИКОЛОТ к движку: при живой gnaural-сессии `displayFilePath` равнялся
  // `remoteFilePath`, а «свежий выбор» (FSC3.3/FSC3.4) перебивал прикол, пока сервер не подчинился
  // выбору. Теперь показ — это активная вкладка, а играющий файл — `playingFilePath`, два значения.
  //
  // Вкладка ИГРАЮЩЕГО ПОЛЬЗОВАТЕЛЬСКОГО файла (`engineTab`). Пока движок играет файл, запущенный клиентом
  // (`startedBy: 'client'`), а выбор пользователя не ждёт подчинения сервера (`freshSelection` пуст), показ
  // идёт за ним: так после F5 или во второй вкладке браузера видно то, что играет (ET-D20, замок T-73), и
  // окно идёт за файлом, который запустило другое окно (T-73 случай 3, T-75). В фазе 2 вкладка одна, и
  // `engineTab` ЗАМЕНЯЕТ её на время, пока движок занят: после остановки показ возвращается к выбранному,
  // а надпись «Текущий файл» (`selectedPath`) всё это время ведёт выбор — ровно как до ET2.1 (ET-D10).
  // Неподтверждённый выбор сильнее снимка (ET-D25, F-0045): тогда показ на выбранном, а движку объявлен
  // долг остановки. В фазе 3 следование пересматривается (ET3.4, ET-D3).
  //
  // Файл ХОСТА (ЭЭГ-режимы и replay MindWave играют сгенерированный файл) вкладки не получает: редактор
  // остаётся на своей (ET-D21) — единственное сознательное отличие фазы 2 от прежнего поведения. Он виден
  // в мониторинге (`monitorFilePath`) и в архиве.
  //
  // Врать о ТРАНСПОРТЕ при этом нельзя: `activePlaybackMode`, `canStop`, `remoteTransportState`
  // остаются правдой о движке; расхождение «выбрано одно — играет другое» показывает
  // `unconfirmedRemoteFilePath` ниже.
  const engineTab = computed<EditorTab | null>(() => {
    if (activePlaybackMode.value !== 'gnaural' || freshSelection.value !== null) {
      return null
    }

    if (remoteStartedBy.value !== 'client' || remoteFilePath.value === null || remoteFileKind.value === null) {
      return null
    }

    return { path: remoteFilePath.value, fileKind: remoteFileKind.value }
  })
  /** ET2.1: активная вкладка — та, что показывает редактор. */
  const activeTab = computed<EditorTab | null>(() => engineTab.value ?? userTab.value)
  /** ET3.1: открытые вкладки пользователя по порядку — список плюс неявная вкладка выбора (см. выше). */
  const userTabs = computed<readonly EditorTab[]>(() => {
    const tabs = openTabs.value
    const selected = userTab.value
    if (selected === null || tabs.some((aTab) => sameTabPath(aTab.path, selected.path))) return tabs
    return [...tabs, selected]
  })
  /**
   * ET2.1/ET3.1: вкладки, как их видит редактор (полоса вкладок): открытые пользователем и, пока движок
   * играет пользовательский файл, которого среди них нет, — его вкладка (`engineTab`, временная: по
   * остановке показ возвращается к выбранному, как в фазе 2; следование пересматривает ET3.4).
   */
  const editorTabs = computed<readonly EditorTab[]>(() => {
    const tabs = userTabs.value
    const engine = engineTab.value
    if (engine === null || tabs.some((aTab) => sameTabPath(aTab.path, engine.path))) return tabs
    return [...tabs, engine]
  })

  /** ET3.1: открытая вкладка того же файла (сравнение — `isSameProjectPath`, ET-D1). */
  function findOpenTab(aPath: string): EditorTab | null {
    return userTabs.value.find((aTab) => sameTabPath(aTab.path, aPath)) ?? null
  }
  /** ET3.1: внести вкладку в список открытых, если её там нет (в конец); путь — под написанием выбора. */
  function rememberOpenTab(aTab: EditorTab): void {
    const tabs = userTabs.value
    const index = tabs.findIndex((aOpen) => sameTabPath(aOpen.path, aTab.path))
    if (index >= 0) {
      if (tabs[index]!.path === aTab.path && tabs[index]!.fileKind === aTab.fileKind && tabs === openTabs.value) return
      const next = [...tabs]
      next[index] = aTab
      openTabs.value = next
      return
    }
    openTabs.value = [...tabs, aTab]
  }

  /**
   * ET3.1 (ET-D2): закрыть вкладку. Закрыли активную — активируется соседняя (правая, иначе левая) тем же
   * путём, что выбор файла; последняя закрытая оставляет пустой редактор, как сегодня без файла.
   * Остановку звука (закрытие вкладки играющего, ET-D3) и дописывание записей вкладки делает общая точка
   * выбора (`use-audio-file-selection` → `closeTab`): вебсокет и слой дорожек стору недоступны.
   */
  function closeTab(aPath: string): void {
    const tabs = userTabs.value
    const index = tabs.findIndex((aTab) => sameTabPath(aTab.path, aPath))
    if (index < 0) return
    const remaining = tabs.filter((_aTab, aIndex) => aIndex !== index)
    const selected = userTab.value
    const closingActive = selected !== null && sameTabPath(selected.path, aPath)
    openTabs.value = remaining
    if (!closingActive) return
    const neighbour = remaining[index] ?? remaining[index - 1] ?? null
    if (neighbour === null) {
      selectPath(null)
      return
    }
    // Закрытая больше не выбор — иначе на время активации соседней она вернулась бы в список неявной
    // вкладкой выбора (см. `userTabs`). Наблюдатели видят один переход: закрытая → соседняя.
    selectedNode.value = null
    selectedPath.value = null
    selectExternalPath(neighbour.path, neighbour.fileKind)
  }

  /** ET3.1 (ET-D2): перетащить вкладку с позиции `aFrom` на `aTo` (индексы списка открытых пользователем). */
  function moveTab(aFrom: number, aTo: number): void {
    const tabs = [...userTabs.value]
    if (aFrom < 0 || aFrom >= tabs.length || aTo < 0 || aTo >= tabs.length || aFrom === aTo) return
    const [moved] = tabs.splice(aFrom, 1)
    tabs.splice(aTo, 0, moved!)
    openTabs.value = tabs
  }

  /**
   * ET3.2 (ET-D2): «Переименовать» и «Сохранить как» МЕНЯЮТ ПУТЬ вкладки — вкладка документа остаётся на
   * своём месте в полосе и дальше ведёт новый путь (как сегодня — список недавних и карты по пути).
   * Открывает новый путь вызывающий, обычным выбором файла: вкладка с этим путём уже есть — активация.
   * Если новый путь уже открыт другой вкладкой, прежняя просто закрывается в списке (одна вкладка на файл).
   */
  function renameTab(aFrom: string, aTo: string, aFileKind: AudioFileKind): void {
    const tabs = userTabs.value
    const index = tabs.findIndex((aTab) => sameTabPath(aTab.path, aFrom))
    if (index < 0) return
    const next = [...tabs]
    if (tabs.some((aTab, aAt) => aAt !== index && sameTabPath(aTab.path, aTo))) next.splice(index, 1)
    else next[index] = { path: aTo, fileKind: aFileKind }
    openTabs.value = next
  }

  /**
   * ET3.2 (ET-D20): старт при живой сессии, запущенной пользователем, — вкладка ИГРАЮЩЕГО файла
   * открывается (если её нет среди восстановленных) и становится активной. ТИХО: без «свежего выбора»
   * (`noteUserSelection`) — выбор играющего файла по FS-D7 объявил бы долг остановки, а старт не трогает
   * живую сессию (QA-I71). Файл хоста (ЭЭГ, replay) вкладки не получает (ET-D21). Ничего не делает, если
   * движок не играет пользовательский файл.
   */
  function adoptPlayingTab(): boolean {
    const engine = engineTab.value
    if (engine === null) return false
    rememberOpenTab(engine)
    selectedNode.value = { path: engine.path, isDir: false, fileKind: engine.fileKind }
    selectedPath.value = engine.path
    void openProjectForFile(engine.path)
    if (engine.fileKind === 'gnaural') void loadGnauralSchedule(engine.path)
    return true
  }

  /**
   * ET3.1 (ET-D6): посеять список вкладок при восстановлении после перезапуска — БЕЗ загрузки: фоновые
   * вкладки только в полосе и загружаются при первой активации; активную открывает вызывающий выбором
   * файла. Дубликаты одного файла сводятся к первой.
   */
  function seedTabs(aTabs: readonly EditorTab[]): void {
    const unique: EditorTab[] = []
    for (const tab of aTabs) if (!unique.some((aOpen) => sameTabPath(aOpen.path, tab.path))) unique.push(tab)
    const selected = userTab.value
    if (selected !== null && !unique.some((aTab) => sameTabPath(aTab.path, selected.path))) unique.push(selected)
    openTabs.value = unique
  }
  // Локальный wav/flac играет только файл активной вкладки: выбор другого файла синхронно зовёт
  // `stopLocalPlayback()`. Прикол показа к `wavSourcePath` оставлен ради запасного wav у flac (тот же
  // файл в другом виде) — как было.
  const displayMode = computed<AudioFileKind | null>(() => {
    if (isLocalAudioFileKind(activePlaybackMode.value)) {
      return activePlaybackMode.value
    }

    return activeTab.value?.fileKind ?? null
  })
  const displayFilePath = computed(() => {
    if (isLocalAudioFileKind(activePlaybackMode.value)) {
      return wavSourcePath.value
    }

    return activeTab.value?.path ?? null
  })
  const displayFileKind = computed(() => {
    if (isLocalAudioFileKind(activePlaybackMode.value)) {
      return localFileKind.value
    }

    return activeTab.value?.fileKind ?? null
  })
  /** ET2.1 (ET-D3): что звучит сейчас — файл движка или локального проигрывателя; `null` — ничего. */
  const playingFilePath = computed<string | null>(() => {
    if (activePlaybackMode.value === 'gnaural') {
      return remoteFilePath.value
    }

    if (isLocalAudioFileKind(activePlaybackMode.value)) {
      return wavSourcePath.value
    }

    return null
  })
  /**
   * ET2.1 (ET-D3, ET-D21): файл страницы мониторинга MindWave (BodyMonitorCore `MonitoringPage`) — ИГРАЮЩИЙ
   * файл движка (в ЭЭГ-режиме это сгенерированный файл, у которого нет вкладки), а без воспроизведения —
   * активная вкладка.
   */
  const monitorFilePath = computed<string | null>(() => {
    return activePlaybackMode.value === 'gnaural' ? remoteFilePath.value : displayFilePath.value
  })
  /**
   * FSC3.3 (решение FSC-D9 п.4) — ЧТО НА САМОМ ДЕЛЕ ИГРАЕТ НА СЕРВЕРЕ, пока остановка не
   * подтверждена. `null` — расхождения нет, показывать нечего.
   *
   * ЭТО ВЫЧИСЛЯЕМОЕ, А НЕ СОХРАНЁННОЕ СООБЩЕНИЕ — и это осознанный выбор, а не мелочь:
   *   * оно НЕ МОЖЕТ ЗАЛИПНУТЬ: исчезает в тот же такт, когда сервер подтвердил `idle`;
   *   * его НЕ МОЖЕТ ЗАТЕРЕТЬ чужая ошибка: `lastError` — одно поле на все ошибки, и класть сюда
   *     ещё и это уведомление значило бы, что свежий отказ и чужая ошибка стирают друг друга;
   *   * его не надо «не забыть погасить» при смене выбора: сменился `freshSelection` — сменилось и
   *     оно, потому что выведено из него.
   * План предупреждал об обратном дефекте — «вечная ошибка на экране» — прямо; носитель, который
   * невозможно забыть погасить, эту ловушку закрывает по устройству, а не дисциплиной.
   */
  const unconfirmedRemoteFilePath = computed<string | null>(() => {
    const fresh = freshSelection.value
    if (fresh === null) {
      return null
    }

    if (remoteTransportState.value === 'idle') {
      return null
    }

    const playing = remoteFilePath.value
    if (playing === null || playing === fresh.path) {
      return null
    }

    return playing
  })
  const gnauralSchedule = computed(() => {
    if (displayMode.value !== 'gnaural' || displayFilePath.value === null) {
      return null
    }

    return gnauralScheduleCache.value[displayFilePath.value] ?? null
  })
  /**
   * ET2.2 (ET-D9): расписание ВКЛАДКИ по её пути — то, к чему привязан слой дорожек этой вкладки. Для
   * активной вкладки gnaural это тот же объект, что `gnauralSchedule`; фоновой вкладке (фаза 3)
   * `gnauralSchedule` уже не годится — он читает только показанный файл.
   */
  function gnauralScheduleFor(aPath: string): GnauralScheduleData | null {
    return gnauralScheduleCache.value[aPath] ?? null
  }
  /** ET2.1: расписание `monitorFilePath` (играющего файла движка, а без воспроизведения — показанного). */
  const monitorGnauralSchedule = computed(() => {
    if (activePlaybackMode.value === 'gnaural') {
      return remoteFilePath.value === null ? null : (gnauralScheduleCache.value[remoteFilePath.value] ?? null)
    }

    return gnauralSchedule.value
  })
  const gnauralScheduleLoading = computed(() => {
    return displayMode.value === 'gnaural' && displayFilePath.value !== null && gnauralScheduleLoadingPaths.value[displayFilePath.value] === true
  })
  const gnauralScheduleError = computed(() => {
    if (
      displayMode.value !== 'gnaural' ||
      displayFilePath.value === null ||
      gnauralScheduleErrorPath.value !== displayFilePath.value
    ) {
      return null
    }

    return gnauralScheduleErrorMessage.value
  })
  const transportState = computed(() => {
    return isLocalAudioFileKind(displayMode.value) ? localTransportState.value : remoteTransportState.value
  })
  const positionSec = computed(() => {
    return isLocalAudioFileKind(displayMode.value) ? localPositionSec.value : remotePositionSec.value
  })
  const durationSec = computed(() => {
    if (isLocalAudioFileKind(displayMode.value)) {
      return localDurationSec.value
    }

    if (displayMode.value === 'gnaural') {
      if (
        displayFilePath.value !== null
        && displayFilePath.value === remoteFilePath.value
        && remoteDurationSec.value > 0
      ) {
        return remoteDurationSec.value
      }

      return gnauralSchedule.value?.totalTimeSec ?? 0
    }

    return remoteDurationSec.value
  })
  const spectrogramLoading = computed(() => {
    if (isLocalAudioFileKind(displayMode.value)) {
      return wavLoading.value
    }

    // A gnaural never loads a client-side buffer: the Треки tab's waveform/spectrum come from the
    // SpectrumCore backend analysis, which TracksPanel opens itself. Only local wav/flac decode
    // through this store (for HTML playback), so only they can be "loading".

    return false
  })
  // GT7.4: здесь был `spectrogramBuffer` — декодированный клиентом буфер, который отдавался наружу
  // для отрисовки. Ни волна, ни спектр его больше не читают (и то и другое приходит с бэкенда,
  // GT7.1-GT7.3), поэтому computed и его ref `wavAudioBuffer` удалены. Декод в
  // `fetchLocalAudioBlob` ОСТАЁТСЯ, но обслуживает только локальное воспроизведение: по его отказу
  // выбирается запасной wav для flac, который браузер на деле не тянет.
  const canStart = computed(() => selectedNode.value?.isDir === false)
  const canPause = computed(() => {
    if (isLocalAudioFileKind(activePlaybackMode.value)) {
      return localTransportState.value === 'playing'
    }

    if (activePlaybackMode.value === 'gnaural') {
      return remoteTransportState.value === 'playing'
    }

    return false
  })
  const canResume = computed(() => {
    if (isLocalAudioFileKind(activePlaybackMode.value)) {
      return localTransportState.value === 'paused'
    }

    if (activePlaybackMode.value === 'gnaural') {
      return remoteTransportState.value === 'paused'
    }

    return false
  })
  const canStop = computed(() => {
    return activePlaybackMode.value !== null
  })
  // SK2.4 (seek-any-graph, SK-D3 corrected 2026-08-24): this computed STAYS, but it no longer has
  // anything to do with the Tracks-editor graphs. Its idle branch for .gnaural WAS the defect
  // F-0040 — it demanded `displayFilePath === remoteFilePath && remoteDurationSec > 0`, i.e. that
  // the ENGINE had already loaded this file, so before the first Play in a session the overall wave
  // and spectrum swallowed every click (SK2.2 unhooked them). What still reads it, through
  // use-audio-transport, is BodyMonitorCore's MonitoringPage: it mounts GnauralScheduleView (the
  // classic schedule editor) and feeds this flag to ITS gestures. That page was not part of the
  // owner's 2026-08-22 requirement, so its behaviour is left exactly as it was.
  const canSeek = computed(() => {
    if (isLocalAudioFileKind(activePlaybackMode.value)) {
      return localDurationSec.value > 0
    }

    if (activePlaybackMode.value === 'gnaural') {
      return remoteDurationSec.value > 0
    }

    if (displayMode.value === 'gnaural') {
      return displayFilePath.value !== null && displayFilePath.value === remoteFilePath.value && remoteDurationSec.value > 0
    }

    return isLocalAudioFileKind(displayMode.value) && localDurationSec.value > 0
  })

  // SF20: persist the recent-files list (the toolbar quick-pick uses it).
  watch(recentFiles, (value) => {
    try {
      localStorage.setItem(STORAGE_AUDIO_RECENT_FILES(), JSON.stringify(value))
    } catch {
      // Ignore storage failures and keep the in-memory list working.
    }
  }, { deep: true })

  // Record a picked file at the front of the recent list (dedupe, cap RECENT_FILES_LIMIT).
  function recordRecentFile(path: string): void {
    recentFiles.value = [path, ...recentFiles.value.filter((p) => p !== path)].slice(0, RECENT_FILES_LIMIT)
  }

  // new-project NP2.4 (NP-D5): переименование проекта увело документ на новый путь, и список
  // «недавних» обязан поехать за ним — иначе владелец видит в меню путь, которого на диске больше
  // нет, и открывает его в 404.
  //
  // Путь занимает ТУ ЖЕ позицию, а не поднимается наверх: список упорядочен тем, когда файл
  // ВЫБИРАЛИ, а переименование — не выбор. Наверх его через мгновение поднимет само переоткрытие
  // нового пути (`selectExternalPath` -> `recordRecentFile`), и подъём здесь был бы вторым, лишним
  // перетряхиванием того же списка.
  //
  // Старого пути в списке может не быть (файл открывали давно и он вытеснился) — тогда ничего не
  // происходит: список помнит выбранное, а не всё существующее. Новый путь в списке уже быть может
  // (документ с таким именем здесь открывали) — тогда выживает его ПЕРВОЕ вхождение, а запись
  // старого пути уходит; дубликата в списке не остаётся.
  function renameRecentFile(oldPath: string, newPath: string): void {
    const index = recentFiles.value.indexOf(oldPath)
    if (index < 0 || oldPath === newPath) return
    const next = recentFiles.value.slice()
    next[index] = newPath
    recentFiles.value = next.filter((p, i) => next.indexOf(p) === i).slice(0, RECENT_FILES_LIMIT)
  }

  function releaseWavObjectUrl(): void {
    if (wavObjectUrl.value !== null) {
      URL.revokeObjectURL(wavObjectUrl.value)
      wavObjectUrl.value = null
    }
  }

  function cancelPendingWavLoad(): void {
    wavLoadRequestId += 1

    if (wavLoadAbortController !== null) {
      wavLoadAbortController.abort()
      wavLoadAbortController = null
    }

    if (localTransportState.value === 'loading') {
      localTransportState.value = 'idle'
    }

    wavLoading.value = false
  }

  function setGnauralScheduleLoading(aPath: string, aLoading: boolean): void {
    if ((gnauralScheduleLoadingPaths.value[aPath] === true) === aLoading) {
      return
    }

    if (aLoading) {
      gnauralScheduleLoadingPaths.value = { ...gnauralScheduleLoadingPaths.value, [aPath]: true }
      return
    }

    const { [aPath]: _removed, ...rest } = gnauralScheduleLoadingPaths.value
    gnauralScheduleLoadingPaths.value = rest
  }

  /** ET1.1: с путём — отменяет загрузку ТОЛЬКО этого пути; без — все (закрытие области видимости стора). */
  function cancelPendingGnauralScheduleLoad(aPath?: string): void {
    if (aPath === undefined) {
      for (const pending of gnauralSchedulePending.values()) {
        pending.controller.abort()
      }
      gnauralSchedulePending.clear()
      gnauralScheduleLoadingPaths.value = {}
      return
    }

    gnauralSchedulePending.get(aPath)?.controller.abort()
    gnauralSchedulePending.delete(aPath)
    setGnauralScheduleLoading(aPath, false)
  }

  function setGnauralSchedule(filePath: string, schedule: GnauralScheduleData, source = 'unknown'): void {
    // UG1.1 (undo-global-journal): replacing an EXISTING cache entry changes gnauralSchedule's
    // identity -> the gtrack model rebuilds and drops its undo history. Log the trigger.
    if (gnauralScheduleCache.value[filePath] !== undefined) {
      console.info(`[undo-diag] schedule object replaced (${source}) for ${filePath}`)
    }
    gnauralScheduleCache.value = {
      ...gnauralScheduleCache.value,
      [filePath]: schedule,
    }

    setGnauralScheduleLoading(filePath, false)

    if (gnauralScheduleErrorPath.value === filePath) {
      gnauralScheduleErrorPath.value = null
      gnauralScheduleErrorMessage.value = null
    }

    // project-store PR2.4 (owner req 9): the project's voiceState section is the source of truth for
    // colour/hidden/muted. VSD2.1 (F-0037, QA-I44): the OVERLAY is server-side now — the dump above
    // already carries the section (dumpGnauralSchedule / project-voice-state.ts), on the same side
    // that feeds the renders, so sound and picture cannot come from two rules (VSD-D6).
    //
    // What was here before was an overlay that never ran: its guard compared `schedule` with
    // `gnauralScheduleCache.value[filePath]`, and a deep `ref` hands back a reactive PROXY, not the
    // object put in — false always. Only the seed below ever had an effect.
    void seedProjectVoiceState(filePath, schedule).catch(() => undefined)
  }

  /** project-store PR2.4: reflect a voice-state patch in the cached schedule immediately (the
   *  persisted copy goes to the project section; the .gnaural file is not rewritten). */
  function applyVoiceStateLocally(
    filePath: string,
    patches: readonly { readonly voiceId: number; readonly color?: string; readonly hidden?: boolean; readonly muted?: boolean }[],
  ): void {
    const current = gnauralScheduleCache.value[filePath]
    if (current === undefined) return
    const byId = new Map(patches.map((p) => [p.voiceId, p]))
    const voices = current.voices.map((voice) => {
      const patch = byId.get(voice.id)
      if (patch === undefined) return voice
      return {
        ...voice,
        color: patch.color !== undefined ? patch.color : voice.color,
        hidden: patch.hidden ?? voice.hidden,
        muted: patch.muted ?? voice.muted,
      }
    })
    console.info(`[undo-diag] schedule object replaced (voice-state patch) for ${filePath}`) // UG1.1
    gnauralScheduleCache.value = { ...gnauralScheduleCache.value, [filePath]: { ...current, voices } }
  }

  // JF8.1: `aSource` names WHO asked for this reload. It is diagnostics only — nothing branches on
  // it — but with write-through (JF-D2) one edit produces two reloads (our own post-save one and the
  // server watcher answering that same write), and a trail that cannot tell them apart cannot say
  // which redraw belongs to which.
  async function loadGnauralSchedule(filePath: string, force = false, aSource = 'unknown'): Promise<void> {
    const cachedSchedule = gnauralScheduleCache.value[filePath]
    resynthDiag('store', 'schedule reload requested', {
      src: aSource,
      force,
      cached: cachedSchedule !== undefined,
    })
    if (!force && cachedSchedule !== undefined) {
      if (displayMode.value === 'gnaural' && displayFilePath.value === filePath && remoteDurationSec.value <= 0) {
        remoteDurationSec.value = cachedSchedule.totalTimeSec
      }

      if (gnauralScheduleErrorPath.value === filePath) {
        gnauralScheduleErrorPath.value = null
        gnauralScheduleErrorMessage.value = null
      }
      return
    }

    // ET1.1: вытесняется только прежняя загрузка ЭТОГО пути; загрузки других путей идут своим чередом.
    cancelPendingGnauralScheduleLoad(filePath)

    gnauralScheduleRequestSeq += 1
    const requestId = gnauralScheduleRequestSeq
    const abortController = new AbortController()
    gnauralSchedulePending.set(filePath, { id: requestId, controller: abortController })
    setGnauralScheduleLoading(filePath, true)
    gnauralScheduleErrorPath.value = null
    gnauralScheduleErrorMessage.value = null

    try {
      const schedule = await audioApi.fetchSchedule(filePath, abortController.signal)

      if (abortController.signal.aborted || gnauralSchedulePending.get(filePath)?.id !== requestId) {
        return
      }

      // JF8.1: whether this reload actually brought NEW content is what decides if the graphs
      // redraw at all (TracksPanel bumps the reload keys on content, not on identity — owner
      // 2026-07-15). Guarded by the flag: the comparison is a full stringify of the schedule.
      if (RESYNTH_DIAG_ENABLED) {
        const before = cachedSchedule === undefined ? null : JSON.stringify(cachedSchedule)
        resynthDiag('store', 'schedule reload done', {
          src: aSource,
          contentChanged: before !== JSON.stringify(schedule),
          voices: schedule.voices.length,
        })
      }
      setGnauralSchedule(filePath, schedule, 'load fetch')

      if (
        (displayMode.value === 'gnaural' && displayFilePath.value === filePath) ||
        remoteFilePath.value === filePath ||
        activeFilePath.value === filePath
      ) {
        remoteDurationSec.value = schedule.totalTimeSec
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return
      }

      gnauralScheduleErrorPath.value = filePath
      gnauralScheduleErrorMessage.value = error instanceof Error
        ? error.message
        : 'Failed to load the selected Gnaural schedule.'
    } finally {
      if (gnauralSchedulePending.get(filePath)?.id === requestId) {
        gnauralSchedulePending.delete(filePath)
        setGnauralScheduleLoading(filePath, false)
      }
    }
  }

  function cancelPendingLocalStart(): void {
    pendingLocalStartPath.value = null
  }

  function clearLocalError(): void {
    if (lastError.value !== null) {
      lastError.value = null
    }
  }

  async function maybeStartQueuedLocalPlayback(): Promise<void> {
    const queuedFilePath = pendingLocalStartPath.value
    const queuedFileKind = selectedFileKind.value
    if (
      queuedFilePath === null ||
      remoteTransportState.value !== 'idle' ||
      selectedPath.value !== queuedFilePath ||
      !isLocalAudioFileKind(queuedFileKind)
    ) {
      return
    }

    pendingLocalStartPath.value = null
    await startLocalPlayback(queuedFilePath, queuedFileKind)
  }

  function syncAudioElementDuration(): void {
    if (audioElement === null) {
      return
    }

    if (Number.isFinite(audioElement.duration) && audioElement.duration > 0) {
      localDurationSec.value = audioElement.duration
    }
  }

  const handleAudioElementLoadedMetadata = (): void => {
    syncAudioElementDuration()
  }

  const handleAudioElementTimeUpdate = (): void => {
    if (audioElement === null) {
      return
    }

    localPositionSec.value = audioElement.currentTime
  }

  const handleAudioElementPlay = (): void => {
    localTransportState.value = 'playing'
    clearLocalError()
  }

  const handleAudioElementPause = (): void => {
    if (audioElement === null || audioElement.ended) {
      return
    }

    if (localTransportState.value === 'playing') {
      localTransportState.value = 'paused'
    }
  }

  const handleAudioElementEnded = (): void => {
    localTransportState.value = 'idle'
    localPositionSec.value = 0
    playRegion.value = null // AH5.1: the region cannot outlive the playback it bounded
  }

  // AH5.1 (audacity-hotkeys, AH-D5): looped / region playback of a LOCAL wav/flac. Gnaural playback
  // goes through the FPC cli over the websocket and its protocol carries neither a loop nor a region
  // message, so Shift+Space and B stay inert there.
  //
  // The boundary is watched on requestAnimationFrame rather than on 'timeupdate': that event fires
  // about four times a second, which is far too coarse to splice a loop without an audible gap. The
  // frame loop exists ONLY while a region is set AND playback is running, so nothing spins in the
  // background (cf. the lesson in instrumentation-becomes-the-bottleneck).
  const playRegion = ref<PlayRegion | null>(null)
  let regionFrame: number | null = null

  function stopRegionWatch(): void {
    if (regionFrame === null) return
    cancelAnimationFrame(regionFrame)
    regionFrame = null
  }

  function tickRegionWatch(): void {
    regionFrame = null
    const region = playRegion.value
    if (audioElement === null || region === null) return
    switch (playRegionAction(region, audioElement.currentTime)) {
      case 'wrap':
        audioElement.currentTime = region.startSec
        localPositionSec.value = region.startSec
        break
      case 'stop':
        audioElement.pause()
        localPositionSec.value = audioElement.currentTime
        localTransportState.value = 'paused'
        playRegion.value = null
        return // the watch restarts itself only while playing; nothing left to follow
      case 'none':
        break
    }
    startRegionWatch()
  }

  function startRegionWatch(): void {
    if (regionFrame !== null) return
    if (playRegion.value === null || localTransportState.value !== 'playing') return
    if (typeof requestAnimationFrame !== 'function') return
    regionFrame = requestAnimationFrame(tickRegionWatch)
  }

  watch([playRegion, localTransportState], () => {
    if (playRegion.value !== null && localTransportState.value === 'playing') startRegionWatch()
    else stopRegionWatch()
  })

  /** Shift+Space / B. `null` clears it; the caller decides what the region spans. */
  function setPlayRegion(region: PlayRegion | null): void {
    playRegion.value = region
  }

  const handleAudioElementError = (): void => {
    localTransportState.value = 'idle'
    lastError.value = 'Failed to play the selected audio file'
  }

  if (audioElement !== null) {
    audioElement.addEventListener('loadedmetadata', handleAudioElementLoadedMetadata)
    audioElement.addEventListener('timeupdate', handleAudioElementTimeUpdate)
    audioElement.addEventListener('play', handleAudioElementPlay)
    audioElement.addEventListener('pause', handleAudioElementPause)
    audioElement.addEventListener('ended', handleAudioElementEnded)
    audioElement.addEventListener('error', handleAudioElementError)
  }

  function hasDecodeContextSupport(): boolean {
    return getAudioContextCtor() !== null
  }

  function browserSupportsFlacPlayback(): boolean {
    if (audioElement === null) {
      return false
    }

    return audioElement.canPlayType('audio/flac') !== '' || audioElement.canPlayType('audio/x-flac') !== ''
  }

  function shouldRequestWavFallback(fileKind: LocalAudioFileKind, forceFallback = false): boolean {
    return fileKind === 'flac' && (forceFallback || !browserSupportsFlacPlayback())
  }

  // GT7.5/GT7.4 (owner 2026-07-13): the spectrogram + waveform are rendered from the BACKEND analysis
  // now, so a client-side decode failure (e.g. a browser that can't decode FLAC via Web Audio) must
  // NOT surface a "spectrogram" error — it only means the optional client-decoded buffer is absent.
  // Fail silently; the display comes from the backend regardless. (GT7.4 done: nothing on screen
  // reads the decoded buffer any more. It survives for LOCAL PLAYBACK only — a failed decode is the
  // signal to re-fetch a flac as wav, and the buffer's duration seeds localDurationSec until
  // `loadedmetadata` reports the element's own.)
  async function decodeAudioBuffer(arrayBuffer: ArrayBuffer): Promise<AudioBuffer | null> {
    const context = getDecodeContext()
    if (context === null) {
      return null
    }

    try {
      return await context.decodeAudioData(arrayBuffer.slice(0))
    } catch {
      return null
    }
  }

  async function fetchLocalAudioBlob(
    filePath: string,
    fileKind: LocalAudioFileKind,
    abortSignal: AbortSignal,
  ): Promise<{ blob: Blob; decodedBuffer: AudioBuffer | null }> {
    const needsInitialFallback = shouldRequestWavFallback(fileKind)
    const initialOptions = needsInitialFallback ? { format: 'wav' as const } : undefined
    const initialBlob = await audioApi.fetchAudioFileBlob(filePath, abortSignal, initialOptions)
    const initialArrayBuffer = await initialBlob.arrayBuffer()
    const canRetryWithWavFallback = fileKind === 'flac' && !needsInitialFallback && hasDecodeContextSupport()
    let decodedBuffer = await decodeAudioBuffer(initialArrayBuffer)

    if (!canRetryWithWavFallback || decodedBuffer !== null) {
      return {
        blob: initialBlob,
        decodedBuffer,
      }
    }

    const fallbackBlob = await audioApi.fetchAudioFileBlob(filePath, abortSignal, { format: 'wav' })
    const fallbackArrayBuffer = await fallbackBlob.arrayBuffer()
    decodedBuffer = await decodeAudioBuffer(fallbackArrayBuffer)

    return {
      blob: fallbackBlob,
      decodedBuffer,
    }
  }

  async function ensureLocalAudioReady(filePath: string, fileKind: LocalAudioFileKind): Promise<boolean> {
    if (audioElement === null) {
      lastError.value = 'HTML audio playback is not available in this browser.'
      return false
    }

    if (wavSourcePath.value === filePath && wavObjectUrl.value !== null && localFileKind.value === fileKind) {
      return true
    }

    cancelPendingWavLoad()

    const requestId = wavLoadRequestId + 1
    const abortController = new AbortController()
    wavLoadRequestId = requestId
    wavLoadAbortController = abortController
    lastError.value = null
    spectrogramError.value = null
    wavLoading.value = true
    localTransportState.value = 'loading'

    try {
      const { blob, decodedBuffer } = await fetchLocalAudioBlob(filePath, fileKind, abortController.signal)

      if (
        abortController.signal.aborted ||
        requestId !== wavLoadRequestId ||
        selectedPath.value !== filePath
      ) {
        return false
      }

      const objectUrl = URL.createObjectURL(blob)

      if (!audioElement.paused) {
        audioElement.pause()
      }

      releaseWavObjectUrl()
      wavObjectUrl.value = objectUrl
      wavSourcePath.value = filePath
      localFileKind.value = fileKind
      localPositionSec.value = 0
      localDurationSec.value = decodedBuffer?.duration ?? 0
      activeFilePath.value = filePath
      activeFileKind.value = fileKind
      audioElement.src = objectUrl
      audioElement.load()
      return true
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return false
      }

      lastError.value = error instanceof Error ? error.message : 'Failed to load the selected audio file'
      return false
    } finally {
      if (wavLoadAbortController === abortController) {
        wavLoadAbortController = null
      }

      if (requestId === wavLoadRequestId) {
        wavLoading.value = false
        if (localTransportState.value === 'loading') {
          localTransportState.value = 'idle'
        }
      }
    }
  }

  async function startLocalPlayback(filePath: string, fileKind: LocalAudioFileKind): Promise<boolean> {
    const ready = await ensureLocalAudioReady(filePath, fileKind)
    if (!ready || audioElement === null) {
      return false
    }

    try {
      await audioElement.play()
      localTransportState.value = 'playing'
      clearLocalError()
      return true
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : 'Failed to start local audio playback'
      localTransportState.value = 'idle'
      return false
    }
  }

  function pauseLocalPlayback(): void {
    if (audioElement === null) {
      return
    }

    audioElement.pause()
    if (localTransportState.value !== 'idle') {
      localTransportState.value = 'paused'
    }
  }

  async function resumeLocalPlayback(): Promise<boolean> {
    const fileKind = selectedFileKind.value
    if (selectedPath.value === null || !isLocalAudioFileKind(fileKind)) {
      return false
    }

    if (wavSourcePath.value !== selectedPath.value || localFileKind.value !== fileKind) {
      return startLocalPlayback(selectedPath.value, fileKind)
    }

    if (audioElement === null) {
      lastError.value = 'HTML audio playback is not available in this browser.'
      return false
    }

    try {
      await audioElement.play()
      localTransportState.value = 'playing'
      clearLocalError()
      return true
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : 'Failed to resume local audio playback'
      return false
    }
  }

  function stopLocalPlayback(): void {
    cancelPendingWavLoad()
    cancelPendingLocalStart()
    playRegion.value = null // AH5.1: a stop ends the region too

    if (audioElement === null) {
      localTransportState.value = 'idle'
      localPositionSec.value = 0
      return
    }

    audioElement.pause()
    audioElement.currentTime = 0
    localPositionSec.value = 0
    localTransportState.value = 'idle'
  }

  function seekLocalPlayback(position: number): void {
    if (audioElement === null) {
      return
    }

    const nextPosition = Math.max(0, Math.min(position, localDurationSec.value || position))
    // AH5.1: a seek OUT of the region abandons it — the user asked to be somewhere else, and
    // yanking them back at the next frame would be indistinguishable from a bug.
    if (playRegion.value !== null && !regionSurvivesSeek(playRegion.value, nextPosition)) {
      playRegion.value = null
    }
    audioElement.currentTime = nextPosition
    localPositionSec.value = nextPosition
  }

  /** FSC3.3: объявить долг остановки. Повторный вызов при непогашенном долге ничего не меняет. */
  function oweRemoteStop(): void {
    if (remoteStopDebt.value !== null) {
      return
    }

    stopDebtCounter += 1
    remoteStopDebt.value = stopDebtCounter
  }

  function settleRemoteStopDebt(): void {
    remoteStopDebt.value = null
  }

  /**
   * FSC3.3/FSC3.4: записать СВЕЖУЮ команду выбора и, если на сервере играет НЕ она, объявить долг
   * остановки. Зовётся обоими маршрутами выбора — и списком «Текущий файл», и диалогом открытия, —
   * поэтому правило не может разъехаться по маршрутам (FSC-D3).
   */
  function noteUserSelection(aPath: string | null, aFileKind: AudioFileKind | null): void {
    // FSC3.6: при ПОДТВЕРЖДЁННОМ простое арбитраж не нужен — останавливать нечего, перекрывать
    // нечего. Взводить здесь свежую команду значит завести вето чужого запуска (см. комментарий у
    // remoteStateConfirmed). Показ при этом не страдает: в простое `displayFilePath` и так равен
    // `selectedPath`, потому что `activePlaybackMode` пуст.
    if (remoteStateConfirmed && remoteTransportState.value === 'idle') {
      freshSelection.value = null
      return
    }

    freshSelection.value = { path: aPath, fileKind: aFileKind }

    // FS-D7 (решение владельца 2026-08-25): правило БЕЗУСЛОВНО — выбор УЖЕ ИГРАЮЩЕГО файла тоже
    // останавливает сессию. Поэтому долг объявляется по одному условию «на сервере что-то играет»,
    // БЕЗ сверки путей.
    //
    // Почему сверка путей здесь была бы дырой (найдено мутацией M-B на шаге FSC3.5): при выборе
    // того же файла на МЁРТВОМ канале немедленная попытка уходит в пустоту, долг не объявляется, а
    // снимок после переподключения приходит с ТЕМ ЖЕ файлом — то есть свежей команде не
    // противоречит, и долг не объявится и там. Безусловная остановка была бы потеряна молча.
    if (remoteTransportState.value !== 'idle') {
      oweRemoteStop()
    }
  }

  /**
   * FSC3.4 — ТА САМАЯ ЕДИНСТВЕННАЯ СВЕРКА. Зовётся из `handleStatus` ПОСЛЕ того, как снимок уже
   * разложен по полям: сверяем не сырое событие, а состояние, которое из него получилось.
   *
   * Три исхода, и первый — самый важный:
   *   1. свежей команды нет → НЕ ДЕЛАЕМ НИЧЕГО. Это и есть защита FSC-D6: штатное восстановление по
   *      снимку (вторая вкладка, возврат после сна, запуск приложения при живой сессии) идёт мимо;
   *   2. сервер молчит про игру (`idle`) или играет ИМЕННО ВЫБРАННОЕ → команда исполнена, свежесть
   *      снимается, показ снова живёт по общим правилам;
   *   3. сервер играет ДРУГОЕ → снимок противоречит свежей команде: показ остаётся на выбранном
   *      (см. displayFilePath), а серверу объявляется долг остановки. «Только перекрыть показ»
   *      измеренно неверно — движок продолжал бы играть, и инвариант сломался бы в другую сторону
   *      (FSC-D9 п.5).
   */
  function settleFreshSelection(aEventFilePath: string | undefined): void {
    const fresh = freshSelection.value
    if (fresh === null) {
      return
    }

    if (remoteTransportState.value === 'idle') {
      freshSelection.value = null
      return
    }

    // СУДИМ ТОЛЬКО ПО СНИМКУ, КОТОРЫЙ САМ НАЗВАЛ ФАЙЛ. `remoteFilePath` — «последний известный», он
    // переживает смену состояний; сверять с ним снимок, в котором файла нет, значит объявить
    // противоречие там, где сервер о файле вообще ничего не сказал. Дешевле промолчать: следующий
    // снимок файл назовёт. (Иначе запуск нового файла после старой сессии мог бы сам себя
    // остановить — статус без filePath сравнился бы со старым путём.)
    if (aEventFilePath === undefined) {
      return
    }

    if (aEventFilePath === fresh.path) {
      freshSelection.value = null
      return
    }

    oweRemoteStop()
  }

  function queueLocalStartAfterRemoteStop(filePath: string): void {
    pendingLocalStartPath.value = filePath
    // FSC3.3, требование 5 (дыра, названная на FSC3.2). Локальный запуск ждёт статуса `idle`, а тот
    // придёт, только если сервер получит стоп. На мёртвом канале стоп не доезжает, и «Пуск» молча
    // не делает НИЧЕГО. Долг остановки доотправляется после переподключения — и очередь оживает.
    oweRemoteStop()
  }

  // audio-panel-cleanup AC-D3: fileKind comes from the path extension now (the presets tree is gone).
  // Called by the toolbar recent-files quick-pick; unknown extensions clear the selection.
  //
  // FS2.2 (F-0041): ИЗ ИНТЕРФЕЙСА звать не отсюда, а через composables/use-audio-file-selection —
  // остановку живой сессии (FS-D5) стор сделать не может, вебсокет ему недоступен, и вызов в обход
  // общей точки возвращает дефект «выбрал файл, а редактор остался на старом».
  function selectPath(path: string | null): void {
    const nextFileKind = path === null ? null : getFileKindFromPath(path)
    const nextNode: SelectedAudioFile | null =
      path === null || nextFileKind === null ? null : { path, isDir: false, fileKind: nextFileKind }
    const nextSelectedPath = nextNode?.path ?? null

    if (pendingLocalStartPath.value !== null && pendingLocalStartPath.value !== nextSelectedPath) {
      cancelPendingLocalStart()
    }

    // ET3.1 (ET-D1): открыть вкладку файла или активировать уже открытую; `null` закрывает все вкладки.
    // Остановку звука при выборе (FS-D5, до ET3.4) делает общая точка выбора (`use-audio-file-selection`):
    // вебсокет стору недоступен.
    if (nextNode === null) openTabs.value = []
    else rememberOpenTab({ path: nextNode.path, fileKind: nextNode.fileKind })
    selectedNode.value = nextNode
    selectedPath.value = nextSelectedPath
    // FSC3.4: свежая команда — ДО загрузки расписания, чтобы показ переключился в этом же такте.
    noteUserSelection(nextSelectedPath, nextNode?.fileKind ?? null)

    // SF20: remember picked files for the toolbar quick-pick.
    if (nextSelectedPath !== null) recordRecentFile(nextSelectedPath)

    // project-store PR1.5: every opened file gets its per-file project (provisioned server-side).
    if (nextSelectedPath !== null) {
      void openProjectForFile(nextSelectedPath)
    } else {
      closeCurrentProject()
    }

    if (
      !isLocalAudioFileKind(selectedNode.value?.fileKind) ||
      nextSelectedPath !== wavSourcePath.value ||
      selectedNode.value.fileKind !== localFileKind.value
    ) {
      stopLocalPlayback()
    }

    if (nextNode?.fileKind === 'gnaural' && nextSelectedPath !== null) {
      void loadGnauralSchedule(nextSelectedPath)
    }

    // FSC3.3, требование 4: `clearLocalError()` ОТСЮДА УБРАН. Он стоял в конце и стирал свежий
    // отказ, который выставила попытка остановки строкой выше по стеку (доказано A/B в F-0043).
    // Гашение «прошлой ошибки при смене значения» никуда не делось — оно переехало в
    // composables/use-audio-file-selection.ts, где стоит ПЕРЕД попыткой остановки, а не после.
  }

  // FB3.2 (file-browser FB-D7): select a file chosen from the universal open dialog, building the
  // minimal node from the known path + fileKind it returns. (audio-panel-cleanup: the presets tree
  // that selectPath used to resolve from is gone; both paths now build a SelectedAudioFile.)
  //
  // FS2.2 (F-0041): из интерфейса — через composables/use-audio-file-selection, см. selectPath выше.
  function selectExternalPath(path: string, fileKind: AudioFileKind): void {
    const node: SelectedAudioFile = { path, isDir: false, fileKind }

    if (pendingLocalStartPath.value !== null && pendingLocalStartPath.value !== path) {
      cancelPendingLocalStart()
    }

    // ET3.1: открыть или активировать вкладку — то же, что в selectPath.
    rememberOpenTab({ path, fileKind })
    selectedNode.value = node
    selectedPath.value = path
    // FSC3.4: та же запись, что и в selectPath — одна на оба маршрута выбора.
    noteUserSelection(path, fileKind)
    recordRecentFile(path)

    // project-store PR1.5: files picked outside the presets tree get their project too.
    void openProjectForFile(path)

    if (
      !isLocalAudioFileKind(node.fileKind) ||
      path !== wavSourcePath.value ||
      node.fileKind !== localFileKind.value
    ) {
      stopLocalPlayback()
    }

    if (fileKind === 'gnaural') {
      void loadGnauralSchedule(path)
    }

    // FSC3.3, требование 4: см. selectPath выше — гашение прошлой ошибки переехало в общую точку
    // выбора файла и стоит ПЕРЕД попыткой остановки.
  }

  function setClientError(message: string | null): void {
    lastError.value = message
  }

  function handleStatus(event: AudioStatusEvent): void {
    // FSC3.6: сервер сказал о себе — с этого мгновения его простой ПОДТВЕРЖДЁН, а не предполагается.
    remoteStateConfirmed = true
    remoteTransportState.value = event.transportState
    renderState.value = event.renderState
    activeFilePath.value = event.filePath ?? null
    activeFileKind.value = event.fileKind ?? null
    remoteFilePath.value = event.filePath ?? remoteFilePath.value
    remoteFileKind.value = event.fileKind ?? remoteFileKind.value
    if (event.filePath !== undefined) {
      // ET-D20: метка принадлежит файлу снимка; сервер без ET1.3 её не шлёт — тогда «неизвестно»,
      // и вкладку по снимку такой файл не получает.
      remoteStartedBy.value = event.startedBy ?? null
    }
    remotePositionSec.value = event.positionSec ?? 0
    remoteDurationSec.value = event.durationSec ?? (event.transportState === 'loading' ? 0 : remoteDurationSec.value)

    if (event.fileKind === 'gnaural' && event.filePath !== undefined) {
      const cachedSchedule = gnauralScheduleCache.value[event.filePath]
      if (cachedSchedule === undefined) {
        void loadGnauralSchedule(event.filePath)
      } else if (event.durationSec === undefined && remoteDurationSec.value <= 0) {
        remoteDurationSec.value = cachedSchedule.totalTimeSec
      }
    }

    if (event.transportState === 'loading' || event.transportState === 'playing' || event.transportState === 'paused') {
      clearLocalError()
    }

    if (event.transportState === 'idle') {
      remoteCurrentLoop.value = null // TP2.2: no current loop when playback stops
      // FSC3.3: сервер подтвердил остановку — долг погашен. Только это его и гасит: возврат
      // отправки для этого не годится (на полуоткрытом сокете он врёт).
      settleRemoteStopDebt()
      void maybeStartQueuedLocalPlayback()
    }

    // FSC3.4: ЕДИНСТВЕННАЯ СВЕРКА свежего выбора со снимком — последней строкой, когда поля уже
    // разложены. Пока свежего выбора нет, не делает НИЧЕГО (FSC-D6).
    settleFreshSelection(event.filePath)
    // SLS-D2: состояние движка известно — ПОСЛЕ того, как снимок разложен, чтобы ждущий (стор старта)
    // читал уже согласованные `canStop` и выбор.
    engineStateKnown.value = true
  }

  /** SLS-D2: связь не в `connected` — снимок прошлого подключения больше не знание (см. `engineStateKnown`). */
  function noteConnectionLost(): void {
    engineStateKnown.value = false
  }

  function handleProgress(event: AudioProgressEvent): void {
    remotePositionSec.value = event.positionSec
    remoteCurrentLoop.value = event.loop ?? null
    clearLocalError()
  }

  function handleError(event: AudioErrorEvent): void {
    lastError.value = event.message
  }

  function handleScheduleLoaded(event: AudioScheduleLoadedEvent): void {
    setGnauralSchedule(event.filePath, event.schedule, 'ws schedule-loaded event (play/load)')

    if (
      selectedPath.value === event.filePath ||
      activeFilePath.value === event.filePath ||
      remoteFilePath.value === event.filePath
    ) {
      remoteDurationSec.value = event.schedule.totalTimeSec
    }
  }

  function handleScheduleChanged(event: AudioScheduleChangedEvent): void {
    // JF8.1: the server's file watcher saw the .gnaural change. Since write-through (JF-D2) that is
    // usually OUR OWN save coming back ~300 ms later — a second, unbidden reload of a file we just
    // wrote ourselves.
    // ET1.1: событие несёт путь, и перезагружается ТОЛЬКО он; загрузка по пути отменяет лишь прежнюю
    // загрузку того же пути, так что чужое событие не обрывает загрузку другого открытого файла.
    void loadGnauralSchedule(event.filePath, true, 'ws-watcher')
  }

  function handleExit(event: AudioExitEvent): void {
    lastExitCode.value = event.exitCode
    if (event.role === 'playback') {
      // FSC3.6: выход движка — тоже сообщение сервера о состоянии, простой после него подтверждён.
      remoteStateConfirmed = true
      remoteTransportState.value = 'idle'
      remotePositionSec.value = 0
      remoteCurrentLoop.value = null
      // FSC3.3/FSC3.4: движок вышел — это то же подтверждение остановки, что и статус `idle`
      // (в settleFreshSelection сработает ветка `idle`, файл для этого не нужен).
      settleRemoteStopDebt()
      settleFreshSelection(undefined)
      void maybeStartQueuedLocalPlayback()
      // SLS-D2: выход движка — тоже знание о нём: он в простое.
      engineStateKnown.value = true
    }
  }

  onScopeDispose(() => {
    cancelPendingGnauralScheduleLoad()
    cancelPendingWavLoad()
    cancelPendingLocalStart()
    releaseWavObjectUrl()

    if (audioElement !== null) {
      audioElement.pause()
      audioElement.removeEventListener('loadedmetadata', handleAudioElementLoadedMetadata)
      audioElement.removeEventListener('timeupdate', handleAudioElementTimeUpdate)
      audioElement.removeEventListener('play', handleAudioElementPlay)
      audioElement.removeEventListener('pause', handleAudioElementPause)
      audioElement.removeEventListener('ended', handleAudioElementEnded)
      audioElement.removeEventListener('error', handleAudioElementError)
      audioElement.removeAttribute('src')
      audioElement.load()
    }
  })

  return {
    selectedPath,
    recentFiles,
    selectedNode,
    selectedFileKind,
    activePlaybackMode,
    // ET2.1 (ET-D10): вкладки редактора и активная; показан ≠ играет; значения мониторинга (ET-D3, ET-D21).
    editorTabs,
    activeTab,
    // ET3.1: вкладки пользователя (без временной вкладки играющего), закрытие, перестановка, посев.
    userTabs,
    findOpenTab,
    closeTab,
    moveTab,
    seedTabs,
    // ET3.2: путь вкладки за переименованием/копией; вкладка играющего файла на старте.
    renameTab,
    adoptPlayingTab,
    playingFilePath,
    monitorFilePath,
    monitorGnauralSchedule,
    remoteStartedBy,
    displayMode,
    displayFilePath,
    displayFileKind,
    gnauralSchedule,
    gnauralScheduleFor,
    gnauralScheduleLoading,
    gnauralScheduleError,
    transportState,
    remoteTransportState,
    localTransportState,
    renderState,
    activeFilePath,
    activeFileKind,
    positionSec,
    currentLoop: remoteCurrentLoop,
    durationSec,
    wavLoading,
    spectrogramLoading,
    spectrogramError,
    lastError,
    lastExitCode,
    // FSC3.3/FSC3.4: расхождение «выбрано одно — на сервере играет другое» и долг остановки.
    // `remoteFilePath` отдаётся наружу впервые: без него нельзя показать, ЧТО именно ещё играет.
    unconfirmedRemoteFilePath,
    remoteStopDebt,
    remoteFilePath,
    canStart,
    canPause,
    canResume,
    canStop,
    canSeek,
    loadGnauralSchedule,
    applyVoiceStateLocally,
    selectPath,
    selectExternalPath,
    // NP2.4 (NP-D5): переименование ведёт список «недавних» за документом; зовёт NP3.4.
    renameRecentFile,
    // NP7.15 (NP-D45): документ, который СОХРАНИЛИ, но не открыли (копия из «Новый → Сохранить как»),
    // тоже должен найтись в «недавних». Та же запись, что у выбора файла, — одно правило списка
    // (начало, без дублей, предел), а не вторая его копия у вызывающего.
    rememberRecentFile: recordRecentFile,
    setClientError,
    queueLocalStartAfterRemoteStop,
    cancelPendingLocalStart,
    ensureLocalAudioReady,
    startLocalPlayback,
    pauseLocalPlayback,
    resumeLocalPlayback,
    stopLocalPlayback,
    seekLocalPlayback,
    // AH5.1 (AH-D5): looped / region playback of a local wav/flac.
    playRegion,
    setPlayRegion,
    // SLS-D2 (F-0091): «снимок движка в текущем подключении пришёл» — его ждёт стор старта.
    engineStateKnown,
    noteConnectionLost,
    handleStatus,
    handleProgress,
    handleError,
    handleScheduleLoaded,
    handleScheduleChanged,
    handleExit,
  }
})
// editor-tabs ET3.1 (ET-D6, владелец п. 8) — ВКЛАДКИ ПЕРЕЖИВАЮТ ПЕРЕЗАПУСК: сохранение и восстановление.
//
// ЧТО ДЕЛАЕТ.
//   * `restoreTabsAtStartup` — РОВНО ОДИН РАЗ за запуск программы читает сохранённый список вкладок
//     (`composables/editor-tabs-persist.ts`), спрашивает сервер, какие файлы ещё есть, сеет в полосу
//     оставшиеся БЕЗ загрузки (`audio.seedTabs` — фоновые грузятся при первой активации) и открывает
//     активную ШТАТНОЙ точкой выбора файла (коллбэк `openPath` от страницы — тем же способом и по той же
//     причине, что `startup-project`: стор вебсокета не видит, а правило «выбор файла останавливает
//     сессию» живёт в `use-audio-file-selection`). Об исчезнувших возвращает список — плашку показывает
//     страница, ОДНУ на все.
//   * `persistTabs` — наблюдатель, который пишет список в view-ключ при каждом изменении вкладок.
//     Запускается ПОСЛЕ восстановления (и всегда по его окончании): раньше он перетёр бы сохранённое
//     пустым списком, которым стор начинает запуск.
//
// ПОЧЕМУ СТОР. «Один раз за запуск» — признак экземпляра Pinia, а не монтирования страницы: вкладки
// хоста живут без `<keep-alive>`, и AudioPage монтируется заново при каждом возврате на «Аудио»
// (разбор — `composables/startup-default-project.ts`). Повторный вызов во время работы первого ждёт
// его конца и возвращает `skipped`: так вторая страница не стартует noname, пока первая ещё читает
// список, и плашка одна. Наблюдатель записи тоже живёт в сторе, в отдельном effectScope: вкладки
// меняются и тогда, когда страницы уже нет (стартовый noname приходит асинхронно).
//
// ПРОВЕРКА СУЩЕСТВОВАНИЯ — ручка `/fs/stat` loopback-сервера обзора (`fsBrowserApi.stat`, адрес даёт
// `/api/fs/info`). Своей ручки «есть ли файл» у сервера компонента нет, а открытие файла ради проверки
// нарушило бы «фоновые не грузятся». Что проверить нельзя (клиент не на loopback, сервер обзора молчит
// или не ответил за срок) — НЕ повод терять вкладку: такой файл считается существующим, а настоящий
// отказ скажет первая его активация.
//
// ЖИВАЯ СЕССИЯ ДВИЖКА. Открытие активной вкладки останавливает играющую сессию (FS-D5), а окно,
// перезагруженное поверх играющего движка, — законное восстановление (FSC-D6): стартовая автоматика
// не вправе убить чужой звук. Поэтому активация идёт по тому же правилу «редактор свободен», что у
// noname (`decideEditorVacancy`), включая ожидание первого снимка движка (SLS-D2); не свободен — вкладки
// всё равно сеются в полосу, но не открываются.
import { effectScope, watch, type EffectScope } from 'vue'
import { defineStore } from 'pinia'

import { fsBrowserApi } from '../fs-browser-api'
import type { AudioFileKind } from '../protocol'
import { decideEditorVacancy, type StartupDefaultProjectDecision } from '../composables/startup-default-project'
import {
  loadSavedEditorTabs,
  persistedActivePath,
  planTabRestore,
  saveEditorTabs,
  serializeEditorTabs,
  type PersistedTab,
} from '../composables/editor-tabs-persist'
import { projectPathKey } from '../composables/project-name-rules'
import { useAudioStore } from './audio'
import { useUndoJournalSettings } from '../composables/use-undo-journal-settings'
import { markJournalWipeOnOpen } from '../composables/journal-wipe-on-open'

/** Срок одной проверки существования. Дольше — файл считается существующим (см. шапку). */
const EXISTENCE_PROBE_TIMEOUT_MS = 5_000
const LOCAL_PROVIDER = 'local'

export interface RestoreEditorTabsOptions {
  /** ШТАТНАЯ точка выбора файла — `useAudioFileSelection().selectExternalPath`. */
  readonly openPath: (aPath: string, aFileKind: AudioFileKind) => void
  /**
   * Какие из путей исчезли — ключи `projectPathKey`. Умолчание — `probeMissingPaths` (ручка обзора);
   * замок подставляет свою. Не бросает: что проверить нельзя, в результат не попадает.
   */
  readonly probeMissing?: (aPaths: readonly string[]) => Promise<ReadonlySet<string>>
}

export type RestoreEditorTabsOutcome =
  | {
      readonly kind: 'restored'
      /** Путь вкладки, открытой выбором файла; `null` — ни одной не открывали (см. `activationSkipped`). */
      readonly activated: string | null
      /** Пути исчезнувших файлов: страница показывает по ним ОДНУ плашку. */
      readonly missing: readonly string[]
      /** Почему активная не открыта, хотя цела: редактор не свободен (выбор владельца / играет движок). */
      readonly activationSkipped: 'selection-taken' | 'playback-busy' | null
    }
  | { readonly kind: 'skipped'; readonly reason: 'already-attempted' | 'nothing-saved' }

/**
 * Какие из путей исчезли — по `/fs/stat` loopback-сервера обзора. Исчезнувшим считается путь, которого
 * нет или который стал папкой; всё, что проверить не удалось, считается существующим.
 */
export async function probeMissingPaths(aPaths: readonly string[]): Promise<ReadonlySet<string>> {
  const missing = new Set<string>()
  let info
  try {
    info = await fsBrowserApi.fetchInfo()
  } catch {
    return missing
  }
  if (!info.available || info.url === null) return missing
  const baseUrl = info.url
  const provider = info.providers.includes(LOCAL_PROVIDER) ? LOCAL_PROVIDER : (info.providers[0] ?? LOCAL_PROVIDER)

  await Promise.all(
    aPaths.map(async (aPath) => {
      // Срок держим своим таймером и AbortController, а не `AbortSignal.timeout`: тот не держит цикл событий.
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), EXISTENCE_PROBE_TIMEOUT_MS)
      try {
        const stat = await fsBrowserApi.stat(baseUrl, provider, aPath, controller.signal)
        if (!stat.exists || stat.isDir) missing.add(projectPathKey(aPath))
      } catch {
        // Проверить не удалось — вкладку не теряем.
      } finally {
        clearTimeout(timer)
      }
    }),
  )
  return missing
}

export const useEditorTabsRestoreStore = defineStore('editor-tabs-restore', () => {
  /** Восстановление этого запуска; пока не `null` — попытка уже была (взводится ДО первого `await`). */
  let run: Promise<RestoreEditorTabsOutcome> | null = null
  let persistScope: EffectScope | null = null
  /** Последнее записанное значение: тот же список не пишем второй раз. */
  let lastWritten: string | null = null

  /** Дождаться решения «редактор свободен» (как `settledDecision` у noname, без таймаута). */
  function settledVacancy(aRead: () => StartupDefaultProjectDecision): Promise<Exclude<StartupDefaultProjectDecision, { kind: 'wait' }>> {
    const now = aRead()
    if (now.kind !== 'wait') return Promise.resolve(now)

    return new Promise((aResolve) => {
      // Отдельный effectScope: ожидание принадлежит запуску программы, а не монтированию страницы.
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

  async function doRestore(aOptions: RestoreEditorTabsOptions): Promise<RestoreEditorTabsOutcome> {
    const audio = useAudioStore()
    const saved = loadSavedEditorTabs()
    if (saved === null) return { kind: 'skipped', reason: 'nothing-saved' }
    // ET3.2 (ET-D22): прошлый сеанс не закрыт штатно — журналы его вкладок с «очищать журнал при
    // закрытии» никто не стёр; стирает первое открытие каждой (journal-wipe-on-open.ts).
    if (!saved.clean && useUndoJournalSettings().settings.value.clearOnClose) {
      markJournalWipeOnOpen(saved.tabs.map((aTab) => aTab.path))
    }

    const probe = aOptions.probeMissing ?? probeMissingPaths
    let missingKeys: ReadonlySet<string>
    try {
      missingKeys = await probe(saved.tabs.map((aTab) => aTab.path))
    } catch {
      missingKeys = new Set()
    }
    const plan = planTabRestore(saved, (aPath) => !missingKeys.has(projectPathKey(aPath)))

    // В полосу сразу, без загрузки (ET-D6). Владелец мог за время проверки открыть файл — `seedTabs`
    // оставляет его вкладку в списке.
    audio.seedTabs(plan.seed)
    if (plan.activate === null) {
      return { kind: 'restored', activated: null, missing: plan.missing, activationSkipped: null }
    }

    const readVacancy = (): StartupDefaultProjectDecision =>
      decideEditorVacancy({
        selectedPath: audio.selectedPath,
        playbackBusy: audio.canStop,
        engineStateKnown: audio.engineStateKnown,
      })
    const vacancy = await settledVacancy(readVacancy)
    if (vacancy.kind === 'skip') {
      // ET3.2 (ET-D20): старт при живой сессии, запущенной пользователем, — вкладка ИГРАЮЩЕГО файла
      // открывается (если её нет среди восстановленных) и становится активной, тихо, без остановки
      // (QA-I71). Файл хоста (ЭЭГ, replay) вкладки не получает — `adoptPlayingTab` его не берёт.
      if (vacancy.reason === 'playback-busy' && audio.adoptPlayingTab()) {
        return { kind: 'restored', activated: audio.activeTab?.path ?? null, missing: plan.missing, activationSkipped: 'playback-busy' }
      }
      return {
        kind: 'restored',
        activated: null,
        missing: plan.missing,
        activationSkipped: vacancy.reason === 'playback-busy' ? 'playback-busy' : 'selection-taken',
      }
    }

    try {
      aOptions.openPath(plan.activate.path, plan.activate.fileKind)
    } catch (error) {
      // Поломка открытия не рвёт инициализацию страницы (память «Новая ручка ломает mounted»).
      console.warn('[editor-tabs] активная вкладка не открылась:', error instanceof Error ? error.message : error)
      return { kind: 'restored', activated: null, missing: plan.missing, activationSkipped: null }
    }
    return { kind: 'restored', activated: plan.activate.path, missing: plan.missing, activationSkipped: null }
  }

  /**
   * Позвать РОВНО ОДИН РАЗ за запуск программы с делом; каждый следующий вызов ждёт конца первого и
   * возвращает `skipped`. Не бросает. По окончании (с делом или без него) включает запись списка.
   */
  function restoreTabsAtStartup(aOptions: RestoreEditorTabsOptions): Promise<RestoreEditorTabsOutcome> {
    if (run !== null) {
      return run.then((): RestoreEditorTabsOutcome => ({ kind: 'skipped', reason: 'already-attempted' }))
    }
    run = doRestore(aOptions)
      .catch((error): RestoreEditorTabsOutcome => {
        console.warn('[editor-tabs] восстановление не удалось:', error instanceof Error ? error.message : error)
        return { kind: 'skipped', reason: 'nothing-saved' }
      })
      .then((aOutcome) => {
        // Запись включается ВСЕГДА по окончании, но её отказ не должен ронять старт (noname ждёт этого промиса).
        try {
          persistTabs()
        } catch (error) {
          console.warn('[editor-tabs] запись списка вкладок не включилась:', error instanceof Error ? error.message : error)
        }
        return aOutcome
      })
    return run
  }

  /** Включить запись списка вкладок в view-ключ (один раз; первая запись — сразу, по состоянию после восстановления). */
  function persistTabs(): void {
    if (persistScope !== null) return
    const audio = useAudioStore()
    persistScope = effectScope(true)
    persistScope.run(() => {
      const snapshot = () => {
        const tabs: PersistedTab[] = audio.userTabs.map((aTab) => ({ path: aTab.path, fileKind: aTab.fileKind }))
        const active = persistedActivePath(tabs, audio.selectedPath, audio.activeTab?.path ?? null)
        return { tabs, active, text: serializeEditorTabs(tabs, active) }
      }
      watch(
        snapshot,
        (aSnapshot) => {
          if (aSnapshot.text === lastWritten) return
          lastWritten = aSnapshot.text
          saveEditorTabs(aSnapshot.tabs, aSnapshot.active)
        },
        { immediate: true },
      )
    })
  }

  /** Только для тестов: остановить наблюдатель записи (Pinia в тесте своя, а область — отдельная). */
  function stopPersistingForTests(): void {
    persistScope?.stop()
    persistScope = null
  }

  /**
   * ET3.2 (ET-D22): штатный выход — записать список вкладок с признаком `clean` (журналы дописаны и, при
   * «очищать журнал при закрытии», стёрты). Следующий старт по нему не стирает журналов ещё раз.
   */
  function markCleanExit(): void {
    const audio = useAudioStore()
    const tabs: PersistedTab[] = audio.userTabs.map((aTab) => ({ path: aTab.path, fileKind: aTab.fileKind }))
    const active = persistedActivePath(tabs, audio.selectedPath, audio.activeTab?.path ?? null)
    persistScope?.stop()
    persistScope = null
    lastWritten = serializeEditorTabs(tabs, active, true)
    saveEditorTabs(tabs, active, true)
  }

  return {
    restoreTabsAtStartup,
    persistTabs,
    markCleanExit,
    stopPersistingForTests,
  }
})

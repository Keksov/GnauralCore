// PW5.4 / PW5.8: shared visibility state for the OVERALL waveform + spectrogram tracks. Both the Треки
// tab (which renders the stacks) and the AudioPage-hosted «Список треков» panel (which lists them as
// rows) toggle ONE reactive source. Two independent states per graph: FOLDED (collapse to the header
// bar) and HIDDEN (fully removed, incl. the header — restored from the hidden-tracks dropdown, like a
// gtrack lane).
//
// new-project NP5.4 (NP-D9): ЭТО СОСТОЯНИЕ ТЕПЕРЬ ПРИНАДЛЕЖИТ ПРОЕКТУ. Источник правды — секция
// `overallGraphs` открытого файла; общий ключ localStorage остался тем, чем он стал у `gtrackLanes`
// (PR-D11/PR-D13): УМОЛЧАНИЕМ РЕДАКТОРА — сидом одноразовой миграции и страховкой. Само правило
// «какое из трёх значений показать» живёт чистым модулем `overall-graphs-state.ts` и заперто юнитом;
// здесь только ввод-вывод: чтение секции, запись секции, запись localStorage.
//
// ЧТО ЗДЕСЬ НЕ ПОМЕНЯЛОСЬ НАРОЧНО — ДОГОВОР С ЧЕТЫРЬМЯ ПОТРЕБИТЕЛЯМИ. `TracksPanel`,
// `TrackListPanel`, `TrackListDialog` и снимок `use-track-list-snapshot` берут те же четыре `ref` и
// те же четыре действия. Переезд целиком внутри композабла: ни один из них не должен знать ни про
// секцию, ни про файл — иначе правило «что показать» размазалось бы по четырём местам.
import { effectScope, ref, shallowRef, watch, type EffectScope, type Ref } from 'vue'
import { isSameProjectPath } from './project-name-rules'
import { fileViewVersion, readFileView, writeFileView } from './file-view'
import { followProjectSection, writeProjectSectionFor, type SectionFollow, type SectionRead } from './use-project'
import {
  OVERALL_GRAPHS_DEFAULT,
  OVERALL_GRAPHS_TEMPLATE,
  decideOverallGraphs,
  parseOverallGraphsJson,
  type OverallGraphFlags,
  type OverallGraphsSnapshot,
} from './overall-graphs-state'
import { overallGraphById, overallGraphFlags, withOverallGraphFlags } from './overall-graph-registry'
import { isUiProfileApplied } from '../ui-profiles/ui-profile-mark'
import { provideViewInForce } from '../ui-profiles/view-in-force'
import { viewKey } from '../view-keys'

/** Общий (НЕ per-path) ключ умолчания редактора. Пути в нём нет и до NP5.4 не было — именно поэтому
 *  свёрнутость и была одна на все файлы. Экспортирован ради юнита: замок обязан читать ту же
 *  строку, что и код, а не свою копию. GCY4.3 (GCY-D22): имя — хоста, `<префикс>tracks-overall-folded`
 *  (у MindWave побайтно прежнее `mindwave-tracks-overall-folded`), строится в момент обращения. */
export const OVERALL_GRAPHS_STORAGE_KEY = (): string => viewKey(STORED_NAME)
const STORED_NAME = 'tracks-overall-folded'
/** NP-D9: имя секции проекта. */
export const OVERALL_GRAPHS_SECTION = 'overallGraphs'

export interface OverallGraphsState {
  readonly waveFolded: Ref<boolean>
  readonly spectrumFolded: Ref<boolean>
  readonly waveHidden: Ref<boolean>
  readonly spectrumHidden: Ref<boolean>
  toggleWaveFolded: () => void
  toggleSpectrumFolded: () => void
  setWaveHidden: (hidden: boolean) => void
  setSpectrumHidden: (hidden: boolean) => void
  // pcm-viz PCV3.1 (PCV-D9): то же по id записи реестра (`overall-graph-registry.ts`) — для всего, что
  // перебирает общие графики списком. Волна и спектр идут в те же четыре ref выше, прочие графики — в
  // карту снимка. Неизвестный id — ничего (чтение: «не свёрнут, не убран»).
  isFolded: (id: string) => boolean
  isHidden: (id: string) => boolean
  setFolded: (id: string, folded: boolean) => void
  setHidden: (id: string, hidden: boolean) => void
}

let shared: OverallGraphsState | null = null
/** Область синглтона: в ней живут ОБА наблюдателя (запись и восстановление). Отдельная и
 *  отцепленная — как у `useSharedGtrackLanes`: наблюдатель per-file состояния обязан пережить
 *  размонтирование AudioPage (вкладки хоста рендерятся без `<keep-alive>`). */
let sharedScope: EffectScope | null = null

/** Внутренняя половина синглтона: снять состояние и наложить его, не разбудив запись. */
interface OverallGraphsCore {
  readonly snapshot: () => OverallGraphsSnapshot
  readonly apply: (aSnapshot: OverallGraphsSnapshot) => void
}
let core: OverallGraphsCore | null = null

/** Путь открытого документа. Приходит ГЕТТЕРОМ от страницы (`bindOverallGraphsToProject`), а не
 *  чтением стора аудио здесь: этот модуль не знает ни Pinia, ни стора — тем же устройством, что
 *  `bindProjectPanelLayout`/`bindProjectViewState`, и по той же причине (правило запирается юнитом
 *  без Pinia). Геттер обновляется на каждом монтировании страницы, наблюдатели — нет. */
let filePathGetter: (() => string | null) | null = null
let watchersBound = false

/** Наложение значения (восстановление/заготовка) — НЕ правка владельца: писать в ответ нельзя. */
let applying = false
/** Окно между сменой файла и приехавшей секцией. В нём на экране состояние ПРЕДЫДУЩЕГО документа, и
 *  запись означала бы «положить чужое состояние в секцию нового файла». Та же страховка и по той же
 *  причине, что `restorePending` в `use-project-view-state.ts`. */
let restorePending = false
/** GAF1.1 (F-0167): слежение за секцией открытого документа; `sectionUnread` — чтение отказало и повторяется. */
let follow: SectionFollow | null = null
let sectionUnread = false
/**
 * QF13 (замечание 5 критика QF13): поля, которые владелец переключил, ПОКА восстановление ждало (с QF13
 * открытие проекта по «занят» повторяется секунды). Прежде такая правка выбрасывалась (писать нельзя), а
 * позднее восстановление накладывало записанное раньше поверх — скачок назад. Теперь поле владельца
 * остаётся его: восстановление кладёт своё только в нетронутые поля. В секцию правка ложится по полям
 * поверх записанного (follow.edit, GAF-D4), не дожидаясь экрана.
 */
let ownerEditsDuringRestore: Partial<OverallGraphsSnapshot> = {}
/**
 * Путь документа, который РОВНО СЕЙЧАС родился из заготовки (NP-D9). Метка живёт РОВНО ОДНО
 * восстановление — её снимает первое же следующее восстановление, чьим бы файлом оно ни было.
 *
 * Почему метка вообще нужна, хотя `applyOverallGraphsTemplate` секцию уже записал: запись идёт через
 * `writeProjectSectionFor`, а он сперва ждёт `getProjectForPath`. Открытие файла заводит СВОЙ такой
 * же запрос, и какой из двух вернётся первым — не определено. Проиграв гонку, восстановление
 * прочитало бы с сервера пустоту и уехало бы по ветке миграции, то есть подставило бы владельцу его
 * ГЛОБАЛЬНОЕ предпочтение вместо заготовки — ровно та беда, ради которой шаг и делается.
 */
let pendingTemplatePath: string | null = null

/** ui-profiles UIP-D15: у проекта со своим видом умолчание — его собственное, а не общее (file-view.ts). */
function readStored(aPath: string | null = filePathGetter?.() ?? null): OverallGraphsSnapshot | null {
  return parseOverallGraphsJson(readFileView(aPath, STORED_NAME))
}

function writeStored(aSnapshot: OverallGraphsSnapshot): void {
  writeFileView(filePathGetter?.() ?? null, STORED_NAME, JSON.stringify(aSnapshot))
}

/**
 * ui-profiles UIP-D12: чем открывается документ, родившийся из заготовки. Без профиля — NP-D9 (волна свёрнута);
 * после применения профиля — общим видом: человек выбрал его для всего, что ещё не имеет своего.
 */
function templateState(): OverallGraphsSnapshot {
  return isUiProfileApplied() ? readStored(null) ?? OVERALL_GRAPHS_DEFAULT : OVERALL_GRAPHS_TEMPLATE
}

export function useOverallGraphs(): OverallGraphsState {
  if (shared === null) {
    const scope = effectScope(true)
    shared = scope.run(() => {
      const waveFolded = ref(false)
      const spectrumFolded = ref(false)
      const waveHidden = ref(false)
      const spectrumHidden = ref(false)
      // PCV-D9: флаги прочих графиков реестра. Заменяется целиком (не правится на месте) — наблюдателю
      // записи хватает смены ссылки.
      const graphs = shallowRef<Readonly<Record<string, OverallGraphFlags>>>({})

      const snapshot = (): OverallGraphsSnapshot => ({
        wave: waveFolded.value,
        spectrum: spectrumFolded.value,
        waveHidden: waveHidden.value,
        spectrumHidden: spectrumHidden.value,
        // Без прочих графиков запись побайтно прежняя.
        ...(Object.keys(graphs.value).length === 0 ? {} : { graphs: graphs.value }),
      })
      const apply = (s: OverallGraphsSnapshot): void => {
        applying = true
        try {
          waveFolded.value = s.wave
          spectrumFolded.value = s.spectrum
          waveHidden.value = s.waveHidden
          spectrumHidden.value = s.spectrumHidden
          graphs.value = s.graphs ?? {}
        } finally {
          applying = false
        }
      }
      /** PCV-D9: флаги графика по id — из живых ref, чтобы читатели в computed отслеживали их. */
      const flagsOf = (id: string): OverallGraphFlags | null => {
        const graph = overallGraphById(id)
        return graph === undefined ? null : overallGraphFlags(snapshot(), graph)
      }
      const setFlags = (id: string, patch: Partial<OverallGraphFlags>): void => {
        const graph = overallGraphById(id)
        if (graph === undefined) return
        const current = snapshot()
        const next = withOverallGraphFlags(current, graph, { ...overallGraphFlags(current, graph), ...patch })
        waveFolded.value = next.wave
        spectrumFolded.value = next.spectrum
        waveHidden.value = next.waveHidden
        spectrumHidden.value = next.spectrumHidden
        if (next.graphs !== current.graphs) graphs.value = next.graphs ?? {}
      }
      core = { snapshot, apply }
      provideViewInForce('tracks-overall-folded', () => JSON.stringify(snapshot()))

      // Первая отрисовка до всякого файла — общее умолчание редактора. Это и есть прежнее поведение
      // композабла; секция открытого документа перекроет его восстановлением.
      const stored = readStored()
      if (stored !== null) apply(stored)

      // ЕДИНСТВЕННЫЙ ПИСАТЕЛЬ, и пишет он ТОЛЬКО правку владельца. Оба адреса сразу — как у
      // `gtrackLanes.persist()` и у секции `waveform` (PR2.3): localStorage остаётся умолчанием
      // редактора для файлов без своей секции, секция — состоянием этого документа.
      //
      // `flush: 'sync'` — НЕ УКРАШЕНИЕ, А УСЛОВИЕ РАБОТЫ ФЛАЖКА `applying`. При умолчательном
      // `flush: 'pre'` обработчик выполняется в СЛЕДУЮЩЕМ такте, когда `applying` уже снят, — то
      // есть флажок не задерживает ничего. У соседних привязок (`use-project-view-state.ts`,
      // `use-project-panel-layout.ts`) это безобидно: там обратная запись уходит в ТУ ЖЕ секцию ТОГО
      // ЖЕ файла и лишь повторяет только что прочитанное. Здесь второй адрес — ОБЩИЙ ключ
      // localStorage, и та же обратная запись сделала бы умолчанием редактора состояние
      // последнего открытого документа. Это и есть отменяемая шагом беда, только с другого конца.
      watch([waveFolded, spectrumFolded, waveHidden, spectrumHidden, graphs], ([aWave, aSpectrum, aWaveHidden, aSpectrumHidden, aGraphs], aPrev) => {
        if (applying) return
        if (restorePending) {
          // QF13: правка владельца в окне ожидания — запомнить поле (запишется с восстановлением).
          const [prevWave, prevSpectrum, prevWaveHidden, prevSpectrumHidden, prevGraphs] = aPrev
          const edited: Partial<OverallGraphsSnapshot> = {
            ...(aWave !== prevWave ? { wave: aWave } : {}),
            ...(aSpectrum !== prevSpectrum ? { spectrum: aSpectrum } : {}),
            ...(aWaveHidden !== prevWaveHidden ? { waveHidden: aWaveHidden } : {}),
            ...(aSpectrumHidden !== prevSpectrumHidden ? { spectrumHidden: aSpectrumHidden } : {}),
            // PCV-D9: карта прочих графиков — по тому же правилу, целиком (правок в ней в окне ожидания — единицы).
            ...(aGraphs !== prevGraphs ? { graphs: aGraphs } : {}),
          }
          ownerEditsDuringRestore = { ...ownerEditsDuringRestore, ...edited }
          const editorDefault = readStored() ?? OVERALL_GRAPHS_DEFAULT
          for (const [field, value] of Object.entries(edited)) {
            follow?.edit(field, (aStored) => ({ ...(typeof aStored === 'object' && aStored !== null ? aStored : editorDefault), [field]: value }))
          }
          // Секция может не прочитаться до конца сеанса — второй адрес правки ждать её не должен.
          if (sectionUnread) writeStored(snapshot())
          return
        }
        const s = snapshot()
        writeStored(s)
        const path = filePathGetter?.() ?? null
        if (path !== null) writeProjectSectionFor(path, OVERALL_GRAPHS_SECTION, s)
      }, { flush: 'sync' })

      return {
        waveFolded,
        spectrumFolded,
        waveHidden,
        spectrumHidden,
        toggleWaveFolded: () => { waveFolded.value = !waveFolded.value },
        toggleSpectrumFolded: () => { spectrumFolded.value = !spectrumFolded.value },
        setWaveHidden: (hidden: boolean) => { waveHidden.value = hidden },
        setSpectrumHidden: (hidden: boolean) => { spectrumHidden.value = hidden },
        isFolded: (id: string) => flagsOf(id)?.folded ?? false,
        isHidden: (id: string) => flagsOf(id)?.hidden ?? false,
        setFolded: (id: string, folded: boolean) => setFlags(id, { folded }),
        setHidden: (id: string, hidden: boolean) => setFlags(id, { hidden }),
      }
    }) ?? null
    if (shared === null) throw new Error('useOverallGraphs: initialisation failed')
    sharedScope = scope
  }
  return shared
}

/**
 * Восстановление для пути: секция → localStorage → умолчание, и заготовка старше всех трёх.
 *
 * Значение накладывается ВСЕГДА, включая ветку умолчания, и это отличие от
 * `bindProjectPanelLayout` намеренное: там файл без своей раскладки НАСЛЕДУЕТ текущую, здесь
 * наследовать нечего — состояние предыдущего документа обязано уйти с экрана вместе с ним.
 */
function restoreForPath(aPath: string | null): void {
  follow?.stop()
  follow = null
  sectionUnread = false
  // Метку снимаем СРАЗУ и безусловно: она живёт одно восстановление, чьим бы файлом оно ни было.
  const template = isSameProjectPath(pendingTemplatePath, aPath) ? templateState() : null
  pendingTemplatePath = null
  if (aPath === null) {
    restorePending = false
    return
  }

  restorePending = true
  // QF13: правки, сделанные в окне ПРЕЖНЕГО восстановления, принадлежали прежнему файлу.
  ownerEditsDuringRestore = {}
  // Обгон (файл сменился, пока летел ответ) отсекает само слежение: прежнее остановлено выше.
  follow = followProjectSection(aPath, OVERALL_GRAPHS_SECTION, (read) => {
    if (aPath === (filePathGetter?.() ?? null)) applyRestored(aPath, read, template)
  })
}

/**
 * Показать прочитанное. Зовётся один раз — или дважды, если первое чтение отказало (F-0167): тогда на
 * экране умолчание редактора, ничего не пишется, `restorePending` остаётся поднятым (правка владельца
 * идёт по полям, поверх записанного), а второй вызов приносит само значение.
 */
function applyRestored(aPath: string, aRead: SectionRead, aTemplate: OverallGraphsSnapshot | null): void {
  sectionUnread = aRead.state === 'failed'
  const decision = decideOverallGraphs({
    section: aRead.state === 'value' ? aRead.value : null,
    sectionUnread,
    stored: readStored(),
    template: aTemplate,
  })
  // QF13: поля, которые владелец переключил, пока ждали, — его; восстановление кладёт только прочие.
  const owned = ownerEditsDuringRestore
  const ownerEdited = Object.keys(owned).length > 0
  const state: OverallGraphsSnapshot = { ...decision.state, ...owned }
  core?.apply(state)
  if (sectionUnread && aTemplate === null) {
    if (ownerEdited) writeStored(state)
    return
  }
  // Значение известно (или документ родился из заготовки, и прошлого у него нет): с этой секунды правка
  // пишет секцию целиком, как обычно. Флажок снимается на каждом исходе, который сюда дошёл: забытый
  // остановил бы запись свёрнутости до конца сеанса — молча.
  ownerEditsDuringRestore = {}
  restorePending = false
  sectionUnread = false
  follow?.stop()
  if (ownerEdited) {
    // Правка владельца — как любая его правка: оба адреса (секция файла и умолчание редактора).
    writeStored(state)
    writeProjectSectionFor(aPath, OVERALL_GRAPHS_SECTION, state)
  } else if (decision.persist !== null) {
    // Одноразовая миграция (и засев заготовки): экран уже показывает это значение — запись лишь
    // делает его принадлежностью проекта. Порядок тот же, что у `gtrackLanes` (:1360).
    writeProjectSectionFor(aPath, OVERALL_GRAPHS_SECTION, decision.persist)
  }
}

/**
 * Привязать синглтон к открытому документу. Зовётся из `AudioPage` рядом с
 * `bindProjectViewState`/`bindProjectPanelLayout`.
 *
 * Наблюдатель заводится ОДИН РАЗ и в области синглтона, а не в области страницы: страница
 * монтируется заново на каждый заход на вкладку «Аудио», и наблюдатель, заведённый в её области,
 * умирал бы вместе с ней (а второе монтирование заводило бы второго писателя). Геттер при этом
 * обновляется каждым вызовом — он замыкается на стор аудио того монтирования, которое живо сейчас.
 */
export function bindOverallGraphsToProject(aOptions: { readonly filePath: () => string | null }): void {
  useOverallGraphs()
  filePathGetter = aOptions.filePath
  if (watchersBound) return
  watchersBound = true
  sharedScope?.run(() => {
    watch([() => filePathGetter?.() ?? null, () => fileViewVersion(filePathGetter?.() ?? null)] as const, ([path]) => restoreForPath(path))
  })
}

/**
 * NP-D9: документ РОВНО СЕЙЧАС записан из заготовки — показать её раскладку общих блоков и сделать
 * её значением проекта.
 *
 * Зовут это ДВОЕ, и оба — те, кто дёргал ручку и потому единственные, кто знает факт: старт
 * программы при `created === true` (`stores/startup-project.ts`) и «Очистить»
 * (`stores/project-new.ts`). Ни сервер, ни слой восстановления этого знать не могут: сервер о
 * раскладке интерфейса не знает и не должен, а на диске заготовка неотличима от файла, который
 * владелец случайно довёл до того же содержимого.
 *
 * localStorage НЕ ТРОГАЕТСЯ — в этом весь шаг: свёрнутая волна заготовки не имеет права стать
 * свёрнутой волной во всех остальных файлах владельца.
 */
export function applyOverallGraphsTemplate(aPath: string): void {
  // НАРУЖУ НЕ ЛЕТИТ НИЧЕГО, и это условие, а не вежливость. Зовут отсюда СТАРТ ПРОГРАММЫ и кнопку
  // «Очистить»: у первого бросок оборвал бы инициализацию страницы (память «Новая ручка ломает
  // mounted» — владелец увидел это как «не работает мышка»), у второй — оставил бы владельца с уже
  // переписанным файлом и незакрытой формой. Раскладка двух блоков не стоит ни того, ни другого.
  try {
    useOverallGraphs()
    // Восстановление, летящее сейчас (для любого файла), заготовку перебить не должно.
    follow?.stop()
    follow = null
    sectionUnread = false
    restorePending = false
    ownerEditsDuringRestore = {}
    pendingTemplatePath = aPath
    core?.apply(templateState())
    storeOverallGraphsTemplate(aPath)
  } catch (error) {
    console.warn('[overall-graphs] раскладка заготовки не поставлена:', error)
  }
}

/**
 * NP7.15 (NP-D44): раскладка заготовки общих блоков в СЕКЦИЮ документа — и только туда.
 *
 * Половина `applyOverallGraphsTemplate`, годная для документа, который НЕ на экране: «Сохранить
 * как…» у noname сбрасывает его уже после ухода редактора в копию. Ни экрана (там копия — наложить
 * на неё заготовку значило бы перекроить чужой вид), ни метки (её снимет восстановление копии), ни
 * сброса летящего восстановления (оно — копии) здесь нет. Общий ключ localStorage не трогается по
 * той же причине, что и у полной версии. Следующее открытие noname — в этом сеансе или после
 * перезапуска — читает секцию первой (`decideOverallGraphs`: секция старше localStorage).
 */
export function storeOverallGraphsTemplate(aPath: string): void {
  try {
    writeProjectSectionFor(aPath, OVERALL_GRAPHS_SECTION, templateState())
  } catch (error) {
    console.warn('[overall-graphs] раскладка заготовки не записана:', error)
  }
}

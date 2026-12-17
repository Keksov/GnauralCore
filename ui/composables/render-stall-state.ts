// score-levels-wait SLW1.6 (SLW-D13, D15, D18; F-0144) — СОСТОЯНИЕ ЗАВИСШИХ И ОСТАНОВЛЕННЫХ РЕНДЕРОВ И ЕДИНЫЙ ДИАЛОГ.
//
// Сервер (SLW1.4) публикует в ws-тему "ui" событие `render_status` по КЛЮЧУ СОДЕРЖИМОГО рендера (SLW-D14):
// `retrying` — движок завис, сервер его погасил и повторяет сам; `stopped` — погашен «Остановить всё», отметка стоит;
// `cleared` — строки с этими ключами больше нет (рендер дошёл, отметку сняли, файл правили, «Перерисовать всё»). При
// открытии сокета он присылает снимок всех текущих `retrying` и `stopped`.
//
// Здесь — ОДНО состояние на приложение (строка на ключ) и всё, что из него следует:
//   * единый модальный диалог (треб. 7 владельца, SLW-D15): открывается сам на первом зависании, пока есть хоть один
//     `retrying` — не закрывается (persistent; выход — «Остановить всё» или дождаться повторов), строк не осталось —
//     закрывается сам; одни `stopped` — «Запустить снова», «Перерисовать всё», «Закрыть». Ставится плагином компонента
//     (`installRenderStallDialog`, как write-retry-notice.ts — глобально, не страницей) и только в главном окне: окно
//     панели (`#/panel/<id>`, panelHostRoute) его не ставит, его места показа пишут состояние текстом;
//   * места показа потребителей (волны, спектр, миникарта, общие стопки — `useRenderStallPlace`): «рендер завис» /
//     «остановлено» в рамке своего графика (решение владельца 2026-12-17: «In the graph's own frame»), щелчок по
//     «остановлено» открывает диалог; на `cleared` своего ключа (или «Перерисовать всё» своего файла) — одно повторное
//     открытие существующим путём перезагрузки компонента.
// Стор уровней партитуры узнаёт `cleared` сам (`solo-levels-store.ts`, SLW1.5); экспорт — разовый жест, по `cleared`
// не повторяется (SLW-D15).
import { computed, onScopeDispose, shallowReactive, type ComputedRef } from 'vue'

import type { RenderStallDiagnostics, RenderStatusEvent } from '../protocol/audio'
import { RENDER_STOPPED_CODE } from '../protocol/audio'
import { projectPathKey } from './project-name-rules'

export type RenderStallRowState = 'retrying' | 'stopped'

/** Строка диалога: диагностика сервера (все четыре группы) и состояние. */
export interface RenderStallRow extends RenderStallDiagnostics {
  readonly state: RenderStallRowState
}

export interface RenderClearedNotice {
  readonly filePath: string
  readonly keys: readonly string[]
  readonly redraw: boolean
}

/** Команды диалога (ws, claims GnauralCore `server-ws.ts`). */
export type RenderStallCommand =
  | { readonly type: 'render_stop_all' }
  | { readonly type: 'render_restart_all' }
  | { readonly type: 'render_redraw'; readonly filePath: string }

/** Что плагин даёт диалогу. Всё — функциями: вызываются в момент действия (окно, активный файл, сокет). */
export interface RenderStallDialogDeps {
  /** Окно отсоединённой панели (`#/panel/<id>`) — диалога в нём нет. */
  readonly isPanelWindow: () => boolean
  /** Показать диалог; возвращает функцию, которая его убирает. */
  readonly show: () => () => void
  readonly send: (aCommand: RenderStallCommand) => void
  /** Путь активного файла главного окна — для «Перерисовать всё» (SLW-D18); нет файла — `null`. */
  readonly activeFilePath: () => string | null
}

const rows = shallowReactive(new Map<string, RenderStallRow>())
const clearedListeners = new Set<(aNotice: RenderClearedNotice) => void>()

let deps: RenderStallDialogDeps | null = null
let hideDialog: (() => void) | null = null
/** «Закрыть» (или Esc у одних остановленных) — диалог не открывается сам, пока не случится НОВОЕ зависание. */
let closedByUser = false

/** Набор голосов в форме сервера: `mix` или `solo:<id,…>` (по возрастанию, без повторов). */
export function renderSetOf(aSoloVoiceIds?: readonly number[] | null): string {
  if (aSoloVoiceIds === undefined || aSoloVoiceIds === null || aSoloVoiceIds.length === 0) return 'mix'
  return `solo:${[...new Set(aSoloVoiceIds)].sort((a, b) => a - b).join(',')}`
}

/** Набор строки — тот, что показывает потребитель? Микс сервер может пометить заглушёнными голосами (`mix|…`). */
function sameSet(aRowSet: string, aSet: string): boolean {
  if (aSet === 'mix') return aRowSet === 'mix' || aRowSet.startsWith('mix|')
  return aRowSet === aSet
}

/** Строки в порядке появления. */
export function renderStallRows(): readonly RenderStallRow[] {
  return [...rows.values()]
}

/** Состояние рендера, который ждёт потребитель (файл + набор): для «рендер завис» в его месте показа. */
export function renderStallFor(aFilePath: string | null | undefined, aSet: string): RenderStallRowState | null {
  if (aFilePath === null || aFilePath === undefined || aFilePath === '') return null
  const file = projectPathKey(aFilePath)
  let found: RenderStallRowState | null = null
  for (const row of rows.values()) {
    if (projectPathKey(row.filePath) !== file || !sameSet(row.set, aSet)) continue
    if (row.state === 'retrying') return 'retrying'
    found = 'stopped'
  }
  return found
}

/** Подписка на `cleared` (места показа потребителей). Возвращает отписку. */
export function onRenderCleared(aListener: (aNotice: RenderClearedNotice) => void): () => void {
  clearedListeners.add(aListener)
  return () => { clearedListeners.delete(aListener) }
}

/** Событие сервера → состояние (обработчик ws — `handleRenderStatusEvent`, ws-routes.ts). */
export function applyRenderStatus(aEvent: RenderStatusEvent): void {
  if (aEvent.state === 'cleared') {
    for (const key of aEvent.keys) rows.delete(key)
    const notice: RenderClearedNotice = { filePath: aEvent.filePath, keys: aEvent.keys, redraw: aEvent.redraw }
    for (const listener of [...clearedListeners]) {
      try {
        listener(notice)
      } catch (aError) {
        console.error('[render-stall] обработчик cleared упал', aError)
      }
    }
  } else {
    const { type: _type, state, ...diagnostics } = aEvent
    const before = rows.get(aEvent.key)
    // Новое зависание (новый ключ или остановленный снова завис) открывает диалог сам, даже после «Закрыть».
    if (state === 'retrying' && before?.state !== 'retrying') closedByUser = false
    rows.set(aEvent.key, { ...diagnostics, state })
  }
  evaluateDialog()
}

/** Новое подключение: снимок открытия пришлёт текущее заново; строки прежнего сокета могли устареть. */
export function resetRenderStall(): void {
  rows.clear()
  evaluateDialog()
}

/** Вид диалога из строк: заголовок, кнопки, закрываемость (SLW-D15). */
export interface RenderStallView {
  readonly mode: 'none' | 'retrying' | 'stopped'
  readonly count: number
  /** Есть хоть один `retrying`: Esc, щелчок мимо и крестика нет. */
  readonly persistent: boolean
  readonly stopAll: boolean
  readonly restartAll: boolean
  readonly redrawAll: boolean
  readonly close: boolean
}

export function renderStallView(aRows: readonly RenderStallRow[]): RenderStallView {
  if (aRows.length === 0) {
    return { mode: 'none', count: 0, persistent: false, stopAll: false, restartAll: false, redrawAll: false, close: false }
  }
  if (aRows.some((aRow) => aRow.state === 'retrying')) {
    return { mode: 'retrying', count: aRows.length, persistent: true, stopAll: true, restartAll: false, redrawAll: true, close: false }
  }
  return { mode: 'stopped', count: aRows.length, persistent: false, stopAll: false, restartAll: true, redrawAll: true, close: true }
}

type Translate = (aKey: string, aParams?: Record<string, unknown>) => string

const fileName = (aPath: string): string => aPath.split(/[\\/]/).pop() ?? aPath
const num = (aValue: number | null): string => (aValue === null ? '—' : String(aValue))

/** Строка диагностики по группам (треб. 7: все четыре группы). Переводчик назван `t` — key-references.test.ts. */
export function renderStallRowText(aRow: RenderStallRow, t: Translate): {
  readonly what: string
  readonly where: string
  readonly progress: string
  readonly tech: string
  readonly state: string
} {
  const set = aRow.set === 'mix' || aRow.set.startsWith('mix|')
    ? t('audio.renderStallSetMix')
    : t('audio.renderStallSetSolo', { ids: aRow.set.replace(/^solo:/u, '') })
  const kind = aRow.kind === 'chunk'
    ? t('audio.renderStallKindChunk', {
      from: aRow.rangeSec === null ? '—' : aRow.rangeSec[0].toFixed(1),
      to: aRow.rangeSec === null ? '—' : aRow.rangeSec[1].toFixed(1),
    })
    : aRow.kind === 'export' ? t('audio.renderStallKindExport') : t('audio.renderStallKindFull')
  return {
    what: t('audio.renderStallWhat', { file: fileName(aRow.filePath), kind, set }),
    where: t('audio.renderStallWhere', { stage: aRow.stage ?? '—', what: aRow.what ?? '—' }),
    progress: t('audio.renderStallProgress', {
      attempt: String(aRow.attempt),
      stalled: String(Math.round(aRow.stalledSec)),
      elapsed: String(Math.round(aRow.elapsedSec)),
    }),
    tech: t('audio.renderStallTech', { pid: num(aRow.pid), serial: num(aRow.serial), done: num(aRow.done), total: num(aRow.total) }),
    state: aRow.state === 'retrying' ? t('audio.renderStallStateRetrying') : t('audio.renderStallStateStopped'),
  }
}

/** Вся диагностика текстом — «Скопировать». Путь файла полный: по нему ищут. */
export function renderStallDiagnosticsText(aRows: readonly RenderStallRow[], t: Translate): string {
  return aRows.map((aRow) => {
    const text = renderStallRowText(aRow, t)
    return [`${text.what} — ${text.state}`, aRow.filePath, text.where, text.progress, text.tech, `key=${aRow.key}`].join('\n')
  }).join('\n\n')
}

// ---------- диалог (плагин) ----------

/** Окно отсоединённой панели — маршрут `#/panel/<id>` (HostKitCore panelHostRoute): там диалога нет (SLW-D15). */
export const isPanelWindowHash = (aHash: string): boolean => aHash.startsWith('#/panel/')

/** Ставит диалог; один раз на приложение (повторная установка заменяет зависимости). */
export function installRenderStallDialog(aDeps: RenderStallDialogDeps): void {
  deps = aDeps
  evaluateDialog()
}

/** Открыт ли диалог (замки и пробы). */
export function renderStallDialogShown(): boolean {
  return hideDialog !== null
}

function showDialog(): void {
  if (deps === null || hideDialog !== null || deps.isPanelWindow()) return
  hideDialog = deps.show()
}

function evaluateDialog(): void {
  if (deps === null) return
  const view = renderStallView(renderStallRows())
  if (view.mode === 'none') {
    closeDialog()
    return
  }
  if (view.mode === 'retrying' && !closedByUser) showDialog()
}

function closeDialog(): void {
  const hide = hideDialog
  hideDialog = null
  if (hide !== null) hide()
}

/** Надпись «остановлено» в месте показа потребителя — диалог снова. */
export function openRenderStallDialog(): void {
  if (rows.size === 0) return
  closedByUser = false
  showDialog()
}

/** Диалог ушёл сам (Esc / щелчок мимо у одних остановленных, «Закрыть»): отметки остаются, команды нет. */
export function renderStallDialogHidden(): void {
  if (hideDialog === null) return
  hideDialog = null
  closedByUser = true
}

/** «Закрыть» — только у одних остановленных. */
export function renderStallClose(): void {
  if (renderStallView(renderStallRows()).close) {
    closedByUser = true
    closeDialog()
  }
}

export function renderStallStopAll(): void {
  deps?.send({ type: 'render_stop_all' })
}

export function renderStallRestartAll(): void {
  deps?.send({ type: 'render_restart_all' })
}

/** «Перерисовать всё» — файл главного окна (SLW-D18); нет активного файла — команды нет. */
export function renderStallRedrawAll(): boolean {
  const filePath = deps?.activeFilePath() ?? null
  if (deps === null || filePath === null || filePath === '') return false
  deps.send({ type: 'render_redraw', filePath })
  return true
}

/** Замки: состояние модуля в исходное (bun test делит модули между файлами). */
export function resetRenderStallForTests(): void {
  rows.clear()
  clearedListeners.clear()
  deps = null
  hideDialog = null
  closedByUser = false
}

// ---------- место показа потребителя ----------

/** Отказ потребителя: код и ключ из сообщения сервера (`spectrogram:error`, HTTP-отказ). */
export interface RenderFailure {
  readonly code: string | null
  readonly key: string | null
}

export const NO_RENDER_FAILURE: RenderFailure = { code: null, key: null }

/** Код и ключ из отказа сервера (`spectrogram:error`, тело HTTP-отказа); нет полей — прочий сбой. */
export function renderFailureOf(aMessage: { readonly code?: string | null; readonly key?: string | null }): RenderFailure {
  return { code: aMessage.code ?? null, key: aMessage.key ?? null }
}

export interface RenderStallPlace {
  /** Что писать в рамке графика: `retrying` — «рендер завис», `stopped` — «остановлено» (щелчок — диалог); `null` — ничего. */
  readonly state: ComputedRef<RenderStallRowState | null>
  readonly open: () => void
}

/**
 * Место показа потребителя (SLW-D13, D15; решение владельца 2026-12-17 — в рамке своего графика).
 * `failure` — последний отказ потребителя (код и ключ); `loading` — ждёт ли он рендер сейчас. `reopen` — его
 * существующий путь перезагрузки: зовётся ОДИН раз на `cleared` своего ключа (отказ «остановлено») или на «Перерисовать
 * всё» своего файла. Подписка снимается с областью (размонтирование компонента).
 */
export function useRenderStallPlace(aOptions: {
  readonly filePath: () => string | null | undefined
  readonly soloVoiceIds: () => readonly number[] | null | undefined
  readonly failure: () => RenderFailure
  readonly loading: () => boolean
  readonly reopen: () => void
}): RenderStallPlace {
  const state = computed<RenderStallRowState | null>(() => {
    const failure = aOptions.failure()
    if (failure.code === RENDER_STOPPED_CODE) return 'stopped'
    if (!aOptions.loading()) return null
    return renderStallFor(aOptions.filePath(), renderSetOf(aOptions.soloVoiceIds()))
  })
  const stop = onRenderCleared((aNotice) => {
    const failure = aOptions.failure()
    const mine = failure.code === RENDER_STOPPED_CODE && failure.key !== null && aNotice.keys.includes(failure.key)
    const filePath = aOptions.filePath()
    const redrawn = aNotice.redraw && filePath !== null && filePath !== undefined && filePath !== ''
      && projectPathKey(filePath) === projectPathKey(aNotice.filePath)
    if (mine || redrawn) aOptions.reopen()
  })
  onScopeDispose(stop)
  return { state, open: openRenderStallDialog }
}

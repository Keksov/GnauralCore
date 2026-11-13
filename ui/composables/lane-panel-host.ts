// lane-panel LNP2.3 (LNP-D8, LNP-D12): откуда панель «Дорожки» берёт снимок и куда отдаёт действия.
//
// Панель одна на страницу (TrackListDialog в окне, TrackListRemote в отсоединённом окне через родителя), а слой дорожек —
// у КАЖДОЙ вкладки редактора свой (editor-tabs, по экземпляру TracksPanel на вкладку). Всё, что нужно снимку, уже
// посчитано в панели вкладки: её слой gtracks, доступность общих графиков (PCV3.2), сохранённый порядок блоков вкладки
// (graphLayout), mute из её расписания, правило «какой голос уберёт «Удалить голос»» (NP-D13), посев авто-окна (SA3.1).
// Поэтому TracksPanel РЕГИСТРИРУЕТ здесь вход сборщика и контекст применителя — те же, которыми пользуется её меню-глаз
// (LNP2.2), — а панель «Дорожки» читает их у АКТИВНОЙ вкладки. Второй копии этой логики нет; смена вкладки меняет
// источник сама (риск плана «смена вкладки при открытой панели»).
import { computed, effectScope, shallowRef, watch, type ComputedRef } from 'vue'

import type { LanePanelActionContext } from './lane-panel-actions'
import { applyLanePanelAction } from './lane-panel-actions'
import { buildLanePanelSnapshot, type LanePanelAction, type LanePanelBuildInput, type LanePanelSnapshot } from './lane-panel-model'
import {
  refreshLanePanelSelectionMemo,
  resolvedLanePanelSelection,
  type LanePanelSelectionScope,
} from './lane-panel-selection'

/** Что регистрирует панель вкладки. Геттеры — реактивные (читаются внутри computed). */
export interface LanePanelHost {
  /** Вход сборщика снимка без выбора (выбор — синглтон). */
  readonly input: () => Omit<LanePanelBuildInput, 'selection'>
  /** Документ для выбора строки (файл, дорожки, общие графики документа). */
  readonly scope: () => LanePanelSelectionScope
  /** Контекст применителя — тот же, что у меню-глаза этой вкладки. */
  readonly ctx: LanePanelActionContext
}

interface Entry {
  readonly host: LanePanelHost
  readonly active: () => boolean
}

const entries = shallowRef<readonly Entry[]>([])

/** TracksPanel вкладки: зарегистрироваться; `aActive` — реактивный признак «эта вкладка показана». Вернёт отписку. */
export function registerLanePanelHost(aHost: LanePanelHost, aActive: () => boolean): () => void {
  const entry: Entry = { host: aHost, active: aActive }
  entries.value = [...entries.value, entry]
  return () => {
    entries.value = entries.value.filter((aE) => aE !== entry)
  }
}

/** Хост активной вкладки; нет активной панели вкладки — `null`. */
export const activeLanePanelHost: ComputedRef<LanePanelHost | null> = computed(
  () => entries.value.find((aE) => aE.active())?.host ?? null,
)

const EMPTY_SNAPSHOT: LanePanelSnapshot = {
  isGnaural: false, rows: [], voices: [], selection: null, form: null, overallForm: null, allLanesHidden: false,
}

let refreshWatcherStarted = false

/**
 * Реактивный снимок панели по активной вкладке. Память выбора догоняет документ (LNP-D12) на каждой смене его дорожек —
 * наблюдатель один на модуль (заводится при первом обращении; панель может быть и в окне, и родителем отсоединённого).
 */
export function useLanePanelSnapshot(): ComputedRef<LanePanelSnapshot> {
  if (!refreshWatcherStarted) {
    refreshWatcherStarted = true
    // Отсоединённая область: наблюдатель не должен умереть вместе с компонентом, который спросил первым.
    effectScope(true).run(() => {
      watch(() => activeLanePanelHost.value?.scope() ?? null, (aScope) => {
        if (aScope !== null) refreshLanePanelSelectionMemo(aScope)
      }, { flush: 'sync' })
    })
  }
  return computed<LanePanelSnapshot>(() => {
    const host = activeLanePanelHost.value
    if (host === null) return EMPTY_SNAPSHOT
    return buildLanePanelSnapshot({ ...host.input(), selection: resolvedLanePanelSelection(host.scope()) })
  })
}

/**
 * Применить действие панели к АКТИВНОЙ вкладке — тем же применителем и контекстом, что её меню-глаз. Подтверждения
 * (зафиксировать preparse) уже решены адаптером, поймавшим жест. `aOnFixed` — уведомление адаптера.
 */
export function applyLanePanelActionToActiveHost(aAction: LanePanelAction, aOnFixed?: () => void): void {
  const host = activeLanePanelHost.value
  if (host === null) return
  applyLanePanelAction(aAction, aOnFixed === undefined ? host.ctx : { ...host.ctx, onFixed: aOnFixed })
}

/** Шов для замков: реестр пуст. Продакшен не зовёт. */
export function resetLanePanelHostsForTests(): void {
  entries.value = []
}

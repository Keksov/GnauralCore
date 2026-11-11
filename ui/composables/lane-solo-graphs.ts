// lane-panel LNP2.1 (LNP-D4, LNP-D8): правила «Аудио-графиков» дорожки — какие соло-графики у неё есть,
// показаны ли они, какие чипы читаются выключенными, и что делает клик по чипу / по флажку «Отображать графики».
//
// Жили в TracksPanel.vue (laneSoloSlots / laneSoloGraphsShown / laneSoloHiddenParts / onLaneSoloPart /
// setLaneSoloGraphsShown — LS4.2, LS5.3, LS-D16). Форма дорожки теперь одна на два места (меню-глаз трекбара и
// панель «Дорожки», в том числе отсоединённая), и её снимок с применителем живут вне экземпляра панели — поэтому
// правила вынесены сюда ЧИСТЫМИ: без Vue, без gtracks, с планом операций вместо вызовов. Применитель
// (`lane-panel-actions.ts`) исполняет план; TracksPanel переходит на этот модуль в LNP2.2.
import { soloPartSlot, toggleSoloPart, type SoloPart } from './lane-solo-audio'
import type { GTrackSoloMode } from './use-gtrack-lanes'

/** Слот соло-графика под дорожкой. «Волна+Спектр» (overlay) живёт в слоте спектра (VS4.6). */
export type SoloSlot = 'wave' | 'spectrum'

/** То из дорожки, что нужно правилам. Поля — как у разрешённой дорожки (умолчания уже подставлены). */
export interface LaneSoloGraphsInput {
  readonly soloMode: GTrackSoloMode
  readonly voiceIds: readonly number[]
  readonly soloWaveHidden: boolean
  readonly soloSpectrumHidden: boolean
}

/** Есть ли у дорожки соло-график вообще: режим не «выкл», документ — расписание, в дорожке есть голоса. */
export function laneSoloActive(aLane: LaneSoloGraphsInput, aIsGnaural: boolean): boolean {
  return aLane.soloMode !== 'off' && aIsGnaural && aLane.voiceIds.length > 0
}

/** LS-D16: какие флаги скрытия реально используют аудио-графики дорожки — по одному soloMode, без размещения. */
export function laneSoloSlots(aLane: LaneSoloGraphsInput, aIsGnaural: boolean): SoloSlot[] {
  if (!laneSoloActive(aLane, aIsGnaural)) return []
  const out: SoloSlot[] = []
  if (aLane.soloMode === 'wave' || aLane.soloMode === 'both') out.push('wave')
  if (aLane.soloMode === 'spectrum' || aLane.soloMode === 'both' || aLane.soloMode === 'overlay') out.push('spectrum')
  return out
}

function slotHidden(aLane: LaneSoloGraphsInput, aSlot: SoloSlot): boolean {
  return aSlot === 'wave' ? aLane.soloWaveHidden : aLane.soloSpectrumHidden
}

/** LS4.2: флажок «Отображать графики» — хоть один настроенный соло-график дорожки на экране. */
export function laneSoloGraphsShown(aLane: LaneSoloGraphsInput, aIsGnaural: boolean): boolean {
  return laneSoloSlots(aLane, aIsGnaural).some((aSlot) => !slotHidden(aLane, aSlot))
}

/**
 * LS5.3: чипы, чей график скрыт СВОИМ глазом, — читаются выключенными (и остаются кликабельными). Скрыть можно только
 * существующий график: устаревший soloSpectrumHidden от прежнего режима не гасит «Спектр», пока его нет.
 */
export function laneSoloHiddenParts(aLane: LaneSoloGraphsInput, aIsGnaural: boolean): SoloPart[] {
  const slots = laneSoloSlots(aLane, aIsGnaural)
  const out: SoloPart[] = []
  if (slots.includes('wave') && aLane.soloWaveHidden) out.push('wave')
  if (slots.includes('spectrum') && aLane.soloSpectrumHidden) out.push('spectrum', 'overlay')
  return out
}

/** Одна операция плана — ровно один сеттер дорожки (или посев окна у хозяина). */
export type LaneSoloOp =
  | { readonly kind: 'set-solo'; readonly mode: GTrackSoloMode }
  | { readonly kind: 'set-slot-hidden'; readonly slot: SoloSlot; readonly hidden: boolean }
  /** SA3.1 (SA-D7): разовый посев авто-окна БПФ — его может сделать только хозяин (частота дискретизации, общее окно). */
  | { readonly kind: 'seed-auto-window' }

/**
 * LS5.3: клик по чипу = «этот график на экране» / «нет». Включение снимает и флаг скрытия его слота — иначе чип,
 * читавшийся выключенным из-за скрытия, загорелся бы и всё равно ничего не показал. Включение спектра (в любом виде)
 * просит разовый посев авто-окна (SA3.1).
 */
export function planLaneSoloPart(aLane: LaneSoloGraphsInput, aPart: SoloPart, aOn: boolean): LaneSoloOp[] {
  const nextMode = toggleSoloPart(aLane.soloMode, aPart, aOn)
  const ops: LaneSoloOp[] = [{ kind: 'set-solo', mode: nextMode }]
  if (aOn) ops.push({ kind: 'set-slot-hidden', slot: soloPartSlot(aPart), hidden: false })
  if (aOn && (nextMode === 'spectrum' || nextMode === 'both' || nextMode === 'overlay')) ops.push({ kind: 'seed-auto-window' })
  return ops
}

/**
 * LS-D16: флажок «Отображать графики». Без единого настроенного графика флажок был бы мёртвым — включение сеет
 * умолчание (волну), то же правило «показ не даёт пустоты», что у VS-D5; выключение тогда — ничего.
 */
export function planLaneSoloGraphsShown(aLane: LaneSoloGraphsInput, aShown: boolean, aIsGnaural: boolean): LaneSoloOp[] {
  const slots = laneSoloSlots(aLane, aIsGnaural)
  if (slots.length === 0) {
    if (!aShown) return []
    return [{ kind: 'set-solo', mode: 'wave' }, { kind: 'set-slot-hidden', slot: 'wave', hidden: false }]
  }
  return slots.map((aSlot) => ({ kind: 'set-slot-hidden', slot: aSlot, hidden: !aShown }))
}

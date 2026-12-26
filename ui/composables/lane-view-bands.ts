// LS-D15 + pcm-viz PCV-D5: КАКИЕ ПЕРЕКЛЮЧАТЕЛИ-ПОЛОСЫ стоят под строкой режима в меню вида дорожки
// (LaneViewDropdown.vue, блок «Gnaural расписание»). Чистая функция — чтобы правило «строка «Клипы» только
// у дорожки с PCM-голосом» было заперто юнитом, а не жило в шаблоне.
//   * «База»      — полоса бита (beatBand);
//   * «Громкость» — коридор баланса (balanceBand) и, если на дорожке есть PCM-голос, «Клипы» (clipBand,
//                   уже разрешённое булево: отсутствие поля = включено для PCM, use-gtrack-lanes.ts);
//   * «Клипы» (PCV-D15, режим клиповой дорожки) — коридор баланса: ось и правка там те же, что у «Громкости»,
//                   поле дорожки одно (balanceBand) — переключатель на обеих строках показывает его же;
//   * «Биения», «Баланс» — без полос.
// Переключатель капсул на «Громкости» подписан «Капсулы» (PCV-D15): «Клипы» — имя режима, двух «Клипов» в
// одном меню быть не может.

import type { GTrackMode } from './gtrack-render'

export type LaneBand = 'beat' | 'balance' | 'clips'

export interface LaneBandState {
  readonly beatBand: boolean
  /** sam-voice SAM-D16: false — на полосе одни голоса SAM, полосы бита у них нет; не задано — есть. */
  readonly beatBandAvailable?: boolean
  readonly balanceBand: boolean
  readonly clipBand: boolean
  readonly clipBandAvailable: boolean
}

export interface LaneModeBand {
  readonly band: LaneBand
  readonly on: boolean
}

export function laneModeBands(aMode: GTrackMode, aState: LaneBandState): LaneModeBand[] {
  if (aMode === 'base') return aState.beatBandAvailable === false ? [] : [{ band: 'beat', on: aState.beatBand }]
  if (aMode === 'clips') return [{ band: 'balance', on: aState.balanceBand }]
  if (aMode !== 'volume') return []
  const bands: LaneModeBand[] = [{ band: 'balance', on: aState.balanceBand }]
  if (aState.clipBandAvailable) bands.push({ band: 'clips', on: aState.clipBand })
  return bands
}

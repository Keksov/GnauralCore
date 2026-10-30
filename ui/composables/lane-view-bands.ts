// LS-D15 + pcm-viz PCV-D5: КАКИЕ ПЕРЕКЛЮЧАТЕЛИ-ПОЛОСЫ стоят под строкой режима в меню вида дорожки
// (LaneViewDropdown.vue, блок «Gnaural расписание»). Чистая функция — чтобы правило «строка «Клипы» только
// у дорожки с PCM-голосом» было заперто юнитом, а не жило в шаблоне.
//   * «База»      — полоса бита (beatBand);
//   * «Громкость» — коридор баланса (balanceBand) и, если на дорожке есть PCM-голос, «Клипы» (clipBand,
//                   уже разрешённое булево: отсутствие поля = включено для PCM, use-gtrack-lanes.ts);
//   * «Биения», «Баланс» — без полос.

import type { GTrackMode } from './gtrack-render'

export type LaneBand = 'beat' | 'balance' | 'clips'

export interface LaneBandState {
  readonly beatBand: boolean
  readonly balanceBand: boolean
  readonly clipBand: boolean
  readonly clipBandAvailable: boolean
}

export interface LaneModeBand {
  readonly band: LaneBand
  readonly on: boolean
}

export function laneModeBands(aMode: GTrackMode, aState: LaneBandState): LaneModeBand[] {
  if (aMode === 'base') return [{ band: 'beat', on: aState.beatBand }]
  if (aMode !== 'volume') return []
  const bands: LaneModeBand[] = [{ band: 'balance', on: aState.balanceBand }]
  if (aState.clipBandAvailable) bands.push({ band: 'clips', on: aState.clipBand })
  return bands
}

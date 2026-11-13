// lane-panel LNP4.1 (LNP-D8, LNP-D9): ФОРМА «ПАРАМЕТРЫ ВОЛНЫ» — СЕРИАЛИЗУЕМЫЙ контракт чистого вида.
//
// По образцу формы спектра (overall-spectrum-overrides-model.ts, «пульт» PW5.7): вид WaveformSettingsView рисует
// снимок и на каждый жест выпускает ОДНО действие с областью (scope); применяет его хозяин — тот, у кого значения.
// Область («Оба канала» / «Левый» / «Правый») — состояние ВИДА, поэтому снимок несёт все три группы.
//
// Правила — прежние правила диалога TracksPanel (WS1.1, WS1.4, WS-D3/D4/D9, VS2.5), перенесённые без изменения:
//   * «Оба канала» — ТРЕТЬЯ, независимая группа (WS-D9): её правка не трогает каналы и наоборот;
//   * моно (файл с одним каналом или соло-волна полосы, VS2.5) — один пункт «Моно», это группа канала 0 (WS-D4), связи
//     нет;
//   * связь «Применить к обоим каналам» включена — «Левый»/«Правый» недоступны; выключена — контролы «Оба канала»
//     инертны, живёт только сам переключатель (WS-D3);
//   * прозрачность видна в режиме наложения и всегда у полосы (VS2.5 — подложка «Под кривыми»).
// Здесь нет ни классов, ни функций в данных, ни прокси: снимок и действия идут через BroadcastChannel.

export type WaveformScope = 'both' | 0 | 1
export type WaveformScale = 'linear' | 'db'

/** Стиль одной группы волны. */
export interface WaveformStyle {
  readonly scale: WaveformScale
  readonly color: string
  readonly opacity: number
}

/** Всё, что рисует форма. */
export interface WaveformFormSnapshot {
  /** Два канала. false — моно: один пункт «Моно» (файл с одним каналом, соло-волна полосы). */
  readonly stereo: boolean
  /** «Применить к обоим каналам» (WS1.1, WS-D7). У моно не показывается. */
  readonly linkChannels: boolean
  /** Группа «Оба канала» (WS-D9); у моно не используется. */
  readonly both: WaveformStyle
  readonly channel0: WaveformStyle
  readonly channel1: WaveformStyle
  /** Показывать ли прозрачность (режим наложения или полоса, VS2.5). */
  readonly opacityShown: boolean
}

export type WaveformFormAction =
  | { readonly kind: 'set-scale'; readonly scope: WaveformScope; readonly value: WaveformScale }
  | { readonly kind: 'set-color'; readonly scope: WaveformScope; readonly value: string }
  | { readonly kind: 'set-opacity'; readonly scope: WaveformScope; readonly value: number }
  // Без области: это переключатель панели, а не запись в группу; через мост идёт действием, чтобы писал хозяин.
  | { readonly kind: 'set-link'; readonly value: boolean }

/** Группа, которую пишет и показывает область: у моно — всегда канал 0 (WS-D4); у стерео «Оба» — своя группа. */
export function groupForScope(aStereo: boolean, aScope: WaveformScope): WaveformScope {
  if (!aStereo) return 0
  return aScope
}

/** Что форма показывает для области: СВОЁ значение группы (не то, что рисует график при связи). */
export function styleForScope(aSnapshot: WaveformFormSnapshot, aScope: WaveformScope): WaveformStyle {
  const group = groupForScope(aSnapshot.stereo, aScope)
  if (group === 'both') return aSnapshot.both
  return group === 1 ? aSnapshot.channel1 : aSnapshot.channel0
}

/** WS-D3: связь выключена — у «Оба канала» своих значений нет, контролы инертны. */
export function scopeControlsDisabled(aSnapshot: WaveformFormSnapshot, aScope: WaveformScope): boolean {
  return aSnapshot.stereo && aScope === 'both' && !aSnapshot.linkChannels
}

/** Пункт навигации области. */
export interface WaveformScopeItem {
  readonly scope: WaveformScope
  readonly labelKey: string
  readonly disable: boolean
}

/** WS-D4: моно — один «Моно»; стерео — три пункта, при связи «Левый»/«Правый» недоступны (owner req 6). */
export function waveformScopeItems(aSnapshot: WaveformFormSnapshot): WaveformScopeItem[] {
  if (!aSnapshot.stereo) return [{ scope: 'both', labelKey: 'audio.waveformChannelMono', disable: false }]
  const locked = aSnapshot.linkChannels
  return [
    { scope: 'both', labelKey: 'audio.waveformChannelsBoth', disable: false },
    { scope: 0, labelKey: 'audio.waveformChannelsLeft', disable: locked },
    { scope: 1, labelKey: 'audio.waveformChannelsRight', disable: locked },
  ]
}

/** R4: область, которой больше нет (файл стал моно) или которую заперла связь, — назад на «Оба канала». */
export function coerceWaveformScope(aSnapshot: WaveformFormSnapshot, aScope: WaveformScope): WaveformScope {
  return aScope !== 'both' && (!aSnapshot.stereo || aSnapshot.linkChannels) ? 'both' : aScope
}

/** Сторона хозяина: пишет группу и флаг связи там, где живут значения. */
export interface WaveformFormContext {
  /** Стерео ли документ СЕЙЧАС (действие из отсоединённого окна могло прийти после смены файла). */
  readonly stereo: boolean
  /** Записать поля группы; не переданные поля не трогать. */
  readonly writeGroup: (aGroup: WaveformScope, aPatch: Partial<WaveformStyle>) => void
  /** Флаг связи; у хозяина без каналов (соло-волна полосы) — нет. */
  readonly setLinkChannels?: (aValue: boolean) => void
}

export function applyWaveformFormAction(aAction: WaveformFormAction, aCtx: WaveformFormContext): void {
  switch (aAction.kind) {
    case 'set-scale':
      aCtx.writeGroup(groupForScope(aCtx.stereo, aAction.scope), { scale: aAction.value })
      return
    case 'set-color':
      aCtx.writeGroup(groupForScope(aCtx.stereo, aAction.scope), { color: aAction.value })
      return
    case 'set-opacity':
      aCtx.writeGroup(groupForScope(aCtx.stereo, aAction.scope), { opacity: aAction.value })
      return
    case 'set-link':
      aCtx.setLinkChannels?.(aAction.value)
      return
  }
}

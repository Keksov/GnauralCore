// wav-splice-assembly SA3.1 (F-0032, SA-D5): подготовка звука после правки обязана быть ВИДИМОЙ.
//
// После правки сервер готовит полный WAV каждого набора «соло» к следующему открытию; выход из
// программы до конца этой работы теряет её, и следующее открытие платит полным синтезом. До сих
// пор состояние жило только в следе (`background render … ГОТОВ`) — у владельца не было способа
// узнать, что выходить рано (у молчания отдельный грех независимо от скорости, принцип IW-D5).
//
// Это НЕ тост (урок T-43 — тост для отказа): подготовка — штатная фоновая работа, ей положен тихий
// индикатор занятости, который исчезает сам по готовности всех наборов.
import { onBeforeUnmount, reactive } from 'vue'

import { useWsService } from './use-ws'

export interface SoundPrepState {
  readonly ready: number
  readonly total: number
  /** Идёт ли подготовка прямо сейчас — признак видимости индикатора. */
  readonly preparing: boolean
  /** Номер готовящегося набора для текста «готовлю звук N из M». */
  readonly current: number
}

/** Подписка живёт, пока жив компонент-хозяин (панель дорожек). */
export function useSoundPrep(): SoundPrepState {
  const ws = useWsService()
  const state = reactive({
    ready: 0,
    total: 0,
    get preparing(): boolean {
      return this.total > 0 && this.ready < this.total
    },
    get current(): number {
      return Math.min(this.ready + 1, this.total)
    },
  })
  const off = ws.onSpectrogram((aMessage) => {
    if (aMessage.type !== 'spectrogram:sound-prep') return
    state.ready = aMessage.ready
    state.total = aMessage.total
  })
  onBeforeUnmount(off)
  return state
}

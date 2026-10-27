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
  /**
   * editor-tabs ET1.2 (ET-D13): чьи наборы в текущей волне — пути файлов, как их разрешил сервер.
   * Пустой список — волны нет (или сервер старше ET1.2 и путей не прислал).
   */
  readonly filePaths: readonly string[]
}

/** Подписка живёт, пока жив компонент-хозяин (панель дорожек). */
export function useSoundPrep(): SoundPrepState {
  const ws = useWsService()
  const state = reactive({
    ready: 0,
    total: 0,
    filePaths: [] as readonly string[],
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
    // Сервер старой сборки поля не шлёт: «чьи наборы — неизвестно», а не падение на undefined.
    state.filePaths = Array.isArray(aMessage.filePaths) ? [...aMessage.filePaths] : []
  })
  onBeforeUnmount(off)
  return state
}

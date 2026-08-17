import type { BrowserMessage, SpectrogramClientMessage, SpectrogramServerMessage } from '@protocol'
import type { InjectionKey, Plugin, Ref } from 'vue'

import { installRequestFailureNotice } from './composables/request-failure-notice'

export type GnauralConnectionState = 'connecting' | 'connected' | 'disconnected'

export interface GnauralWsService {
  readonly connectionState: Ref<GnauralConnectionState>
  send(message: BrowserMessage): boolean
  /** Send a spectrogram client message (additive protocol, outside BrowserMessage). */
  sendSpectrogram(message: SpectrogramClientMessage): boolean
  /** Subscribe to spectrogram server messages; returns an unsubscribe fn. */
  onSpectrogram(handler: (message: SpectrogramServerMessage) => void): () => void
}

export const GNAURAL_WS_KEY: InjectionKey<GnauralWsService> = Symbol('gnaural-ws')

export function createGnauralPlugin(options: { readonly ws: GnauralWsService }): Plugin {
  return {
    install(app) {
      app.provide(GNAURAL_WS_KEY, options.ws)
      // IW2.4 (F-0026): отказ записи обязан становиться видимым. Ставится здесь, а не в компоненте:
      // потерять правку можно и на экране, где ни одного нашего компонента не смонтировано.
      installRequestFailureNotice()
    },
  }
}
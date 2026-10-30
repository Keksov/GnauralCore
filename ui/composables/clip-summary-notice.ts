// pcm-viz PCV2.1 (PCV-D13) — ОДНА подсказка «сервер старой сборки» для клипов PCM-голосов.
//
// Стор сводок (clip-summary-store.ts) узнаёт о старом сервере по первому 404 «API route not found» и
// зовёт слушателей РОВНО ОДИН РАЗ за сессию. Показчик ставится здесь, при установке плагина, а не в
// компоненте: дорожек и панелей много (вкладки, ET), и подписка в каждой дала бы столько же тостов.
// Клипы при этом просто не рисуются (записи стора — `failed`), остальной редактор работает.
import { Notify } from 'quasar'

import type { UiTranslate } from '../i18n'
import { clipSummaryRouteMissingMessage, onClipSummaryRouteMissing } from './clip-summary-store'

let installed = false

/** Ставится один раз при старте; отписка — для тестов. `t` читается в момент показа (язык мог смениться). */
export function installClipSummaryRouteMissingNotice(t: UiTranslate): () => void {
  if (installed) return () => undefined
  installed = true
  const off = onClipSummaryRouteMissing(() => {
    Notify.create({ type: 'warning', message: clipSummaryRouteMissingMessage(t), timeout: 10_000 })
  })
  return () => {
    off()
    installed = false
  }
}

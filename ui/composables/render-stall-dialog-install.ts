// score-levels-wait SLW1.6 (SLW-D15): установка единого диалога зависших рендеров через Dialog Quasar. Отдельный модуль,
// а не тело plugin.ts: plugin.ts импортируют юниты (GNAURAL_WS_KEY), а bun не грузит .vue — плагин берёт этот модуль
// динамическим импортом в `install` (в браузере; юниты плагин не ставят). Логика диалога — render-stall-state.ts.
import { Dialog } from 'quasar'

import RenderStallDialog from '../components/RenderStallDialog.vue'
import { installRenderStallDialog, isPanelWindowHash, renderStallDialogHidden, type RenderStallCommand } from './render-stall-state'

export function installRenderStallDialogUi(aOptions: {
  readonly send: (aCommand: RenderStallCommand) => void
  readonly activeFilePath: () => string | null
}): void {
  installRenderStallDialog({
    isPanelWindow: () => isPanelWindowHash(window.location.hash),
    show: () => {
      const dialog = Dialog.create({ component: RenderStallDialog })
      // Ушёл сам (Esc / щелчок мимо у одних остановленных): состояние знает, что диалога нет.
      dialog.onDismiss(() => renderStallDialogHidden())
      return () => dialog.hide()
    },
    send: aOptions.send,
    activeFilePath: aOptions.activeFilePath,
  })
}

// ui-profiles UIP3.3: what the Audio page gives the switch of the view — dialogs, closed input, the writing out of every
// tab — and the one start per run of the program. Called in the page's setup.
import { useQuasar, type QDialogOptions } from 'quasar'
import { onMounted, provide, ref, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { liveGtrackLanes } from '../composables/use-gtrack-lanes'
import { flushPendingProjectWritesAwaited, useProject } from '../composables/use-project'
import { isUnwrittenEditsError } from '../composables/write-retry'
import { useAudioStore } from '../stores/audio'
import type { Unwritten } from './ui-profile-switch'
import { UI_PROFILE_SWITCH_KEY, useUiProfileSwitch } from './use-ui-profile-switch'

export interface UiProfileSwitchPageOptions {
  readonly closeDetachedPanels: () => Promise<void>
  readonly reload: () => void
}

/** The page is mounted anew at every visit; the questions of a start are asked once. */
let started = false

/** The first thing that did not reach the disk, or null. All tabs are written at once, as on exit. */
async function writeOutTabs(): Promise<Unwritten | null> {
  const lost = await Promise.all(liveGtrackLanes().map(async (aLanes): Promise<Unwritten | null> => {
    try {
      await aLanes.flushPendingWritesBeforeOperation()
      return null
    } catch (error) {
      return { path: aLanes.filePath.value, cause: isUnwrittenEditsError(error) ? error.writeCause : 'internal' }
    }
  }))
  await flushPendingProjectWritesAwaited() // no tab has been opened yet — the queues of the projects still may hold something
  return lost.find((aTab) => aTab !== null) ?? null
}

/** Keys pass over a dialog to the page's own shortcuts; while the view is being replaced they must not. */
const swallowKey = (aEvent: KeyboardEvent): void => {
  aEvent.preventDefault()
  aEvent.stopImmediatePropagation()
}

/** Answers whether the view is being replaced: the page covers itself meanwhile. */
export function useUiProfileSwitchOnPage(aOptions: UiProfileSwitchPageOptions): Readonly<Ref<boolean>> {
  const $q = useQuasar()
  const { t } = useI18n()
  const audio = useAudioStore()
  const { currentProject } = useProject()
  const switching = ref(false)

  const dialogOf = (aTitle: string, aMessage: readonly string[], aOk: string, aNo: string): QDialogOptions => ({
    title: aTitle,
    message: aMessage.join('\n\n'),
    style: { whiteSpace: 'pre-line', width: '560px', maxWidth: '90vw' },
    ok: { label: aOk, flat: true, 'data-testid': 'ui-profile-ok' },
    cancel: { label: aNo, flat: true, 'data-testid': 'ui-profile-no' },
  })

  const ui = useUiProfileSwitch({
    ...aOptions,
    t: (aKey, aParams) => t(aKey, aParams ?? {}),
    writeOutTabs,
    blockInput: (aOn) => {
      switching.value = aOn
      if (aOn) window.addEventListener('keydown', swallowKey, true)
      else window.removeEventListener('keydown', swallowKey, true)
    },
    activeProject: () => {
      const project = currentProject.value
      const path = audio.selectedPath
      return project === null || path === null ? null : { id: project.id, fileName: path.split(/[\\/]/u).pop() ?? path }
    },
    choose: (aQuestion) => new Promise((aResolve) => {
      $q.dialog({
        ...dialogOf(aQuestion.title, aQuestion.message, aQuestion.ok, t('audio.cancel')),
        options: { type: 'radio', model: aQuestion.choices[0]?.value ?? '', items: aQuestion.choices.map((aChoice) => ({ ...aChoice })) },
      }).onOk((aValue: string) => aResolve(aQuestion.choices.find((aChoice) => aChoice.value === aValue)?.value ?? null)).onDismiss(() => aResolve(null))
    }),
    confirm: (aQuestion) => new Promise((aResolve) => {
      // «No» is an answer, closing the dialog is not; Quasar reports both as one dismissal, so the button says it itself.
      let isNo = false
      const dialog = dialogOf(aQuestion.title, aQuestion.message, aQuestion.ok, aQuestion.no ?? t('audio.cancel'))
      $q.dialog({ ...dialog, cancel: { ...(dialog.cancel as object), onClick: () => { isNo = true } } })
        .onOk(() => aResolve(true)).onDismiss(() => aResolve(isNo ? false : null))
    }),
    tell: (aType, aMessage) => { $q.notify({ type: aType, message: aMessage, timeout: aType === 'positive' ? 5_000 : 10_000 }) },
  })
  provide(UI_PROFILE_SWITCH_KEY, ui)
  onMounted(() => {
    void (started ? ui.refresh() : ui.start())
    started = true
  })
  return switching
}

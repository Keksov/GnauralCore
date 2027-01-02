// ui-profiles UIP3.2 (UIP-D4, UIP-D9): what the «Профили» section does — the list, save, rename, delete, export, import.
// Dialogs, messages and the saving of a file in the browser come from the component; everything else is here, where a
// unit can walk it.
import { ref, type Ref } from 'vue'

import { describeProjectApiFailureReason } from '../composables/project-name-rules'
import type { UiTranslate } from '../i18n'
import { describeProjectApiFailure, ProjectApiError } from '../project-api'
import type { UiProfile, UiProfileDefaultState, UiProfileListEntry, UiProfileRefusal } from '../protocol'
import { serializeUiProfile } from './profile-file'
import { parseUiProfile, type UiProfileValues } from './ui-profile'
import { uiProfileNameProblem } from './ui-profile-name'
import { uiProfilesApi } from './ui-profiles-api'

export interface UiProfileQuestion {
  readonly title: string
  readonly message?: string
  readonly ok: string
}

export interface UiProfilesFormPorts {
  readonly t: UiTranslate
  /** Ask for a name; null — the person changed their mind. */
  readonly askName: (aQuestion: UiProfileQuestion, aValue: string) => Promise<string | null>
  readonly confirm: (aQuestion: UiProfileQuestion, aIsLoss: boolean) => Promise<boolean>
  readonly tell: (aType: 'positive' | 'negative', aMessage: string) => void
  readonly saveFile: (aFileName: string, aText: string) => void
  /** The view on screen now. */
  readonly collect: () => UiProfileValues
}

export interface UiProfilesForm {
  readonly profiles: Ref<readonly UiProfileListEntry[]>
  readonly defaultState: Ref<UiProfileDefaultState>
  /** The default profile is the person's own, saved over the program's (UIP-D17). */
  readonly isDefaultOwn: Ref<boolean>
  /** Why there is no list; null — it is there. */
  readonly listError: Ref<string | null>
  readonly loading: Ref<boolean>
  readonly load: () => Promise<void>
  readonly saveCurrent: () => Promise<void>
  /** The view on screen into this profile, null — the default one, without a question: the button stands at it (UIP-D16, D17). */
  readonly saveInto: (aName: string | null) => Promise<void>
  /** The program's default view instead of the person's own (UIP-D17). */
  readonly returnFactoryDefault: () => Promise<void>
  readonly rename: (aName: string) => Promise<void>
  readonly remove: (aName: string) => Promise<void>
  /** A profile to apply, null — the default one; the answer is null when it could not be read, and that has been said. */
  readonly fetchToApply: (aName: string | null) => Promise<UiProfile | null>
  /** null — the default profile. */
  readonly exportProfile: (aName: string | null) => Promise<void>
  readonly importFile: (aText: string) => Promise<void>
}

/** The words for a file that is not taken; also the caption of such a profile in the list. */
export const uiProfileProblemText = (aProblem: UiProfileRefusal | 'unreadable', t: UiTranslate): string => {
  if (aProblem === 'not-a-profile') return t('settings.profilesProblemNotAProfile')
  return aProblem === 'newer-version' ? t('settings.profilesProblemNewer') : t('settings.profilesProblemUnreadable')
}

const statusOf = (aError: unknown): number | null => aError instanceof ProjectApiError ? aError.status : null

/** Why the server refused, for `{reason}` of a message. */
function reasonOf(aError: unknown, t: UiTranslate): string {
  const failure = describeProjectApiFailure(aError)
  if (failure.kind === 'gone') return t('settings.profilesReasonGone')
  if (failure.kind === 'conflict') return t('settings.profilesReasonTaken')
  if (failure.kind === 'bad-request') return t('settings.profilesReasonBadName')
  if (statusOf(aError) === 422) return t('settings.profilesProblemUnreadable')
  const reason = describeProjectApiFailureReason(failure)
  return t(reason.reasonKey, reason.params)
}

export function useUiProfilesForm(aPorts: UiProfilesFormPorts): UiProfilesForm {
  const { t } = aPorts
  const profiles = ref<readonly UiProfileListEntry[]>([])
  const defaultState = ref<UiProfileDefaultState>('none')
  const isDefaultOwn = ref(false)
  const listError = ref<string | null>(null)
  const loading = ref(false)

  const note = (aWhat: string, aError: unknown): void => {
    // `info`, not `warn`: a refusal here may be meant (a taken name), and the uitest console gate fails on a warning.
    console.info(`[ui-profiles] ${aWhat}:`, describeProjectApiFailure(aError).message)
  }

  async function load(): Promise<void> {
    loading.value = true
    try {
      const list = await uiProfilesApi.fetchUiProfiles()
      profiles.value = list.profiles
      defaultState.value = list.default
      isDefaultOwn.value = list.defaultIsOwn
      listError.value = null
    } catch (error) {
      note('list', error)
      listError.value = t('settings.profilesListFailed', { reason: reasonOf(error, t) })
    } finally {
      loading.value = false
    }
  }

  /** One message for a refusal; the list is read again, for the refusal may mean that it was out of date. */
  async function refused(aWhat: string, aError: unknown, aMessageKey: string, aName: string): Promise<void> {
    note(aWhat, aError)
    aPorts.tell('negative', describeProjectApiFailure(aError).outcomeUnknown === true
      ? t('settings.profilesNoAnswer')
      : t(aMessageKey, { name: aName, reason: reasonOf(aError, t) }))
    if (statusOf(aError) !== null) await load()
  }

  /** Write a profile, asking about a taken name. False — not written. */
  async function store(aProfile: UiProfile, aFailedKey: string): Promise<boolean> {
    try {
      await uiProfilesApi.saveUiProfile(aProfile, false)
      return true
    } catch (error) {
      if (statusOf(error) !== 409) {
        await refused('save', error, aFailedKey, aProfile.name)
        return false
      }
    }
    const replace = await aPorts.confirm({
      title: t('settings.profilesReplaceTitle'),
      message: t('settings.profilesReplaceConfirm', { name: aProfile.name }),
      ok: t('settings.profilesReplace'),
    }, true)
    if (!replace) return false
    try {
      await uiProfilesApi.saveUiProfile(aProfile, true)
      return true
    } catch (error) {
      await refused('save over', error, aFailedKey, aProfile.name)
      return false
    }
  }

  async function saveCurrent(): Promise<void> {
    const name = await aPorts.askName({
      title: t('settings.profilesSaveTitle'), message: t('settings.profilesSaveHint'), ok: t('settings.profilesSave'),
    }, '')
    if (name === null) return
    if (await store({ name, savedAt: new Date().toISOString(), values: aPorts.collect() }, 'settings.profilesSaveFailed')) {
      aPorts.tell('positive', t('settings.profilesSaved', { name }))
      await load()
    }
  }

  async function saveInto(aName: string | null): Promise<void> {
    const name = aName ?? t('settings.profilesDefault')
    const profile = { name, savedAt: new Date().toISOString(), values: aPorts.collect() }
    try {
      await (aName === null ? uiProfilesApi.saveDefaultUiProfile(profile) : uiProfilesApi.saveUiProfile(profile, true))
    } catch (error) {
      await refused('save into', error, 'settings.profilesSaveFailed', name)
      return
    }
    aPorts.tell('positive', t('settings.profilesSaved', { name }))
    await load()
  }

  async function returnFactoryDefault(): Promise<void> {
    const sure = await aPorts.confirm({
      title: t('settings.profilesFactory'), message: t('settings.profilesFactoryConfirm'), ok: t('settings.profilesReturnOk'),
    }, true)
    if (!sure) return
    try {
      await uiProfilesApi.removeOwnDefaultUiProfile()
    } catch (error) {
      // Gone already is what was asked for, as with a profile of the list.
      if (describeProjectApiFailure(error).kind !== 'gone') {
        await refused('factory default', error, 'settings.profilesFactoryFailed', t('settings.profilesDefault'))
        return
      }
    }
    await load()
  }

  async function rename(aName: string): Promise<void> {
    const newName = await aPorts.askName({ title: t('settings.profilesRename'), ok: t('settings.profilesRenameOk') }, aName)
    if (newName === null || newName === aName) return
    try {
      await uiProfilesApi.renameUiProfile(aName, newName)
      await load()
    } catch (error) {
      await refused('rename', error, 'settings.profilesRenameFailed', aName)
    }
  }

  async function remove(aName: string): Promise<void> {
    const sure = await aPorts.confirm({
      title: t('settings.profilesDelete'), message: t('settings.profilesDeleteConfirm', { name: aName }), ok: t('settings.profilesDelete'),
    }, true)
    if (!sure) return
    try {
      await uiProfilesApi.deleteUiProfile(aName)
    } catch (error) {
      // Gone already — from another window, or by the first sending of this very request: that is what was asked for.
      if (describeProjectApiFailure(error).kind !== 'gone') {
        await refused('delete', error, 'settings.profilesDeleteFailed', aName)
        return
      }
    }
    await load()
  }

  async function read(aName: string | null, aFailedKey: string): Promise<UiProfile | null> {
    try {
      if (aName !== null) return await uiProfilesApi.fetchUiProfile(aName)
      const answer = await uiProfilesApi.fetchDefaultUiProfile()
      if (answer.state !== 'ready') throw new ProjectApiError(`the default profile is ${answer.state}`, 422)
      return answer.profile
    } catch (error) {
      await refused('read', error, aFailedKey, aName ?? t('settings.profilesDefault'))
      return null
    }
  }

  const fetchToApply = (aName: string | null): Promise<UiProfile | null> => read(aName, 'settings.profilesSwitchRefused')

  async function exportProfile(aName: string | null): Promise<void> {
    const profile = await read(aName, 'settings.profilesExportFailed')
    if (profile !== null) aPorts.saveFile(`${profile.name}.json`, serializeUiProfile(profile))
  }

  async function importFile(aText: string): Promise<void> {
    const reading = parseUiProfile(aText)
    if (!reading.ok) {
      aPorts.tell('negative', t('settings.profilesImportRefused', { reason: uiProfileProblemText(reading.reason, t) }))
      return
    }
    let name: string | null = reading.profile.name.trim()
    // The name inside a file made elsewhere may be no name for a file here.
    const problem = uiProfileNameProblem(name, t)
    if (problem !== null) name = await aPorts.askName({ title: t('settings.profilesImport'), message: problem, ok: t('settings.profilesSave') }, name)
    if (name === null) return
    if (await store({ ...reading.profile, name }, 'settings.profilesImportFailed')) {
      aPorts.tell('positive', t('settings.profilesImported', { name }))
      await load()
    }
  }

  return {
    profiles, defaultState, isDefaultOwn, listError, loading, load, saveCurrent, saveInto, returnFactoryDefault, rename, remove, fetchToApply, exportProfile, importFile,
  }
}

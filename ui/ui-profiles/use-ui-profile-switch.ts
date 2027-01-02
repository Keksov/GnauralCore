// ui-profiles UIP3.3 (UIP-D6, UIP-D7, UIP-D10): the questions and the messages around `ui-profile-switch.ts` — what an
// application changes and whose own view goes, an application that was interrupted, going back, the offer of the default
// profile. The Audio page makes one and hands it down; dialogs are ports, so a unit can walk every road.
import { ref, type InjectionKey, type Ref } from 'vue'

import { describeProjectApiFailureReason } from '../composables/project-name-rules'
import { writeFailureCauseKey } from '../composables/write-retry'
import type { UiTranslate } from '../i18n'
import { describeProjectApiFailure } from '../project-api'
import type { UiViewSwitchTarget } from '../protocol'
import { takeArrivedView } from './pending-view'
import { startUiProfileOffer } from './start-ui-profile'
import { cleanUiProfileValues } from './ui-profile'
import { setUiProfileMark } from './ui-profile-mark'
import { readUiViewSwitch, runUiProfileSwitch, type CopiedSwitch, type UiProfileSwitchJob, type UiProfileSwitchPorts } from './ui-profile-switch'
import { uiProfilesApi } from './ui-profiles-api'

export interface SwitchChoice<T extends string> {
  readonly value: T
  readonly label: string
}

export interface SwitchQuestion<T extends string> {
  readonly title: string
  /** Paragraphs. */
  readonly message: readonly string[]
  readonly ok: string
  readonly choices: readonly SwitchChoice<T>[]
}

export interface UiProfileSwitchUiPorts extends UiProfileSwitchPorts {
  readonly t: UiTranslate
  /** One of the choices, the first one offered; null — the person changed their mind. */
  readonly choose: <T extends string>(aQuestion: SwitchQuestion<T>) => Promise<T | null>
  /** True — `ok`, false — `no`, null — closed without an answer. */
  readonly confirm: (aQuestion: { readonly title: string; readonly message: readonly string[]; readonly ok: string; readonly no?: string }) => Promise<boolean | null>
  readonly tell: (aType: 'positive' | 'warning' | 'negative', aMessage: string) => void
  /** The project of the file on screen; null — no file, or its project has not opened. */
  readonly activeProject: () => { readonly id: string; readonly fileName: string } | null
}

export interface UiProfileSwitchUi {
  /** The copy of the previous view: `unfinished` — to be answered first, `finished` — «Return the previous view». */
  readonly copy: Readonly<Ref<CopiedSwitch | null>>
  readonly apply: (aTarget: UiViewSwitchTarget) => Promise<void>
  readonly carryOn: () => Promise<void>
  readonly goBack: () => Promise<void>
  /** Read the copy again. */
  readonly refresh: () => Promise<void>
  /** Once, when the page has come up. Never throws: the page must come up whatever becomes of profiles. */
  readonly start: () => Promise<void>
}

export const UI_PROFILE_SWITCH_KEY: InjectionKey<UiProfileSwitchUi> = Symbol('gnaural-ui-profile-switch')

const fileNameOf = (aPath: string): string => aPath.split(/[\\/]/u).pop() ?? aPath

export function useUiProfileSwitch(aPorts: UiProfileSwitchUiPorts): UiProfileSwitchUi {
  const { t } = aPorts
  const copy = ref<CopiedSwitch | null>(null)
  const nameOf = (aTarget: { readonly name: string | null }): string => aTarget.name ?? t('settings.profilesOriginal')

  const refresh = async (): Promise<void> => { copy.value = await readUiViewSwitch() }

  /** Run to the reload, or say why there was none. */
  async function run(aJob: UiProfileSwitchJob): Promise<void> {
    const outcome = await runUiProfileSwitch(aJob, aPorts).catch((error: unknown) => ({ kind: 'refused', error }) as const)
    if (outcome.kind === 'leaving') return
    if (outcome.kind === 'other-window') {
      aPorts.tell('negative', t('settings.profilesOtherWindow'))
      return
    }
    if (outcome.kind === 'unwritten') {
      const reason = t(writeFailureCauseKey(outcome.cause))
      aPorts.tell('negative', outcome.path === null
        ? t('settings.profilesSwitchRefused', { reason })
        : t('settings.profilesUnwritten', { file: fileNameOf(outcome.path), reason }))
      return
    }
    const failure = describeProjectApiFailure(outcome.error)
    console.info(`[ui-profiles] the view was not switched (${outcome.kind}):`, failure.message)
    if (outcome.kind === 'unknown') {
      aPorts.tell('negative', t('settings.profilesSwitchUnknown'))
    } else if (failure.kind === 'conflict') {
      aPorts.tell('negative', t('settings.profilesUnfinishedFirst'))
    } else {
      const reason = describeProjectApiFailureReason(failure)
      aPorts.tell('negative', t('settings.profilesSwitchRefused', { reason: t(reason.reasonKey, reason.params) }))
    }
    await refresh()
  }

  async function apply(aTarget: UiViewSwitchTarget): Promise<void> {
    await refresh()
    if (copy.value?.state === 'unfinished') {
      aPorts.tell('negative', t('settings.profilesUnfinishedFirst'))
      return
    }
    const project = aPorts.activeProject()
    const scope = await aPorts.choose<'this' | 'all'>({
      title: t('settings.profilesApplyTitle', { name: nameOf(aTarget) }),
      message: [
        ...(project === null
          ? [t('settings.profilesApplyCommon')]
          : [t('settings.profilesApplyOwnView'), t('settings.profilesApplyEverywhere')]),
        t('settings.profilesApplyReturn'),
      ],
      ok: t('settings.profilesApply'),
      choices: [
        {
          value: 'this',
          label: project === null ? t('settings.profilesApplyToNew') : t('settings.profilesApplyToThis', { file: project.fileName }),
        },
        { value: 'all', label: t('settings.profilesApplyToAll') },
      ],
    })
    if (scope === null) return
    await run({
      kind: 'apply',
      target: { name: aTarget.name, values: cleanUiProfileValues(aTarget.values) },
      scope: scope === 'all' ? 'all' : project === null ? 'none' : { projectId: project.id },
    })
  }

  async function carryOn(): Promise<void> {
    if (copy.value !== null) await run({ kind: 'carry-on', copy: copy.value })
  }

  async function goBack(): Promise<void> {
    const { value } = copy
    if (value === null) return
    if (value.state === 'finished') {
      const sure = await aPorts.confirm({
        title: t('settings.profilesReturn'),
        message: [t(value.commonKept ? 'settings.profilesReturnOneConfirm' : 'settings.profilesReturnConfirm', { name: nameOf(value.target) })],
        ok: t('settings.profilesReturnOk'),
      })
      if (sure !== true) return
    }
    await run({ kind: 'return', copy: value })
  }

  /** This page has come up with another view: close the matter with the server and say what came of it. */
  async function settleArrived(): Promise<void> {
    const arrived = takeArrivedView()
    if (arrived === null) return
    try {
      await uiProfilesApi.settleUiViewSwitch({ outcome: arrived.outcome, takenAt: arrived.takenAt })
    } catch (error) {
      // The mark «not finished» stays, and the next start asks: carrying on or going back a second time does no harm.
      console.warn('[ui-profiles] the switch of the view was not settled', error)
    }
    const message = arrived.outcome === 'applied'
      ? t('settings.profilesApplied', { name: nameOf(arrived) })
      : t('settings.profilesReturned')
    if (arrived.skipped === 0) aPorts.tell('positive', message)
    else aPorts.tell('warning', `${message}. ${t('settings.profilesSkipped', { count: String(arrived.skipped) })}`)
  }

  async function askUnfinished(): Promise<void> {
    if (copy.value?.state !== 'unfinished') return
    const answer = await aPorts.choose<'carry-on' | 'return'>({
      title: t('settings.profilesUnfinished', { name: nameOf(copy.value.target) }),
      message: [t('settings.profilesUnfinishedHint')],
      ok: t('settings.profilesUnfinishedOk'),
      choices: [
        { value: 'carry-on', label: t('settings.profilesCarryOn') },
        { value: 'return', label: t('settings.profilesReturn') },
      ],
    })
    if (answer === 'carry-on') await carryOn()
    if (answer === 'return') await goBack()
  }

  async function offerDefault(): Promise<void> {
    const offer = startUiProfileOffer()
    if (offer === null || copy.value?.state === 'unfinished') return
    const answer = await aPorts.confirm({
      title: t('settings.profilesOffer'),
      message: [t('settings.profilesOfferHint')],
      ok: t('settings.profilesOfferYes'),
      no: t('settings.profilesOfferNo'),
    })
    if (answer === true) await apply(offer)
    if (answer === false) setUiProfileMark('declined')
  }

  async function start(): Promise<void> {
    try {
      await settleArrived()
      await refresh()
      await askUnfinished()
      await offerDefault()
    } catch (error) {
      console.warn('[ui-profiles] the start of view profiles failed', error)
    }
  }

  return { copy, apply, carryOn, goBack, refresh, start }
}

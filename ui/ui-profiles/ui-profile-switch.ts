// ui-profiles UIP3.3 (UIP-D5, UIP-D7): replace the view in force — apply a profile, carry an interrupted application on, go
// back. One order for all three, for each ends with a reload of the page, and a reload forgets whatever is not written:
//
//   1. no other window of the program; input is closed, detached panels come back into the window;
//   2. every tab is written out — a file, a journal or a busy project that is not, calls the whole thing off;
//   3. the writes of the projects' own view are held, those on their way are waited for, and the server takes that view
//      away, having kept a copy — or, for one project, puts the profile's in its place (UIP-D15). It refused — nothing has changed, the held writes go; no answer — the outcome is
//      unknown, the page stays, and the server's mark «not finished» tells the person later;
//   4. the held writes are dropped, also those the page would send on leaving;
//   5. the values are handed over to the page that comes up (pending-view.ts), and the page reloads. Applied to one
//      project, they are already in it, and the common view is left alone.
import type { UiViewSwitchState, UiViewSwitchTarget } from '../protocol'
import { describeProjectApiFailure, ProjectApiError } from '../project-api'
import type { WriteFailureCause } from '../composables/write-retry'
import { holdOwnView, unwrittenBeforeReload, type OwnViewHold } from '../composables/use-project'
import { isOtherMainPageOpen } from './main-page'
import { handOverView, readCommonView, type ArrivedView } from './pending-view'
import { ownViewValues, type UiProfileValues } from './ui-profile'
import { uiProfilesApi } from './ui-profiles-api'

/** The sections that are a project's own view: the same list as the server's (ui-view-switch.ts, OWN_VIEW_SECTIONS). */
export const OWN_VIEW_SECTIONS = ['ownView', 'panelLayout', 'waveform', 'overallGraphs'] as const

export type CopiedSwitch = Exclude<UiViewSwitchState, { readonly state: 'none' }>

export type UiProfileSwitchJob =
  | { readonly kind: 'apply'; readonly target: UiViewSwitchTarget; readonly scope: 'all' | 'none' | { readonly projectId: string } }
  | { readonly kind: 'carry-on'; readonly copy: CopiedSwitch }
  | { readonly kind: 'return'; readonly copy: CopiedSwitch }

export interface Unwritten {
  readonly path: string | null
  readonly cause: WriteFailureCause
}

export type UiProfileSwitchOutcome =
  /** The page is reloading. */
  | { readonly kind: 'leaving' }
  /** Another window of the program is open. */
  | { readonly kind: 'other-window' }
  | ({ readonly kind: 'unwritten' } & Unwritten)
  /** The server refused: nothing has changed. */
  | { readonly kind: 'refused'; readonly error: unknown }
  /** No answer, or the page could not hand the view over: an application may be left unfinished. */
  | { readonly kind: 'unknown'; readonly error: unknown }

export interface UiProfileSwitchPorts {
  readonly blockInput: (aOn: boolean) => void
  readonly closeDetachedPanels: () => Promise<void>
  /** Write out every tab; what could not be written, or null. */
  readonly writeOutTabs: () => Promise<Unwritten | null>
  /** Mark the tabs closed in order — their journals stay — and reload the page. */
  readonly reload: () => void
}

/** What the server is asked for, and what goes to the page that comes up. */
async function askServer(aJob: UiProfileSwitchJob): Promise<{ readonly arrived: ArrivedView; readonly values: UiProfileValues | null }> {
  if (aJob.kind === 'apply') {
    const { target, scope } = aJob
    const answer = await uiProfilesApi.beginUiViewSwitch({
      target, previous: readCommonView(),
      ...(typeof scope === 'string' ? { scope } : { scope: 'project', projectId: scope.projectId, ownView: ownViewValues(target.values) }),
    })
    return { arrived: { outcome: 'applied', name: target.name, ...answer }, values: typeof scope === 'string' ? target.values : null }
  }
  const { target, previous, commonKept } = aJob.copy
  return aJob.kind === 'carry-on'
    ? { arrived: { outcome: 'applied', name: target.name, ...await uiProfilesApi.resumeUiViewSwitch() }, values: commonKept ? null : target.values }
    : { arrived: { outcome: 'returned', name: target.name, ...await uiProfilesApi.giveBackUiView() }, values: commonKept ? null : previous }
}

export async function runUiProfileSwitch(aJob: UiProfileSwitchJob, aPorts: UiProfileSwitchPorts): Promise<UiProfileSwitchOutcome> {
  if (await isOtherMainPageOpen()) return { kind: 'other-window' }
  let hold: OwnViewHold | null = null
  let leaving = false
  aPorts.blockInput(true)
  try {
    await aPorts.closeDetachedPanels()
    const unwritten = await aPorts.writeOutTabs()
    if (unwritten !== null) return { kind: 'unwritten', ...unwritten }

    const scope = aJob.kind === 'apply' ? aJob.scope : 'all'
    if (scope !== 'none') hold = holdOwnView(OWN_VIEW_SECTIONS, scope === 'all' ? null : scope.projectId)
    await hold?.settled()
    const left = unwrittenBeforeReload()
    if (left !== null) return { kind: 'unwritten', ...left }

    let answer: Awaited<ReturnType<typeof askServer>>
    try {
      answer = await askServer(aJob)
    } catch (error) {
      // A status is the server's own word; anything else may have been done without our knowing.
      return { kind: error instanceof ProjectApiError ? 'refused' : 'unknown', error }
    }
    hold?.drop()
    try {
      handOverView(answer.arrived, answer.values)
    } catch (error) {
      return { kind: 'unknown', error }
    }
    leaving = true
    aPorts.reload()
    return { kind: 'leaving' }
  } finally {
    if (!leaving) {
      hold?.release()
      aPorts.blockInput(false)
    }
  }
}

/** Is there a copy of a previous view, and is the application finished? A server of an older build knows nothing of it. */
export async function readUiViewSwitch(): Promise<CopiedSwitch | null> {
  try {
    const state = await uiProfilesApi.fetchUiViewSwitch()
    return state.state === 'none' ? null : state
  } catch (error) {
    console.info('[ui-profiles] the copy of the previous view:', describeProjectApiFailure(error).message)
    return null
  }
}

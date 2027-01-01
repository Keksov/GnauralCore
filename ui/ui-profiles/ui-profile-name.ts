// ui-profiles UIP3.2 (UIP-D4): the name of a profile as a person types it. A profile is a file of that name, so the rule
// is the one for a name on the server's disk (`localFolderNameProblem` there, `checkFolderName` here).
import { checkFolderName } from '../composables/project-name-rules'
import type { UiTranslate } from '../i18n'

/** The same as the server's (`ui-profile-store.ts`). */
export const UI_PROFILE_NAME_MAX_LENGTH = 100

/** What is wrong with the name, in the interface's words; null — it is good. */
export function uiProfileNameProblem(aTyped: string, t: UiTranslate): string | null {
  const name = aTyped.trim()
  if (name === '') return t('settings.profilesNameEmpty')
  if (name.length > UI_PROFILE_NAME_MAX_LENGTH) return t('settings.profilesNameTooLong', { max: String(UI_PROFILE_NAME_MAX_LENGTH) })
  const check = checkFolderName(`${name}.json`)
  if (check.ok) return null
  return check.problem === 'forbidden-char'
    ? t('audio.projectNameErrorForbiddenChar', { detail: check.detail })
    : t('settings.profilesNameBad', { name })
}

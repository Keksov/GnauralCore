// ui-profiles UIP3.3 (UIP-D5): is the program open in another window of this browser? A view applied here would be written
// over by that window's page, which holds the old one. Every main page holds a shared browser lock for as long as it
// lives; the windows of detached panels do not — they are parts of a main page. Another browser is not seen.
import { isPanelWindowHash } from '../composables/render-stall-state'

const LOCK_NAME = 'gnaural-main-page'

/** Undefined in a browser without Web Locks (before Chromium 69, Safari 15.4): then other windows are not seen either. */
const locks = (): LockManager | undefined => typeof navigator === 'undefined' ? undefined : navigator.locks

export function holdMainPageLock(): void {
  if (typeof window === 'undefined' || isPanelWindowHash(window.location.hash)) return
  void locks()?.request(LOCK_NAME, { mode: 'shared' }, () => new Promise(() => undefined)).catch((error: unknown) => {
    console.warn('[ui-profiles] this page is not seen by other windows of the program', error)
  })
}

export async function isOtherMainPageOpen(): Promise<boolean> {
  const held = (await locks()?.query())?.held ?? []
  return held.filter((aLock) => aLock.name === LOCK_NAME).length > 1
}

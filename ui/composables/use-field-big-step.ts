// track-editor TE3.1: the Alt / Alt+Arrow big-step behaviour (GT10.22), extracted from
// PointInspectorView so the point table can move out of it.
//
// Why a window listener at all: a QInput's own @keydown does not carry the modifier reliably while the
// field is focused, and the handler must work in a detached child window too (PI-D8).
//
// Why it is a composable now: the single listener used to serve BOTH the single-point form and the
// table, deciding by the presence of `data-step-row` on the focused cell. Splitting the table into its
// own component would have duplicated that listener — and both copies would have matched the same
// `[data-step-field]` element. Each host now registers this composable with a claim callback: it
// inspects the focused cell and returns true only for cells it owns, which is what scopes the two
// listeners against each other.
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'

export interface FieldBigStep {
  /** True while Alt is held — the number inputs switch to the coarse step. */
  readonly altBigStep: Ref<boolean>
  /** `step` attribute for a numeric input: the fine step normally, the big one (1 by default) while Alt is held. */
  readonly fieldStep: (fine: string, big?: string) => string
}

/**
 * @param claim called on Alt+Arrow over a `[data-step-field]` element: `field` is its
 *   `data-step-field`, `rowKey` its `data-step-row` (null when absent). Return true if this host
 *   handled the step — the event is then consumed. Return false to leave it to another host.
 */
export function useFieldBigStep(
  claim: (field: string, rowKey: string | null, direction: 1 | -1) => boolean,
): FieldBigStep {
  const altBigStep = ref(false)

  function fieldStep(fine: string, big = '1'): string {
    return altBigStep.value ? big : fine
  }

  function onWindowKeyDown(event: KeyboardEvent): void {
    altBigStep.value = event.altKey
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
    const el = (document.activeElement as HTMLElement | null)?.closest('[data-step-field]') as HTMLElement | null
    if (el === null) return
    const field = el.getAttribute('data-step-field')
    if (field === null) return
    const direction: 1 | -1 = event.key === 'ArrowUp' ? 1 : -1
    if (!claim(field, el.getAttribute('data-step-row'), direction)) return
    event.preventDefault()
  }

  function onWindowKeyUp(event: KeyboardEvent): void {
    altBigStep.value = event.altKey
  }

  function reset(): void {
    altBigStep.value = false
  }

  onMounted(() => {
    window.addEventListener('keydown', onWindowKeyDown)
    window.addEventListener('keyup', onWindowKeyUp)
    window.addEventListener('blur', reset)
  })

  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onWindowKeyDown)
    window.removeEventListener('keyup', onWindowKeyUp)
    window.removeEventListener('blur', reset)
  })

  return { altBigStep, fieldStep }
}

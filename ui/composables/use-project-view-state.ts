// project-store PR2.3 (PR-D13): per-file persistence of a shared spectrogram viewport (time +
// frequency windows) into a project section. Two independent surfaces use it with their own
// sections: TracksPanel ('viewTracks') today (AudioPage's 'viewAudio' went away with its orphaned
// shared state, ET-D18; the binding is generic by `sectionName`). The area SELECTION is
// intentionally ephemeral and never persisted (plan PR2.3).
import { getCurrentScope, onScopeDispose, watch, type Ref } from 'vue'
import { followProjectSection, writeProjectSectionFor, type SectionFollow, type SectionUpdate } from './use-project'

interface TimeWindowLike {
  readonly startSec: number
  readonly endSec: number
}

interface FreqWindowLike {
  readonly lo: number
  readonly hi: number
}

export interface PersistedViewState {
  readonly time: TimeWindowLike | null
  readonly freq: FreqWindowLike | null
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

function parseTimeWindow(value: unknown): TimeWindowLike | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as { startSec?: unknown; endSec?: unknown }
  if (!isFiniteNumber(candidate.startSec) || !isFiniteNumber(candidate.endSec)) return null
  if (candidate.endSec <= candidate.startSec) return null
  return { startSec: candidate.startSec, endSec: candidate.endSec }
}

function parseFreqWindow(value: unknown): FreqWindowLike | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as { lo?: unknown; hi?: unknown }
  if (!isFiniteNumber(candidate.lo) || !isFiniteNumber(candidate.hi)) return null
  if (candidate.hi <= candidate.lo) return null
  return { lo: candidate.lo, hi: candidate.hi }
}

/** Wire a surface's shared time/freq windows to a project section. Call during component setup,
 *  AFTER the surface's own "reset on file change" watch is registered: within one flush the order
 *  is then reset -> restorePending=true -> save-watch (skipped), so the null reset never clobbers
 *  the stored section before the async restore lands.
 *
 *  QF13 (замечание 5 критика QF13): пока восстановление ждёт (с QF13 — и повтор открытия проекта по
 *  «занят», секунды), правка владельца НЕ выбрасывается и поздним восстановлением НЕ перекрывается:
 *  окно, которое он сдвинул за это время, остаётся его (как dirtyPath в use-graph-layout.ts), а
 *  записывается поверх записанного прежде.
 *
 *  GAF1.1 (F-0167): «не прочиталось» — не «секции нет». Восстановление тогда ждёт дальше (секция читается
 *  снова сама), и правка до него по-прежнему ложится по полям, а не секцией целиком.
 *
 *  ЧТО СЧИТАЕТСЯ ПРАВКОЙ (второй проход критика QF13, R2-1). Окно ВРЕМЕНИ ставит и сама поверхность:
 *  сброс на смене файла даёт null, а следом GTrackView/WaveformView/SpectrogramView, узнав длительность,
 *  ставят «весь вид» — но ТОЛЬКО поверх null (`shared.view === null`). Это инициализация, а не жест, и
 *  принятая за правку она затирала записанное окно файла при обычной смене A → B → A (замер критика в
 *  приложении). Поэтому правка времени — только переход окно → окно: жест владельца (зум, сдвиг, «весь
 *  вид» двойным щелчком) идёт по уже показанному окну. Пометка в местах жестов (как dirtyPath в
 *  use-graph-layout.ts) была бы точнее, но жестов окна — десяток в четырёх компонентах, и забытый
 *  новый снова стал бы тихой потерей; правило перехода держится одним местом.
 *  Окно ЧАСТОТЫ поверхность не ставит никогда (null значит «вся полоса», геттер сам берёт её), поэтому
 *  любая непустая его смена — жест владельца, в том числе первая, из null. */
export function bindProjectViewState(options: {
  readonly sectionName: string
  readonly filePath: () => string | null
  readonly view: Ref<TimeWindowLike | null>
  readonly freqView: Ref<FreqWindowLike | null>
}): void {
  let applying = false
  let restorePending = false
  let follow: SectionFollow | null = null
  /** QF13: окно времени / частоты, которое владелец тронул, пока восстановление ждало. */
  let editedTime = false
  let editedFreq = false

  watch(
    () => options.filePath(),
    (path) => {
      follow?.stop()
      follow = null
      restorePending = true
      editedTime = false
      editedFreq = false
      if (path === null) {
        restorePending = false
        return
      }

      follow = followProjectSection(path, options.sectionName, (read) => {
        if (path !== options.filePath() || read.state === 'failed') return
        restorePending = false
        const stored = read.state === 'value' ? (read.value as PersistedViewState) : null
        // QF13: тронутое владельцем за время ожидания — его, записанное прежде не накладывается.
        // Его правку в секцию кладёт само слежение (follow.edit), поверх прочитанного.
        const time = stored === null || editedTime ? null : parseTimeWindow(stored.time)
        const freq = stored === null || editedFreq ? null : parseFreqWindow(stored.freq)
        editedTime = false
        editedFreq = false
        if (time !== null || freq !== null) {
          applying = true
          try {
            if (time !== null) options.view.value = time
            if (freq !== null) options.freqView.value = freq
          } finally {
            applying = false
          }
        }
      })
    },
    // editor-tabs ET2.5 (F-0111): поверхность монтируется по вкладке — УЖЕ с открытым файлом. Без
    // немедленного срабатывания восстановления не было бы вовсе (путь после монтирования не меняется),
    // а «весь вид», поставленный поверхностью поверх null, ушёл бы записью поверх окна файла.
    { immediate: true },
  )

  watch([options.view, options.freqView], ([aTime, aFreq], [aPrevTime, aPrevFreq]) => {
    if (applying) return
    if (restorePending) {
      // QF13, GAF-D4: не выбросить — тронутое поле ложится поверх записанного (см. выше).
      const patch = (aField: Partial<PersistedViewState>): SectionUpdate => (aStored) =>
        (typeof aStored === 'object' && aStored !== null ? { ...aStored, ...aField } : { time: aTime, freq: aFreq })
      if (aTime !== aPrevTime && aTime !== null && aPrevTime !== null) {
        editedTime = true
        follow?.edit('time', patch({ time: aTime }))
      }
      if (aFreq !== aPrevFreq && aFreq !== null) {
        editedFreq = true
        follow?.edit('freq', patch({ freq: aFreq }))
      }
      return
    }
    const path = options.filePath()
    if (path === null) return
    const payload: PersistedViewState = { time: options.view.value, freq: options.freqView.value }
    writeProjectSectionFor(path, options.sectionName, payload)
  })
  if (getCurrentScope() !== undefined) onScopeDispose(() => follow?.stop())
}

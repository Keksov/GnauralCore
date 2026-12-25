// gnauralcore-audit-fixes GAF4.3: клавиши навигации графика — одни на дорожку воздействия, волну и спектрограмму.
//
//   Left / Right         -> перемотка на ±1 с (в пределах звука), окно следует за указателем воспроизведения;
//   Alt + Left / Right   -> сдвиг окна на 15 % его ширины;
//   Home / End           -> окно к началу / концу оси. Сами Home / End команда панели отдаёт перемотке (AH4.1,
//                           AH-D2/AH-D13), сюда доходят только Alt+Home / Alt+End — поэтому Alt здесь не проверяется.
//
// Чем графики различаются — параметры (GAF-D11): есть ли данные, длительность звука, граница оси.
import { panWindow, revealSec, type TimeWindow } from './spectrogram-viewport'
import { SEEK_STEP_SEC } from './time-selection'

/** Сдвиг окна стрелкой с Alt, доля ширины окна. */
export const KEY_PAN_FRACTION = 0.15

export interface GraphKeyNavHost {
  /** Окно времени графика: читается и пишется. */
  readonly view: { value: TimeWindow }
  /** false — графику нечего показывать: клавиша не обрабатывается и не гасится. */
  readonly hasData: () => boolean
  /** Граница перемотки — длительность звука, с. */
  readonly durationSec: () => number
  /** Граница сдвига окна: ось бывает длиннее звука (NP-D39). */
  readonly axisSec: () => number
  readonly playheadSec: () => number | null | undefined
  readonly seek: (aSec: number) => void
}

/** Обработчик клавиши; чужую клавишу не трогает (событие идёт дальше), свою гасит. */
export function createGraphKeyNav(aHost: GraphKeyNavHost): (aEvent: KeyboardEvent) => void {
  const { view } = aHost
  function seekBy(aDeltaSec: number): void {
    const from = aHost.playheadSec() ?? view.value.startSec
    const next = Math.max(0, Math.min(aHost.durationSec(), from + aDeltaSec))
    aHost.seek(next)
    // Указатель остаётся на виду: ушёл за край — окно сдвигается ровно настолько, чтобы он встал внутри.
    view.value = revealSec(view.value, next, aHost.axisSec())
  }
  return (aEvent) => {
    if (!aHost.hasData()) return
    const span = view.value.endSec - view.value.startSec
    const axis = aHost.axisSec()
    switch (aEvent.key) {
      case 'Home':
        view.value = panWindow(view.value, -axis - span, axis)
        break
      case 'End':
        view.value = panWindow(view.value, axis + span, axis)
        break
      case 'ArrowLeft':
        if (aEvent.altKey) view.value = panWindow(view.value, -KEY_PAN_FRACTION * span, axis)
        else seekBy(-SEEK_STEP_SEC)
        break
      case 'ArrowRight':
        if (aEvent.altKey) view.value = panWindow(view.value, KEY_PAN_FRACTION * span, axis)
        else seekBy(SEEK_STEP_SEC)
        break
      default:
        return
    }
    aEvent.preventDefault()
  }
}

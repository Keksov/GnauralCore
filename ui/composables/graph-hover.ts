// gnauralcore-audit-fixes GAF4.3: что совпадало у четырёх графиков под дорожками (лента клипов, общая партитура, карта
// стерео, уровни голосов) — окно времени и то, что лежит под указателем. Попадание (что именно под указателем), клик и
// нажатия у каждого графика свои и остались в компонентах (GAF-D11).
import { inject, ref, type Ref } from 'vue'
import { fullWindow, type TimeWindow } from './spectrogram-viewport'

interface SharedTimeState {
  readonly view: Ref<TimeWindow | null>
}

/**
 * Общее окно времени графиков дорожки: график совпадает с ними по построению (то же окно, те же боковые поля).
 * `sharedView` — само окно для слежения (без хозяина или пока окна нет — пусто); `currentView` — что рисовать: общее
 * окно, а без него вся длительность. Звать в setup.
 */
export function useSharedTimeView(aDurationSec: () => number): {
  readonly sharedView: () => TimeWindow | null | undefined
  readonly currentView: () => TimeWindow
} {
  const shared = inject<SharedTimeState | null>('spectrogramShared', null)
  return {
    sharedView: () => shared?.view.value,
    currentView: () => shared?.view.value ?? fullWindow(aDurationSec()),
  }
}

/** Точка окна браузера, к которой привязана подсказка. */
interface HoverPos { readonly x: number; readonly y: number }

/** Наведение: что под указателем и где показать подсказку. Каждое движение берёт попадание заново. */
export function useGraphHover<T extends object>(aHitAt: (aEvent: PointerEvent) => T | null): {
  readonly hover: Ref<T | null>
  readonly hoverPos: Ref<HoverPos | null>
  readonly onPointerMove: (aEvent: PointerEvent) => void
  readonly onPointerLeave: () => void
} {
  const hover = ref<T | null>(null) as Ref<T | null>
  const hoverPos = ref<HoverPos | null>(null)
  return {
    hover,
    hoverPos,
    onPointerMove: (aEvent) => {
      const next = aHitAt(aEvent)
      hover.value = next
      hoverPos.value = next !== null ? { x: aEvent.clientX, y: aEvent.clientY } : null
    },
    onPointerLeave: () => {
      hover.value = null
      hoverPos.value = null
    },
  }
}

/** Запуск клипа под указателем: голос и точка, с которой он начинается. */
export interface LaunchRef { readonly voiceId: number; readonly pointIndex: number }

/**
 * Наведение ленты клипов и общей партитуры: блок запуска или, мимо блоков, обрезанное имя в левом поле — подсказка тогда
 * показывает имя целиком (PCV-D23). Тот же запуск под указателем не меняет `hover`: подсказка не пересобирается.
 */
export function useLaunchHover(
  aHitAt: (aEvent: PointerEvent) => LaunchRef | null,
  aNameLinesAt: (aEvent: PointerEvent) => readonly string[] | null,
): {
  readonly hover: Ref<LaunchRef | null>
  readonly hoverNameLines: Ref<readonly string[] | null>
  readonly hoverPos: Ref<HoverPos | null>
  readonly hoverMove: (aEvent: PointerEvent) => void
  readonly onPointerLeave: () => void
} {
  const hover = ref<LaunchRef | null>(null)
  const hoverNameLines = ref<readonly string[] | null>(null)
  const hoverPos = ref<HoverPos | null>(null)
  return {
    hover,
    hoverNameLines,
    hoverPos,
    hoverMove: (aEvent) => {
      const next = aHitAt(aEvent)
      if (next?.voiceId !== hover.value?.voiceId || next?.pointIndex !== hover.value?.pointIndex) hover.value = next
      hoverNameLines.value = next === null ? aNameLinesAt(aEvent) : null
      hoverPos.value = next !== null || hoverNameLines.value !== null ? { x: aEvent.clientX, y: aEvent.clientY } : null
    },
    onPointerLeave: () => {
      hover.value = null
      hoverNameLines.value = null
      hoverPos.value = null
    },
  }
}

// gnauralcore-audit-fixes GAF4.2 (GAF-D11): общее у всех графиков на холсте — подготовка кадра, планирование
// перерисовки и сторож скрытой вкладки. До шага каждый из восьми графиков держал свою копию.
//
// Рисование идёт каждый кадр, поэтому здесь ничего не создаётся на кадр: размеры — числа, обработчик кадра один
// на график. Размер холста читает вызывающий ДО подготовки: чтение clientWidth после записи canvas.width заставило
// бы браузер пересчитать раскладку посреди кадра.
import { watch } from 'vue'
import { injectTabPanelActive } from './tab-panel-activity'

/** Фон графиков. */
export const GRAPH_BACKGROUND = '#0f172a'

/** Размер холста в целых CSS-пикселях, не меньше одного. */
export function graphCssPx(aClientPx: number): number {
  return Math.max(1, Math.floor(aClientPx))
}

/** Кадр основного холста: размер под плотность экрана, масштаб, фон. Содержимое холста при этом стирается всегда. */
export function prepareGraphCanvas(aCanvas: HTMLCanvasElement, aCtx: CanvasRenderingContext2D, aCssW: number, aCssH: number): void {
  const dpr = window.devicePixelRatio || 1
  aCanvas.width = Math.max(1, Math.floor(aCssW * dpr))
  aCanvas.height = Math.max(1, Math.floor(aCssH * dpr))
  aCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
  aCtx.clearRect(0, 0, aCssW, aCssH)
  aCtx.fillStyle = GRAPH_BACKGROUND
  aCtx.fillRect(0, 0, aCssW, aCssH)
}

/**
 * Кадр прозрачного холста поверх основного (курсор воспроизведения). Размер присваивается, только если он другой:
 * присваивание пересоздаёт холст, а этот перерисовывается до десяти раз в секунду.
 */
export function prepareOverlayCanvas(aCanvas: HTMLCanvasElement, aCtx: CanvasRenderingContext2D, aCssW: number, aCssH: number): void {
  const dpr = window.devicePixelRatio || 1
  const wPx = Math.max(1, Math.floor(aCssW * dpr))
  const hPx = Math.max(1, Math.floor(aCssH * dpr))
  if (aCanvas.width !== wPx) aCanvas.width = wPx
  if (aCanvas.height !== hPx) aCanvas.height = hPx
  aCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
  aCtx.clearRect(0, 0, aCssW, aCssH)
}

/**
 * Что делать с просьбой о перерисовке, пока кадр уже назначен:
 *  - 'keep' — ничего: назначенный кадр нарисует последнее состояние. Поток просьб чаще кадров экрана не откладывает
 *    рисование бесконечно (замер 2026-07-22 на GTrackView);
 *  - 'restart' — отменить и назначить заново (WaveformView, SpectrogramView, SpectrogramMinimap).
 * Оба варианта сохранены намеренно (GAF-D11).
 */
export type DrawFramePolicy = 'keep' | 'restart'

export interface DrawFrame {
  /** Перерисовать в ближайшем кадре. */
  readonly request: () => void
  /** Снять назначенный кадр (размонтирование). */
  readonly cancel: () => void
  readonly pending: () => boolean
}

export function createDrawFrame(aDraw: () => void, aPolicy: DrawFramePolicy): DrawFrame {
  let frameId = 0
  const run = (): void => {
    frameId = 0
    aDraw()
  }
  const cancel = (): void => {
    if (frameId !== 0) cancelAnimationFrame(frameId)
    frameId = 0
  }
  return {
    request: () => {
      if (frameId !== 0) {
        if (aPolicy === 'keep') return
        cancelAnimationFrame(frameId)
      }
      frameId = requestAnimationFrame(run)
    },
    cancel,
    pending: () => frameId !== 0,
  }
}

/**
 * editor-tabs ET4.1 (ET-D4, «Модель и картинка»): в панели ФОНОВОЙ вкладки (скрыта, холст нулевого размера) график не
 * рисует и не слушает наблюдатель размера — иначе перерисовка стёрла бы кадр, который при возврате обязан стоять
 * сразу. Пропущенное помечается и выполняется один раз по возврату — это `aOnReturn`.
 *
 * Зовётся в setup графика. Ответ возвращённой функции: `true` — скрыт, рисовать не надо (и пропуск записан).
 */
export function useHiddenTabGuard(aOnReturn: () => void): () => boolean {
  const panelActive = injectTabPanelActive()
  let missed = false
  watch(panelActive, (aActive) => {
    if (!aActive || !missed) return
    missed = false
    aOnReturn()
  })
  return () => {
    if (panelActive.value) return false
    missed = true
    return true
  }
}

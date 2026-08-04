// IR7.1 (owner 2026-07-27): "пусть пересчитываемые куски начинают как бы зашумливаться случайными
// пикселями/блюриться, а при получении пересчитанных фреймов они встают на нужное место — наводят
// резкость."
//
// A Save can take seconds on a long schedule, and until now nothing on screen said which part of the
// graph was being recomputed — the edited stretch either sat there looking correct or vanished. The
// treatment here marks exactly that stretch: its last-known pixels stay (they are still the best
// picture of it), blurred on the body canvas, with animated noise drifting over them on the OVERLAY
// canvas. When the recomputed tile arrives it simply replaces the stale one and the blur and noise
// go with it — the "sharpening" is the absence of the effect, not a separate animation.
//
// Why the split across two canvases: the body draw recomputes every tile's RGBA, so animating it
// would be expensive exactly when the machine is already busy synthesizing. The overlay is a thin
// canvas that already repaints per playhead tick, so the moving part lives there.
//
// Pure canvas helpers — no Vue, no protocol types.

/** Blur applied to a stale tile on the body canvas. Enough to read as "not final" at a glance. */
export const STALE_BLUR_PX = 3

/** Frames of the noise animation. Pre-rendered once: generating noise per repaint is not free. */
const NOISE_FRAMES = 4
const NOISE_SIZE = 96
const noiseCanvases: (HTMLCanvasElement | null)[] = []

/**
 * Deterministic value noise, so the pattern looks like grain rather than TV static and does not
 * flicker harshly between frames (which would read as a glitch, not as progress).
 */
function buildNoise(aFrame: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = NOISE_SIZE
  canvas.height = NOISE_SIZE
  const ctx = canvas.getContext('2d')
  if (ctx === null) return null
  const image = ctx.createImageData(NOISE_SIZE, NOISE_SIZE)
  const data = image.data
  let seed = 0x9e3779b9 ^ (aFrame * 0x85ebca6b)
  for (let i = 0; i < data.length; i += 4) {
    // xorshift32 — cheap, repeatable, and good enough for grain.
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    const v = (seed >>> 24) & 0xff
    data[i] = v
    data[i + 1] = v
    data[i + 2] = v
    data[i + 3] = 46 + (v >> 3) // mostly transparent; the graph must stay readable through it
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

function noiseFrame(aFrame: number): HTMLCanvasElement | null {
  const index = ((aFrame % NOISE_FRAMES) + NOISE_FRAMES) % NOISE_FRAMES
  const existing = noiseCanvases[index]
  if (existing !== undefined) return existing
  const built = buildNoise(index)
  noiseCanvases[index] = built
  return built
}

export interface StaleBand {
  /** Device-independent pixels, already clipped to the plot rect by the caller. */
  readonly x: number
  readonly width: number
}

/**
 * Paint the animated grain over the given horizontal bands. `aTick` advances the animation; pass a
 * counter that increments a dozen times a second, not the raw timestamp.
 */
export function drawStaleBands(
  aCtx: CanvasRenderingContext2D,
  aBands: readonly StaleBand[],
  aRect: { readonly y: number; readonly height: number },
  aTick: number,
): void {
  if (aBands.length === 0) return
  const noise = noiseFrame(aTick)
  if (noise === null) return
  const pattern = aCtx.createPattern(noise, 'repeat')
  if (pattern === null) return
  // Drift the grain sideways so it reads as "working", not as a static texture.
  const offset = (aTick * 7) % NOISE_SIZE
  aCtx.save()
  for (const band of aBands) {
    if (band.width <= 0) continue
    aCtx.save()
    aCtx.beginPath()
    aCtx.rect(band.x, aRect.y, band.width, aRect.height)
    aCtx.clip()
    aCtx.translate(-offset, 0)
    aCtx.fillStyle = pattern
    aCtx.fillRect(band.x + offset - NOISE_SIZE, aRect.y, band.width + NOISE_SIZE * 2, aRect.height)
    aCtx.restore()
    // A hairline at each edge so the band's extent is legible even where the graph is dark.
    aCtx.strokeStyle = 'rgba(34, 211, 238, 0.35)'
    aCtx.lineWidth = 1
    aCtx.beginPath()
    aCtx.moveTo(Math.round(band.x) + 0.5, aRect.y)
    aCtx.lineTo(Math.round(band.x) + 0.5, aRect.y + aRect.height)
    aCtx.moveTo(Math.round(band.x + band.width) - 0.5, aRect.y)
    aCtx.lineTo(Math.round(band.x + band.width) - 0.5, aRect.y + aRect.height)
    aCtx.stroke()
  }
  aCtx.restore()
}

/**
 * Merge touching/overlapping bands so the shared edges of adjacent stale tiles do not get a hairline
 * drawn down the middle of one continuous recomputed stretch.
 */
export function mergeBands(aBands: readonly StaleBand[]): StaleBand[] {
  const sorted = [...aBands].filter((b) => b.width > 0).sort((a, b) => a.x - b.x)
  const out: StaleBand[] = []
  for (const band of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && band.x <= last.x + last.width + 1) {
      const end = Math.max(last.x + last.width, band.x + band.width)
      out[out.length - 1] = { x: last.x, width: end - last.x }
      continue
    }
    out.push(band)
  }
  return out
}

/**
 * JF8.3 (owner 2026-08-04: «не уходит блюр с пересчитанного фрагмента»): how many of the tiles
 * ACTUALLY ON SCREEN are still waiting for their recomputed pixels.
 *
 * The effect above is lifted when this reaches zero, and the set it is asked about matters. The tile
 * cache holds more than the view shows — other zoom levels, stretches that were scrolled past — and
 * `refetch()` only ever re-requests what the CURRENT view plans. So a stale tile outside the view is
 * never replaced while it sits there, and asking the whole cache «is anything still stale?» left the
 * grain up for good after an edit: the visible fragment was sharp again, blurred by a tile nobody
 * was looking at. Measured in the owner's own trail — `refetch plan=3 fetch=1 stale=1 … cached=5`:
 * two tiles marked, one of them off-view and therefore never re-requested.
 */
export const visibleStaleCount = (aVisibleTiles: readonly { readonly stale?: boolean }[]): number =>
  aVisibleTiles.reduce((count, tile) => count + (tile.stale === true ? 1 : 0), 0)

/**
 * A ~12 fps ticker that runs ONLY while something is stale. Deliberately not per-frame: the grain is
 * a progress hint, and the machine is busy synthesizing audio while it shows.
 */
export function createStaleTicker(aOnTick: (aTick: number) => void): {
  readonly start: () => void
  readonly stop: () => void
} {
  const PERIOD_MS = 80
  let timer: ReturnType<typeof setInterval> | null = null
  let tick = 0
  return {
    start: (): void => {
      if (timer !== null) return
      timer = setInterval(() => {
        tick += 1
        aOnTick(tick)
      }, PERIOD_MS)
    },
    stop: (): void => {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    },
  }
}

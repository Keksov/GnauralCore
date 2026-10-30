// pcm-viz PCV2.3 (PCV-D8, п. 2 вариант 7, п. 11): ТЕМБР КЛИПА КАК ЦВЕТ — чистая шкала, без канвы и Vue.
//
// Тембр клипа — центроид сводки (`AudioClipSummary.centroidHz`, PCV-D3: энергетически взвешенный центр
// спектра моносуммы без постоянной составляющей; `null` — тишина). Оттенок капсулы — положение центроида на
// ЛОГАРИФМИЧЕСКОЙ шкале, растянутой на диапазон центроидов клипов ЭТОГО проекта, а не на константы: у проекта
// из низких гулов самый высокий клип всё равно «холодный», у проекта из щебета самый низкий — «тёплый».
// Поэтому шкале нужны центроиды ВСЕХ клипов проекта (п. 11 владельца), а не только показанных дорожек.
//
// Эту шкалу берут и остальные виды (партитура, стерео-карта), чтобы цвет значил одно во всех видах —
// отсюда отдельный модуль без зависимостей.
//
// ЛЕСТНИЦА ЦВЕТА. Один оттенок от тёплого (низкий центроид) к холодному (высокий): HSL, оттенок
// 15° (оранжево-красный) -> 215° (синий), через жёлтый, зелёный, голубой; насыщенность 75 %, светлота 58 % —
// постоянные, поэтому цвет читается на тёмном фоне холста (#0f172a) в любой точке лестницы и различается
// ТОЛЬКО оттенком. Тишина — нейтральный серый (не оттенок: тембра нет).

/** Диапазон центроидов проекта, Гц: нижний и верхний край шкалы (loHz <= hiHz, оба > 0). */
export interface PcmTimbreScale {
  readonly loHz: number
  readonly hiHz: number
}

/** Оттенок нижнего конца лестницы (тёплый) и верхнего (холодный), градусы HSL. */
export const TIMBRE_HUE_LOW = 15
export const TIMBRE_HUE_HIGH = 215
export const TIMBRE_SATURATION_PCT = 75
export const TIMBRE_LIGHTNESS_PCT = 58
/** Цвет клипа без тембра (тишина): серый. */
export const TIMBRE_SILENT_COLOR = 'hsl(0, 0%, 60%)'

/**
 * Шкала по центроидам клипов проекта. `null`, нечисловые и неположительные пропускаются (логарифм
 * определён только для > 0; центроид же считается от 20 Гц, так что настоящий всегда положителен).
 * Нет ни одного центроида — `null` (шкалы нет, вызывающий рисует цветом голоса).
 */
export function pcmTimbreScale(aCentroidsHz: readonly (number | null | undefined)[]): PcmTimbreScale | null {
  let lo = Infinity
  let hi = -Infinity
  for (const hz of aCentroidsHz) {
    if (typeof hz !== 'number' || !Number.isFinite(hz) || hz <= 0) continue
    if (hz < lo) lo = hz
    if (hz > hi) hi = hz
  }
  return lo <= hi ? { loHz: lo, hiHz: hi } : null
}

/**
 * Положение центроида на лестнице, 0..1 (логарифм). Диапазон нулевой ширины (один клип, равные центроиды)
 * — середина лестницы, а не деление на ноль; центроид вне диапазона прижимается к краю.
 */
export function pcmTimbreUnit(aScale: PcmTimbreScale, aHz: number): number {
  const span = Math.log(aScale.hiHz) - Math.log(aScale.loHz)
  if (!(span > 0)) return 0.5
  const unit = (Math.log(aHz) - Math.log(aScale.loHz)) / span
  if (Number.isNaN(unit)) return 0.5
  return Math.min(1, Math.max(0, unit))
}

/** Оттенок лестницы для положения 0..1, градусы HSL. */
export function pcmTimbreHue(aUnit: number): number {
  return TIMBRE_HUE_LOW + (TIMBRE_HUE_HIGH - TIMBRE_HUE_LOW) * aUnit
}

/**
 * Цвет заливки капсулы — CSS-строка для `fillStyle`. `null` (тишина), нечисловой или неположительный
 * центроид — нейтральный серый.
 */
export function pcmTimbreColor(aScale: PcmTimbreScale, aHz: number | null): string {
  if (aHz === null || !Number.isFinite(aHz) || aHz <= 0) return TIMBRE_SILENT_COLOR
  const hue = pcmTimbreHue(pcmTimbreUnit(aScale, aHz))
  return `hsl(${hue.toFixed(1)}, ${TIMBRE_SATURATION_PCT}%, ${TIMBRE_LIGHTNESS_PCT}%)`
}

/** Центроид для подсказки: целые герцы («1234»). */
export function formatCentroidHz(aHz: number): string {
  return String(Math.round(aHz))
}

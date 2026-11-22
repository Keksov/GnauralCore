// analysis-memory AMS1.2 (F-0131, AMS-D2, AMS-D4): настройка памяти анализов спектра — ОДНО правило для формы
// Настроек (браузер) и для стора и ручки сервера (`GnauralCore/server/gnaural-settings.ts`, `/api/analysis-memory`).
// Две копии границы разошлись бы молча: форма приняла бы то, что сервер отвергнет, или наоборот.
//
//   * `keepClosedShown` — «Не освобождать закрытые анализы показанного трека»: включённый возвращает поведение
//     до F-0131 (показанный файл не вытесняется никогда); по умолчанию выключен (AMS-D1);
//   * `budgetGb` — порог памяти анализов спектра, целое число ГБ от 1 до 64; по умолчанию 3 (AMS-D4).
//
// ГБ — десятичные (10^9 байт): тот же счёт, что у прежней константы бюджета сессии (3_000_000_000).

export interface AnalysisMemorySettings {
  readonly keepClosedShown: boolean
  readonly budgetGb: number
}

export const ANALYSIS_MEMORY_BUDGET_GB_MIN = 1
export const ANALYSIS_MEMORY_BUDGET_GB_MAX = 64
export const ANALYSIS_MEMORY_BUDGET_GB_DEFAULT = 3

export const DEFAULT_ANALYSIS_MEMORY_SETTINGS: AnalysisMemorySettings = Object.freeze({
  keepClosedShown: false,
  budgetGb: ANALYSIS_MEMORY_BUDGET_GB_DEFAULT,
})

/** Годен ли порог: целое число ГБ в границах AMS-D4. */
export const isValidAnalysisMemoryBudgetGb = (aValue: unknown): aValue is number =>
  typeof aValue === 'number' &&
  Number.isInteger(aValue) &&
  aValue >= ANALYSIS_MEMORY_BUDGET_GB_MIN &&
  aValue <= ANALYSIS_MEMORY_BUDGET_GB_MAX

export type AnalysisMemoryCheck =
  | { readonly ok: true; readonly settings: AnalysisMemorySettings }
  | { readonly ok: false; readonly message: string }

/** Строгая проверка (тело ручки, запись в файл): точная форма, иначе отказ со словами. */
export const checkAnalysisMemory = (aValue: unknown): AnalysisMemoryCheck => {
  if (aValue === null || typeof aValue !== 'object' || Array.isArray(aValue)) {
    return { ok: false, message: 'analysis memory: settings must be an object' }
  }
  const record = aValue as Record<string, unknown>
  const unknown = Object.keys(record).filter((aKey) => aKey !== 'keepClosedShown' && aKey !== 'budgetGb')
  if (unknown.length > 0) {
    return { ok: false, message: `analysis memory: unknown field(s): ${unknown.join(', ')}` }
  }
  if (typeof record.keepClosedShown !== 'boolean') {
    return { ok: false, message: 'analysis memory: keepClosedShown must be a boolean' }
  }
  if (!isValidAnalysisMemoryBudgetGb(record.budgetGb)) {
    return {
      ok: false,
      message: `analysis memory: budgetGb must be an integer from ${ANALYSIS_MEMORY_BUDGET_GB_MIN} to ${ANALYSIS_MEMORY_BUDGET_GB_MAX}`,
    }
  }
  return { ok: true, settings: { keepClosedShown: record.keepClosedShown, budgetGb: record.budgetGb } }
}

/**
 * AMS-D4: чтение из файла — мягкое. Негодное значение (правка руками, чужая сборка) даёт умолчание ПО ПОЛЮ, а не
 * отказ всего файла: в отличие от корня данных, ошибка этой настройки ничего у пользователя не прячет.
 */
export const normalizeAnalysisMemory = (aValue: unknown): AnalysisMemorySettings => {
  if (aValue === null || typeof aValue !== 'object' || Array.isArray(aValue)) return DEFAULT_ANALYSIS_MEMORY_SETTINGS
  const record = aValue as Record<string, unknown>
  return {
    keepClosedShown: record.keepClosedShown === true,
    budgetGb: isValidAnalysisMemoryBudgetGb(record.budgetGb) ? record.budgetGb : ANALYSIS_MEMORY_BUDGET_GB_DEFAULT,
  }
}

/** Порог в байтах для сессии спектрограммы. */
export const analysisMemoryBudgetBytes = (aSettings: AnalysisMemorySettings): number => aSettings.budgetGb * 1_000_000_000

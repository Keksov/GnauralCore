// analysis-memory AMS1.3 (F-0131, AMS-D2, AMS-D4): форма «Память анализов спектра» раздела «Аудио-кэш» Настроек.
//
// Логика формы — здесь, вкладка (GnauralSettingsTab.vue) только связывает поля: так её можно проверить без
// Quasar (замок analysis-memory-form.test.ts) и вкладка не обрастает ещё одним островом состояния.
//
//   * переключатель «Не освобождать закрытые анализы показанного трека» сохраняется СРАЗУ, как прочие флаги
//     Настроек; отказ — значение возвращается к сохранённому, сообщение на месте;
//   * порог в ГБ набирается в поле и сохраняется кнопкой: на каждое нажатие клавиши слать нельзя — «10»
//     ушло бы на сервер сначала как «1». Вне 1..64 (AMS-D4) — отказ формы на месте, кнопка недоступна;
//     правило границы — ОДНО с сервером (`analysis-memory.ts`);
//   * сервер — источник правды: после записи форма показывает то, что вернула ручка.
import { computed, ref, type ComputedRef, type Ref } from 'vue'

import {
  ANALYSIS_MEMORY_BUDGET_GB_DEFAULT,
  ANALYSIS_MEMORY_BUDGET_GB_MAX,
  ANALYSIS_MEMORY_BUDGET_GB_MIN,
  DEFAULT_ANALYSIS_MEMORY_SETTINGS,
  isValidAnalysisMemoryBudgetGb,
  type AnalysisMemorySettings,
} from './analysis-memory'

export interface AnalysisMemoryFormApi {
  fetchAnalysisMemory(): Promise<{ readonly analysisMemory: AnalysisMemorySettings }>
  putAnalysisMemory(aSettings: AnalysisMemorySettings): Promise<{ readonly analysisMemory: AnalysisMemorySettings }>
}

/** Ключ сообщения формы и его параметры — переводит вкладка (`$t`). */
export interface AnalysisMemoryFormMessage {
  readonly key: string
  readonly params?: Readonly<Record<string, number>>
}

export const ANALYSIS_MEMORY_BOUNDS = Object.freeze({
  min: ANALYSIS_MEMORY_BUDGET_GB_MIN,
  max: ANALYSIS_MEMORY_BUDGET_GB_MAX,
  def: ANALYSIS_MEMORY_BUDGET_GB_DEFAULT,
})

/** Порог из текста поля: целое в границах — число, иначе null. */
export const parseAnalysisMemoryBudget = (aText: string | number | null | undefined): number | null => {
  const text = String(aText ?? '').trim()
  if (!/^\d+$/u.test(text)) return null
  const value = Number(text)
  return isValidAnalysisMemoryBudgetGb(value) ? value : null
}

export interface AnalysisMemoryForm {
  /** Что сервер подтвердил последним (до загрузки — умолчания). */
  readonly saved: Ref<AnalysisMemorySettings>
  readonly keepClosedShown: Ref<boolean>
  readonly budgetText: Ref<string>
  readonly busy: Ref<boolean>
  /** Отказ формы у поля порога (вне 1..64) — или null. */
  readonly budgetError: ComputedRef<AnalysisMemoryFormMessage | null>
  /** Кнопка «Сохранить» порога доступна: годное значение, отличное от сохранённого, и ничего не идёт. */
  readonly canSaveBudget: ComputedRef<boolean>
  /** Отказ загрузки или записи — строкой на месте; null — отказа нет. */
  readonly failure: Ref<AnalysisMemoryFormMessage | null>
  load(): Promise<void>
  setKeepClosedShown(aValue: boolean): Promise<boolean>
  saveBudget(): Promise<boolean>
}

export function useAnalysisMemoryForm(aApi: AnalysisMemoryFormApi, aOnFailureDetail: (aError: unknown) => void = () => undefined): AnalysisMemoryForm {
  const saved = ref<AnalysisMemorySettings>(DEFAULT_ANALYSIS_MEMORY_SETTINGS)
  const keepClosedShown = ref(saved.value.keepClosedShown)
  const budgetText = ref(String(saved.value.budgetGb))
  const busy = ref(false)
  const failure = ref<AnalysisMemoryFormMessage | null>(null)

  const show = (aSettings: AnalysisMemorySettings): void => {
    saved.value = aSettings
    keepClosedShown.value = aSettings.keepClosedShown
    budgetText.value = String(aSettings.budgetGb)
  }

  const budgetError = computed<AnalysisMemoryFormMessage | null>(() =>
    parseAnalysisMemoryBudget(budgetText.value) === null
      ? { key: 'settings.analysisMemoryBudgetInvalid', params: { min: ANALYSIS_MEMORY_BOUNDS.min, max: ANALYSIS_MEMORY_BOUNDS.max } }
      : null,
  )
  const canSaveBudget = computed(() => {
    const value = parseAnalysisMemoryBudget(budgetText.value)
    return !busy.value && value !== null && value !== saved.value.budgetGb
  })

  const put = async (aNext: AnalysisMemorySettings): Promise<boolean> => {
    busy.value = true
    try {
      const reply = await aApi.putAnalysisMemory(aNext)
      saved.value = reply.analysisMemory
      failure.value = null
      return true
    } catch (error) {
      aOnFailureDetail(error)
      failure.value = { key: 'settings.analysisMemorySaveFailed' }
      return false
    } finally {
      busy.value = false
    }
  }

  return {
    saved,
    keepClosedShown,
    budgetText,
    busy,
    budgetError,
    canSaveBudget,
    failure,
    async load(): Promise<void> {
      busy.value = true
      try {
        show((await aApi.fetchAnalysisMemory()).analysisMemory)
        failure.value = null
      } catch (error) {
        aOnFailureDetail(error)
        failure.value = { key: 'settings.analysisMemoryLoadFailed' }
      } finally {
        busy.value = false
      }
    },
    async setKeepClosedShown(aValue: boolean): Promise<boolean> {
      keepClosedShown.value = aValue
      const ok = await put({ ...saved.value, keepClosedShown: aValue })
      // Отказ — переключатель обратно к тому, что сервер действительно держит.
      keepClosedShown.value = saved.value.keepClosedShown
      return ok
    },
    async saveBudget(): Promise<boolean> {
      const value = parseAnalysisMemoryBudget(budgetText.value)
      if (value === null) return false // отказ формы уже на месте; на сервер негодное не уходит
      const ok = await put({ ...saved.value, budgetGb: value })
      if (ok) budgetText.value = String(saved.value.budgetGb)
      return ok
    },
  }
}

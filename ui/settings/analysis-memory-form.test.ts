// ЗАМОК analysis-memory AMS1.3 (F-0131, AMS-D2, AMS-D4): форма «Память анализов спектра» раздела «Аудио-кэш».
//
//   * до загрузки и при отказе загрузки — умолчания (выключено, 3 ГБ);
//   * порог: целое от 1 до 64 — годен; 0, 65, 2.5, пусто, «abc», «-1» — отказ формы на месте, кнопка недоступна, на
//     сервер негодное не уходит; граница — та же, что у сервера (`analysis-memory.ts`);
//   * сохранение порога шлёт {keepClosedShown сохранённый, budgetGb новый} и показывает то, что вернул сервер;
//   * переключатель сохраняется сразу; отказ — возвращается к сохранённому значению, сообщение на месте.
//
// Сервер — подставной объект с той же формой, что audioApi (fetchAnalysisMemory / putAnalysisMemory); вкладка на
// настоящем audioApi — в settings-tab-actions.test.ts.
import { describe, expect, test } from 'bun:test'

import { checkAnalysisMemory, type AnalysisMemorySettings } from './analysis-memory'
import { parseAnalysisMemoryBudget, useAnalysisMemoryForm, type AnalysisMemoryFormApi } from './analysis-memory-form'

function fakeApi(aInitial: AnalysisMemorySettings) {
  let stored = aInitial
  const puts: AnalysisMemorySettings[] = []
  const behaviour = { failGet: false, failPut: false }
  const api: AnalysisMemoryFormApi = {
    fetchAnalysisMemory: async () => {
      if (behaviour.failGet) throw new Error('server down')
      return { analysisMemory: stored }
    },
    putAnalysisMemory: async (aSettings) => {
      puts.push(aSettings)
      if (behaviour.failPut) throw new Error('500')
      const checked = checkAnalysisMemory(aSettings) // сервер проверяет тем же правилом
      if (!checked.ok) throw new Error(checked.message)
      stored = checked.settings
      return { analysisMemory: stored }
    },
  }
  return { api, puts, behaviour, stored: () => stored }
}

describe('AMS1.3: форма памяти анализов', () => {
  test('до загрузки — умолчания; загрузка показывает сохранённое на сервере', async () => {
    const server = fakeApi({ keepClosedShown: true, budgetGb: 10 })
    const form = useAnalysisMemoryForm(server.api)
    expect(form.keepClosedShown.value).toBe(false)
    expect(form.budgetText.value).toBe('3')
    await form.load()
    expect(form.keepClosedShown.value).toBe(true)
    expect(form.budgetText.value).toBe('10')
    expect(form.failure.value).toBeNull()
    expect(form.canSaveBudget.value).toBe(false)
  })

  test('отказ загрузки — умолчания и сообщение на месте; подробность уходит в свой канал', async () => {
    const server = fakeApi({ keepClosedShown: true, budgetGb: 10 })
    server.behaviour.failGet = true
    const details: unknown[] = []
    const form = useAnalysisMemoryForm(server.api, (aError) => details.push(aError))
    await form.load()
    expect(form.failure.value).toEqual({ key: 'settings.analysisMemoryLoadFailed' })
    expect(form.budgetText.value).toBe('3')
    expect(details.length).toBe(1)
  })

  test('AMS-D4: границы порога — 1 и 64 годны, остальное — отказ формы, на сервер не уходит', async () => {
    expect([1, 3, 64].map((aValue) => parseAnalysisMemoryBudget(String(aValue)))).toEqual([1, 3, 64])
    expect(['0', '65', '2.5', '', '  ', 'abc', '-1', '1e1', '010x'].map((aText) => parseAnalysisMemoryBudget(aText))).toEqual(
      Array(9).fill(null),
    )
    expect(parseAnalysisMemoryBudget(' 12 ')).toBe(12)

    const server = fakeApi({ keepClosedShown: false, budgetGb: 3 })
    const form = useAnalysisMemoryForm(server.api)
    await form.load()
    for (const bad of ['0', '65', '2.5', '']) {
      form.budgetText.value = bad
      expect(form.budgetError.value).toEqual({ key: 'settings.analysisMemoryBudgetInvalid', params: { min: 1, max: 64 } })
      expect(form.canSaveBudget.value).toBe(false)
      expect(await form.saveBudget()).toBe(false)
    }
    expect(server.puts).toEqual([])
    form.budgetText.value = '64'
    expect(form.budgetError.value).toBeNull()
    expect(form.canSaveBudget.value).toBe(true)
  })

  test('сохранение порога: тело — сохранённый переключатель и новый порог; форма показывает ответ сервера', async () => {
    const server = fakeApi({ keepClosedShown: true, budgetGb: 3 })
    const form = useAnalysisMemoryForm(server.api)
    await form.load()
    form.budgetText.value = '10'
    expect(await form.saveBudget()).toBe(true)
    expect(server.puts).toEqual([{ keepClosedShown: true, budgetGb: 10 }])
    expect(form.saved.value).toEqual({ keepClosedShown: true, budgetGb: 10 })
    expect(form.budgetText.value).toBe('10')
    expect(form.canSaveBudget.value).toBe(false)
  })

  test('переключатель сохраняется сразу с сохранённым порогом (не с набранным в поле); отказ — откат и сообщение', async () => {
    const server = fakeApi({ keepClosedShown: false, budgetGb: 5 })
    const form = useAnalysisMemoryForm(server.api)
    await form.load()
    form.budgetText.value = '20' // набрано, но не сохранено
    expect(await form.setKeepClosedShown(true)).toBe(true)
    expect(server.puts).toEqual([{ keepClosedShown: true, budgetGb: 5 }])
    expect(form.keepClosedShown.value).toBe(true)
    expect(form.budgetText.value).toBe('20') // набранное не затёрто

    server.behaviour.failPut = true
    expect(await form.setKeepClosedShown(false)).toBe(false)
    expect(form.keepClosedShown.value).toBe(true) // откат к тому, что сервер держит
    expect(form.failure.value).toEqual({ key: 'settings.analysisMemorySaveFailed' })
    expect(server.stored()).toEqual({ keepClosedShown: true, budgetGb: 5 })
  })
})

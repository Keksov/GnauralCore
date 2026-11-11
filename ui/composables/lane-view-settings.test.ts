// ЗАМОК LNP1.1 (план lane-panel, LNP-D6, LNP-D7): НАСТРОЙКИ «ВНЕШНИЙ ВИД → ДОРОЖКИ».
//
// Что запирается:
//   * умолчания при пустом хранилище: выпадашка «Скрытые» в тулбаре — ВЫКЛ (владелец п. 5.1 «по умолчанию
//     off»), клик по имени дорожки открывает панель — ВКЛ (п. 6); подгрузка умолчания ничего не пишет;
//   * смена пишет ref (тот же модульный синглтон, что читают потребители) и localStorage под ключом хоста;
//   * сохранённое читается при первом обращении; мусор — остаётся умолчание;
//   * чтение ЛЕНИВОЕ: импорт модуля имени ключа не спрашивает, а обращение до того, как хост назвал ключи,
//     ничего не читает и не «защёлкивается» — следующее обращение после настройки хоста прочтёт хранилище.
import { afterAll, describe, expect, test } from 'bun:test'
import { configureViewKeys } from '../view-keys'

const storageMap = new Map<string, string>()
const globals = globalThis as unknown as { localStorage?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
globals.localStorage = {
  getItem: (aKey: string): string | null => storageMap.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void storageMap.set(aKey, aValue),
  removeItem: (aKey: string): void => void storageMap.delete(aKey),
  clear: (): void => storageMap.clear(),
}
// Импорт — БЕЗ настроенных ключей: модуль не должен спрашивать имя на импорте (иначе здесь бросит).
const previousViewKeys = configureViewKeys(null)
const settings = await import('./lane-view-settings')
const {
  DEFAULT_HIDDEN_LANES_TOOLBAR_DROPDOWN,
  DEFAULT_LANE_NAME_CLICK_OPENS_PANEL,
  hiddenLanesToolbarDropdown,
  laneNameClickOpensPanel,
  parseLaneViewFlag,
  resetLaneViewSettingsForTests,
  useHiddenLanesToolbarDropdown,
  useLaneNameClickOpensPanel,
} = settings

const DROPDOWN_KEY = 'mindwave-lane-hidden-toolbar-dropdown'
const NAME_CLICK_KEY = 'mindwave-lane-name-click-opens-panel'

afterAll(() => {
  resetLaneViewSettingsForTests()
  configureViewKeys(previousViewKeys)
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

/** Настоящее движение хоста: `hostKey` оболочки с префиксом MindWave. */
function configureMindWaveKeys(): void {
  configureViewKeys((aRest) => `mindwave-${aRest}`)
}

describe('LNP1.1: флаги «Внешний вид → Дорожки»', () => {
  test('умолчания при пустом хранилище: выпадашка выкл, клик по имени открывает панель; ничего не пишется', () => {
    configureMindWaveKeys()
    storageMap.clear()
    resetLaneViewSettingsForTests()
    expect(DEFAULT_HIDDEN_LANES_TOOLBAR_DROPDOWN).toBe(false)
    expect(DEFAULT_LANE_NAME_CLICK_OPENS_PANEL).toBe(true)
    const dropdown = useHiddenLanesToolbarDropdown()
    const nameClick = useLaneNameClickOpensPanel()
    expect(dropdown).toBe(hiddenLanesToolbarDropdown)
    expect(nameClick).toBe(laneNameClickOpensPanel)
    expect(dropdown.value).toBe(false)
    expect(nameClick.value).toBe(true)
    expect(storageMap.size).toBe(0)
  })

  test('смена пишет синглтон и localStorage под ключом хоста; флаги независимы', () => {
    configureMindWaveKeys()
    storageMap.clear()
    resetLaneViewSettingsForTests()
    const dropdown = useHiddenLanesToolbarDropdown()
    const nameClick = useLaneNameClickOpensPanel()
    dropdown.value = true
    expect(storageMap.get(DROPDOWN_KEY)).toBe('true')
    expect(storageMap.has(NAME_CLICK_KEY)).toBe(false)
    nameClick.value = false
    expect(storageMap.get(NAME_CLICK_KEY)).toBe('false')
    expect(hiddenLanesToolbarDropdown.value).toBe(true)
    expect(laneNameClickOpensPanel.value).toBe(false)
    dropdown.value = false
    expect(storageMap.get(DROPDOWN_KEY)).toBe('false')
  })

  test('сохранённое читается при первом обращении; мусор — остаётся умолчание', () => {
    configureMindWaveKeys()
    for (const [stored, expected] of [['true', true], ['false', false]] as const) {
      storageMap.clear()
      resetLaneViewSettingsForTests()
      storageMap.set(DROPDOWN_KEY, stored)
      storageMap.set(NAME_CLICK_KEY, stored)
      expect(useHiddenLanesToolbarDropdown().value).toBe(expected)
      expect(useLaneNameClickOpensPanel().value).toBe(expected)
    }
    for (const garbage of ['1', '0', '', 'TRUE', '"true"', 'yes']) {
      storageMap.clear()
      resetLaneViewSettingsForTests()
      storageMap.set(DROPDOWN_KEY, garbage)
      storageMap.set(NAME_CLICK_KEY, garbage)
      expect(useHiddenLanesToolbarDropdown().value).toBe(false)
      expect(useLaneNameClickOpensPanel().value).toBe(true)
    }
    expect(parseLaneViewFlag(null)).toBeNull()
    expect(parseLaneViewFlag(true)).toBeNull()
    expect(parseLaneViewFlag('true')).toBe(true)
    expect(parseLaneViewFlag('false')).toBe(false)
  })

  test('до настройки ключей хостом — не читает и не защёлкивается; после — читает', () => {
    storageMap.clear()
    resetLaneViewSettingsForTests()
    storageMap.set(DROPDOWN_KEY, 'true')
    storageMap.set(NAME_CLICK_KEY, 'false')
    configureViewKeys(null)
    expect(useHiddenLanesToolbarDropdown().value).toBe(false)
    expect(useLaneNameClickOpensPanel().value).toBe(true)
    configureMindWaveKeys()
    expect(useHiddenLanesToolbarDropdown().value).toBe(true)
    expect(useLaneNameClickOpensPanel().value).toBe(false)
  })
})

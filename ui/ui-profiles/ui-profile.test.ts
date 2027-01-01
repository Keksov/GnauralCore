// ui-profiles UIP1.4 — замки документа профиля: состав, чтение чужого и негодного файла, раскладка, пресеты.
import { describe, expect, test } from 'bun:test'

import { DEFAULT_SPECTROGRAM_SETTINGS, type SpectrogramUserPreset } from '../composables/spectrogram-settings'
import { serializeUiProfile, UI_PROFILE_KIND } from './profile-file'
import { PROFILE_KEY_NAMES } from './profile-keys'
import {
  collectUiProfileValues,
  layOutUiProfile,
  mergeSpectrogramPresets,
  parseUiProfile,
  type UiProfileValues,
} from './ui-profile'

const LAYOUT = JSON.stringify({
  v: 1,
  root: {
    kind: 'split', axis: 'row', sizePx: null,
    children: [
      { kind: 'cell', panelId: 'track-list', sizePx: 300 },
      { kind: 'cell', panelId: 'tracks', sizePx: null },
    ],
  },
})

const preset = (id: string, name: string, gain: number): SpectrogramUserPreset =>
  ({ id, name, settings: { ...DEFAULT_SPECTROGRAM_SETTINGS, gain } })

/** По одному разному значению на каждое имя; у сложных — настоящий вид. */
function everyValue(): Map<string, string> {
  const values = new Map(PROFILE_KEY_NAMES.map((aName, aIndex) => [aName, `v${aIndex}`]))
  values.set('panel-layout', LAYOUT)
  values.set('spectrogram-user-presets', JSON.stringify([preset('p1', 'Мой', 7)]))
  values.set('spectrogram-active-preset', 'p1')
  return values
}

const collect = (aStored: ReadonlyMap<string, string>): UiProfileValues =>
  collectUiProfileValues((aName) => aStored.get(aName) ?? null)

const readBack = (aValues: UiProfileValues): UiProfileValues => {
  const reading = parseUiProfile(serializeUiProfile({ name: 'Мой вид', savedAt: '2027-01-02T10:00:00.000Z', values: aValues }))
  if (!reading.ok) throw new Error(reading.reason)
  expect(reading.profile.name).toBe('Мой вид')
  expect(reading.profile.savedAt).toBe('2027-01-02T10:00:00.000Z')
  return reading.profile.values
}

const noNewId = (): string => { throw new Error('новый id не нужен') }

describe('собрать, записать, прочитать, разложить', () => {
  test('вид возвращается тем же, строка в строку, по каждому имени', () => {
    const stored = everyValue()
    const plan = layOutUiProfile(readBack(collect(stored)), null, noNewId)
    expect([...plan].sort()).toEqual([...stored].sort())
  })

  test('чего в виде не было, то при раскладке убирается: действует умолчание программы', () => {
    const values = readBack(collect(new Map([['tracks-minimap-hidden', 'true']])))
    expect(values).toEqual({ 'tracks-minimap-hidden': 'true' })
    const plan = layOutUiProfile(values, null, noNewId)
    expect(plan.size).toBe(PROFILE_KEY_NAMES.length)
    expect([...plan].filter(([, aValue]) => aValue !== null)).toEqual([['tracks-minimap-hidden', 'true']])
  })

  test('личное в профиль не берётся, а открытость форм — ни в профиль, ни из него', () => {
    const personal = { 'audio-recent-files': '["C:/Users/me/a.gnaural"]', 'fs-browser-open': '1', 'panel-voice-create-open': '1' }
    expect(collect(new Map(Object.entries(personal)))).toEqual({})
    expect([...layOutUiProfile(personal, null, noNewId).keys()].filter((aName) => aName in personal)).toEqual([])
  })

  test('отсоединённая панель записана на прежнем месте в окне', () => {
    expect(collect(new Map([
      ['panel-track-list-mode', 'detached'], ['panel-track-list-prev-mode', 'docked'],
      ['panel-undo-journal-mode', 'detached'],
      ['fs-browser-win-mode', 'detached'], ['panel-file-open-prev-mode', 'docked'],
    ]))).toEqual({
      'panel-track-list-mode': 'docked', 'panel-track-list-prev-mode': 'docked',
      'panel-undo-journal-mode': 'floating',
      'fs-browser-win-mode': 'docked', 'panel-file-open-prev-mode': 'docked',
    })
  })
})

describe('чужой и негодный файл', () => {
  const file = (aOver: Record<string, unknown>): string => JSON.stringify({
    kind: UI_PROFILE_KIND, schemaVersion: 1, name: 'x', savedAt: '2027-01-02T10:00:00.000Z', values: {}, ...aOver,
  })

  test('чужие ключи и не строки отброшены, свои остались', () => {
    const reading = parseUiProfile(`\uFEFF${file({
      values: { 'gtrack-base-scale': 'linear', 'audio-recent-files': '[]', 'mindwave-gtrack-base-scale': 'log', 'follow-viewport': 5, nonsense: 'x' },
    })}`)
    expect(reading).toEqual({
      ok: true, profile: { name: 'x', savedAt: '2027-01-02T10:00:00.000Z', values: { 'gtrack-base-scale': 'linear' } },
    })
  })

  test('негодный файл отвергнут, файл более новой программы назван отдельно', () => {
    const notAProfile = ['', '{', '[]', 'null', '"x"', '{}', file({ kind: 'other' }), file({ schemaVersion: '1' }),
      file({ schemaVersion: 0 }), file({ name: 5 }), file({ savedAt: null }), file({ values: [] }), file({ values: null })]
    expect(notAProfile.map((aText) => parseUiProfile(aText))).toEqual(notAProfile.map(() => ({ ok: false, reason: 'not-a-profile' })))
    // Форма новой схемы нам неизвестна, поэтому версия проверяется раньше остального.
    expect(parseUiProfile(file({ schemaVersion: 2, values: null }))).toEqual({ ok: false, reason: 'newer-version' })
  })

  test('негодная раскладка отброшена, а неизвестная панель убрана из годной', () => {
    expect(collect(new Map([['panel-layout', '{"v":1}']]))).toEqual({})
    const withStranger = LAYOUT.replace('"track-list"', '"spectrum-settings"')
    expect(JSON.parse(collect(new Map([['panel-layout', withStranger]]))['panel-layout'] ?? '')).toEqual({
      v: 1, root: { kind: 'cell', panelId: 'tracks', sizePx: null },
    })
  })
})

describe('пресеты спектра (UIP-D8)', () => {
  const own = [preset('a', 'Свой', 1), preset('b', 'Общий', 2)]

  test('одинаковый под другим id не удваивается, активным становится пресет пользователя', () => {
    expect(mergeSpectrogramPresets(own, [preset('z', 'Общий', 2)], 'z', noNewId)).toEqual({ presets: own, activeId: 'b' })
  })

  test('тот же id и другое содержимое — новый id, и активный идёт за ним', () => {
    const ids = ['b', 'n1'] // первый занят — берётся следующий
    expect(mergeSpectrogramPresets(own, [preset('a', 'Чужой', 9)], 'a', () => ids.shift() ?? 'пусто')).toEqual({
      presets: [...own, preset('n1', 'Чужой', 9)], activeId: 'n1',
    })
  })

  test('разные с одним именем остаются оба', () => {
    expect(mergeSpectrogramPresets(own, [preset('c', 'Общий', 3)], null, noNewId)).toEqual({
      presets: [...own, preset('c', 'Общий', 3)], activeId: null,
    })
  })

  test('встроенный активный остаётся, указывающий в никуда — снимается, даже если такой id есть у пользователя', () => {
    expect(mergeSpectrogramPresets(own, [], 'audacity', noNewId).activeId).toBe('audacity')
    expect(mergeSpectrogramPresets(own, [], 'a', noNewId).activeId).toBeNull()
  })

  test('профиль без пресетов своих у пользователя не отнимает', () => {
    const plan = layOutUiProfile({}, JSON.stringify(own), noNewId)
    expect(JSON.parse(plan.get('spectrogram-user-presets') ?? '')).toEqual(own)
    expect(plan.get('spectrogram-active-preset')).toBeNull()
  })
})

// ui-profiles UIP3.2 (UIP-D3, C5) — замок: в профиль идёт то, что на экране, а не то, что в хранилище.
import { afterAll, expect, test } from 'bun:test'

import { configureViewKeys } from '../view-keys'
import { collectViewInForce, provideViewInForce } from './view-in-force'

const globals = globalThis as { localStorage?: unknown }
const realStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const previousKeys = configureViewKeys((aRest) => `some-${aRest}`)
afterAll(() => {
  configureViewKeys(previousKeys)
  if (realStorage === undefined) delete globals.localStorage
  else Object.defineProperty(globalThis, 'localStorage', realStorage)
})

test('показанное старше сохранённого; последний показавший отвечает; прочее — из хранилища', () => {
  const stored: Record<string, string> = {
    'some-tracks-waveform': '{"minimap":"overlay"}',
    'some-follow-viewport': 'false',
    'some-audio-recent-files': '[]',
    'follow-viewport': 'без префикса',
  }
  globals.localStorage = { getItem: (aKey: string) => stored[aKey] ?? null }
  // В общем прогоне стор сводных блоков уже мог назвать свой вид (bun делит модули между файлами) — он здесь не предмет.
  const { 'tracks-overall-folded': _foreign, ...values } = collectViewInForce()
  expect(values).toEqual({ 'tracks-waveform': '{"minimap":"overlay"}', 'follow-viewport': 'false' })
  provideViewInForce('tracks-waveform', () => '{"minimap":"none"}')
  let live = '{"minimap":"waveform"}'
  provideViewInForce('tracks-waveform', () => live)
  expect(collectViewInForce()['tracks-waveform']).toBe('{"minimap":"waveform"}')
  live = '{"minimap":"spectrogram"}'
  expect(collectViewInForce()['tracks-waveform']).toBe('{"minimap":"spectrogram"}')
})

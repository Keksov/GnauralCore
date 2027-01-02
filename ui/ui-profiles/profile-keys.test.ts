// ui-profiles UIP1.3 — замок состава профиля (UIP-D1, UIP-D2). Список выписан целиком: ключ, сменивший класс, и новая
// панель меняют содержимое файлов, которые люди переносят между компьютерами, и это должно быть видно в правке.
import { describe, expect, test } from 'bun:test'

import { gnauralModule } from '../module'
import { GNAURAL_PANEL_IDS, PANEL_PROFILE_PARTS } from '../panel-ids'
import { VIEW_KEY_CLASSES, type ViewKeyName } from '../view-keys'
import { OWN_VIEW_NAMES, PROFILE_KEY_NAMES } from './profile-keys'

const EDITOR_NAMES = [
  'editor-background-mode', 'follow-viewport',
  'fs-browser-cols', 'fs-browser-dock-size', 'fs-browser-float', 'fs-browser-icon-size', 'fs-browser-show-hidden',
  'fs-browser-sort-dir', 'fs-browser-sort-key', 'fs-browser-view', 'fs-browser-win-mode',
  'gtrack-base-scale', 'lane-hidden-toolbar-dropdown', 'lane-name-click-opens-panel',
  'overall-spectrum-auto-range', 'panel-spectrum-settings-groups',
  'spectrogram-active-preset', 'spectrogram-channel-overrides', 'spectrogram-overrides-link',
  'spectrogram-settings', 'spectrogram-user-presets',
  'tracks-minimap-hidden', 'tracks-overall-folded', 'tracks-spectrogram-track-heights', 'tracks-track-layout',
  'tracks-waveform', 'tracks-waveform-track-heights',
  'undo-journal-branches-inline', 'undo-journal-branches-inline-track-history',
  'undo-journal-sort', 'undo-journal-sort-track-history',
]
const PANELS_WITH_OPEN = [
  'lane-spectrum-settings', 'lint-problems', 'point-inspector', 'schedule-props', 'track-editor', 'track-history',
  'track-list', 'undo-journal',
]
/** Формы, которые профиль не открывает (UIP-D2); четвёртая, «Открыть файл», живёт под прежними именами. */
const FORMS = ['project-name', 'project-new', 'voice-create']

describe('состав профиля', () => {
  test('ровно эти имена, без повторов и без префикса хоста', () => {
    const fields = (aIds: readonly string[], aFields: readonly string[]): string[] =>
      aIds.flatMap((aId) => aFields.map((aField) => `panel-${aId}-${aField}`))
    expect([...PROFILE_KEY_NAMES].sort()).toEqual([
      ...EDITOR_NAMES,
      'panel-layout',
      'panel-file-open-prev-mode',
      ...fields(PANELS_WITH_OPEN, ['mode', 'prev-mode', 'dock-size', 'float', 'open']),
      ...fields(FORMS, ['mode', 'prev-mode', 'dock-size', 'float']),
    ].sort())
  })

  test('личное, данные файлов и поведение в профиль не попадают', () => {
    const others = Object.entries(VIEW_KEY_CLASSES).filter(([, aClass]) => aClass !== 'view').map(([aName]) => aName)
    expect(others.sort()).toEqual([
      'audio-recent-files', 'editor-tabs', 'fs-browser-favorites', 'fs-browser-last-dir', 'fs-browser-open',
      'fs-browser-type-filter', 'gtrack-lane-spectrum', 'gtrack-lane-spectrum-range', 'gtrack-lane-spectrum-window',
      'gtrack-lanes', 'gtrack-mix-excluded', 'gtrack-point-drag-mode', 'menu-mru', 'new-project-defaults',
      'point-table-tail-ask', 'point-table-tail-mode', 'tracks-timeformat', 'ui-profile-mark', 'ui-profile-switch', 'undo-journal-settings',
    ] satisfies ViewKeyName[])
    expect(PROFILE_KEY_NAMES.filter((aName) => others.includes(aName as ViewKeyName))).toEqual([])
  })

  // UIP-D15: слово владельца 2027-01-02 — «всё про редактор, кроме спектра»; список панелей файла, журналы и выбор
  // файла общие. Прочее применение к одному проекту не трогает, и об этом человеку сказано в окне.
  test('проекту своими бывают ровно эти имена, и все они — из профиля', () => {
    const common = EDITOR_NAMES.filter((aName) => !['tracks-minimap-hidden', 'tracks-overall-folded',
      'tracks-spectrogram-track-heights', 'tracks-track-layout', 'tracks-waveform', 'tracks-waveform-track-heights',
      'fs-browser-win-mode', 'fs-browser-dock-size', 'fs-browser-float'].includes(aName))
    expect(PROFILE_KEY_NAMES.filter((aName) => !OWN_VIEW_NAMES.has(aName)).sort()).toEqual(common.sort())
    expect([...OWN_VIEW_NAMES].filter((aName) => !PROFILE_KEY_NAMES.includes(aName))).toEqual([])
  })

  test('каждая панель, которую модуль показывает в отдельном окне, есть в списке панелей', () => {
    const ids: readonly string[] = GNAURAL_PANEL_IDS
    expect(gnauralModule.panels.map((aPanel) => aPanel.id).filter((aId) => !ids.includes(aId))).toEqual([])
    expect(PANEL_PROFILE_PARTS.tracks).toBe('layout')
  })
})

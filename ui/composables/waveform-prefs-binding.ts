// GAF1.1 (F-0167) — настройки вида волны ('waveform', PR2.3) открытого файла: чтение секции и запись правок.
//
// Вынесено из TracksPanel.vue, чтобы правило «не прочиталось — не "секции нет"» держал юнит на настоящей
// привязке (компоненты .vue юниты не поднимают). Сами настройки и их разбор остались у панели.
//
// Порядок старшинства прежний (PR-D13): секция файла → умолчание редактора (localStorage). Правка владельца
// пишет оба адреса; показ файла умолчания редактора не трогает (UIP-D13 плана ui-profiles) — иначе открытый файл
// со своими настройками становился видом всех файлов без своих. У проекта со своим видом (UIP-D15) умолчание — его
// собственное; вид, заменённый извне, читается заново вместе с секцией.
import { getCurrentScope, onScopeDispose, watch, type WatchSource } from 'vue'

import { fileViewVersion } from './file-view'
import { followProjectSection, writeProjectSectionFor, type SectionFollow } from './use-project'

const SECTION_NAME = 'waveform'

export interface WaveformPrefsBinding {
  readonly filePath: () => string | null
  /** Всё, из чего состоят настройки. */
  readonly sources: WatchSource<unknown>[]
  readonly snapshot: () => Record<string, unknown>
  /** Показать настройки файла; `null` — своих нет, показать умолчание редактора. */
  readonly apply: (aStored: object | null) => void
  readonly saveEditorDefault: (aPrefs: Record<string, unknown>) => void
}

/** Привязать настройки к секции файла. Зовётся один раз, в setup панели или в области эффектов. */
export function bindProjectWaveformPrefs(aOptions: WaveformPrefsBinding): void {
  let follow: SectionFollow | null = null
  /** Настройки, показанные файлом: пока они те же, правки не было. `unread` — умолчание вместо непрочитанной секции. */
  let shown: { readonly prefs: string; readonly unread: boolean } | null = null

  watch([aOptions.filePath, () => fileViewVersion(aOptions.filePath())] as const, ([path]) => {
    follow?.stop()
    follow = null
    shown = null
    if (path === null) return
    follow = followProjectSection(path, SECTION_NAME, (read) => {
      if (path !== aOptions.filePath()) return
      // Section absent -> the editor defaults (PR-D13: absence means "no project override").
      aOptions.apply(read.state === 'value' && typeof read.value === 'object' ? read.value : null)
      shown = { prefs: JSON.stringify(aOptions.snapshot()), unread: read.state === 'failed' }
    })
    // editor-tabs ET2.5 (F-0111): the panel is mounted per tab — with its file ALREADY open — so the
    // restore must run on mount too; reacting only to a change would never read the file's prefs.
  }, { immediate: true })

  watch(aOptions.sources, () => {
    const prefs = aOptions.snapshot()
    const isShowing = shown !== null && JSON.stringify(prefs) === shown.prefs
    // Показанное вместо непрочитанного файлу не принадлежит; прочитанное закрепляется за ним, как и прежде.
    if (isShowing && shown?.unread === true) return
    if (!isShowing) {
      shown = null
      aOptions.saveEditorDefault(prefs)
    }
    const path = aOptions.filePath()
    if (path === null) return
    // GAF-D4: настройки — значение цельное; правка до чтения остаётся владельца, позднее чтение её не сменит.
    follow?.stop()
    writeProjectSectionFor(path, SECTION_NAME, prefs)
  }, { deep: true })

  if (getCurrentScope() !== undefined) onScopeDispose(() => follow?.stop())
}

// GAF3.1 (gnauralcore-audit-fixes, GAF-D7) — ХРАНЕНИЕ НАСТРОЕК ДОРОЖЕК ОТКРЫТОГО ФАЙЛА.
//
// У каждой настройки два адреса: секция проекта — источник правды (PR2.1, PR-D11) — и per-path запись
// localStorage — первая краска, страховка и разовый засев проекта, у которого секции ещё нет. У скрытий
// линта локальной копии нет намеренно (LP3.2, PR-D13). Правила одни на все карты (спектр, диапазон,
// окно, микс, скрытия) и живут в `storedSetting`; у раскладки дорожек — только адреса, засев и чтение: её
// разбор связан с голосами и журналом и остался у слоя.
//
// GAF1.1 (F-0167): непрочитанная секция — не «секции нет»: на экране локальная копия, в проект она не
// пишется, а секция читается снова (`followProjectSection`). Правка владельца за это время (GAF-D4) у карт
// ложится по тронутым записям поверх записанного, у раскладки — целиком.
//
// Состояние — экземпляра: хранилище строит себе каждый слой дорожек (вкладка).
import { ref, type Ref } from 'vue'

import { viewKey } from '../view-keys'
import { isGTrackLintRule, type GTrackDiagnostic, type GTrackLintIgnore, type GTrackLintRule } from './gtrack-lint'
// NP2.4 (NP-D5): ключи-карты `Record<путь, …>` объявлены отдельно — их читает ещё и перенос состояния при
// переименовании (per-path-storage.ts).
import {
  GTRACK_LANES_KEY_NAME,
  GTRACK_LANE_SPECTRUM_KEY_NAME,
  GTRACK_LANE_SPECTRUM_RANGE_KEY_NAME,
  GTRACK_LANE_SPECTRUM_WINDOW_KEY_NAME,
  GTRACK_MIX_EXCLUDED_KEY_NAME,
} from './gtrack-storage-keys'
import { readMixSection, stampLanesSection, stampMixSection } from './lifecycle-section-stamp'
import { mergeStoredSettings, type SpectrogramSettings } from './spectrogram-settings'
import type { StoredLane } from './use-gtrack-lanes'
import { followProjectSection, writeProjectSectionFor, type SectionFollow, type SectionRead } from './use-project'

export const SECTION_LANES = 'gtrackLanes'
export const SECTION_MIX_EXCLUDED = 'mixExcluded'

// ── Локальная копия: карта `Record<путь, …>` под одним ключом ────────────────────────────────────────

// GCY4.3 (GCY-D22): полное имя ключа строит хост, поэтому берётся оно в момент обращения и внутри того же
// try, что и само обращение к localStorage.
function readLocalMap(aStorageKey: () => string): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(aStorageKey())
    const parsed = raw === null ? null : (JSON.parse(raw) as unknown)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function writeLocalEntry(aStorageKey: () => string, aPath: string, aValue: unknown): void {
  try {
    const all = readLocalMap(aStorageKey)
    all[aPath] = aValue
    localStorage.setItem(aStorageKey(), JSON.stringify(all))
  } catch {
    // ignore
  }
}

// ── Раскладка ────────────────────────────────────────────────────────────────────────────────────────

const LANES_STORAGE_KEY = (): string => viewKey(GTRACK_LANES_KEY_NAME)

/** Раскладка файла в локальной копии, как она лежит (разбор — у слоя). */
export function readLocalLanes(aPath: string): unknown {
  return readLocalMap(LANES_STORAGE_KEY)[aPath]
}

/** Записать раскладку пути по ОБОИМ адресам. Одна пара на запись слоя и на запись заготовки мимо
 *  экрана (`storeTemplateLanesFor`): разъехавшиеся адреса — это ровно «секция говорит одно, первая
 *  краска — другое».
 *
 *  QF2 (QF-D7): `aJournalAt` — позиция журнала, которой раскладка соответствует (null — не знаем, см.
 *  lifecycle-section-stamp.ts). Пометку несёт только секция: localStorage — первая краска до журнала,
 *  ей сверять не с чем, и её форма (массив под ключом пути) остаётся прежней. */
export function writeStoredLanes(aPath: string, aSnapshot: StoredLane[], aJournalAt: string | null): void {
  writeLocalEntry(LANES_STORAGE_KEY, aPath, aSnapshot)
  writeProjectSectionFor(aPath, SECTION_LANES, stampLanesSection(aSnapshot, aJournalAt))
}

// ── Хранилище слоя ───────────────────────────────────────────────────────────────────────────────────

/** SA2.1 (SA-D2 rev): per-lane manual Y-range — only the fields the owner actually entered.
 *  A present field beats the auto range for that field; an absent one lets auto (or the
 *  inherited settings) through. */
export interface LaneSpectrumRange {
  startHz?: number
  stopHz?: number
}

function sanitizeLaneSpectrumRange(raw: unknown): LaneSpectrumRange | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  const out: LaneSpectrumRange = {}
  if (typeof o.startHz === 'number' && Number.isFinite(o.startHz) && o.startHz >= 0) out.startHz = o.startHz
  if (typeof o.stopHz === 'number' && Number.isFinite(o.stopHz) && o.stopHz > 0) out.stopHz = o.stopHz
  return out.startHz !== undefined || out.stopHz !== undefined ? out : null
}

export interface LaneSettingsDeps {
  readonly filePath: Readonly<Ref<string | null>>
  /** Позиция журнала показанного состояния — пометка секций раскладки и микса (QF-D7). */
  readonly journalAt: () => string | null
  /** Секция раскладки прочитана и есть. (Нет её — хранилище само засевает её локальной копией.) */
  readonly onLanesRead: (aStored: unknown) => void
  /** Микс взят из секции с этой пометкой: догнать журнал. `true` — хоть один шаг переигран. */
  readonly onMixRead: (aJournalAt: string | null) => boolean
}

interface SettingSpec<T> {
  readonly section: string
  /** Ключ локальной копии; null — её у настройки нет. */
  readonly localKey: (() => string) | null
  readonly empty: () => T
  /** Разбор записанного — один на оба адреса; null — на настройку не похоже. */
  readonly parse: (aRaw: unknown) => T | null
  /** Прочитанное значение секции значит «секции нет»: её засевает локальная копия. */
  readonly missing: (aStored: unknown) => boolean
  /** Есть ли что засевать; и форма, в которой локальная копия ложится в секцию. */
  readonly seed: (aLocal: unknown) => { readonly value: unknown } | null
  readonly toLocal: (aValue: T) => unknown
  readonly toSection: (aValue: T) => unknown
  /** Записи карты по id — по ним узнаётся тронутое, пока секция не прочитана. */
  readonly entries: (aValue: T) => Readonly<Record<string, unknown>>
  /** Положить запись (undefined — убрать) поверх записанного; `aWhole` — если записанного нет. */
  readonly patch: (aStored: unknown, aId: string, aValue: unknown, aWhole: unknown) => unknown
}

interface StoredSetting<T> {
  readonly section: string
  readonly value: Ref<T>
  /** Первая краска: локальная копия открытого файла, нет её — пусто. */
  readonly restoreLocal: () => void
  /** Записать на оба адреса. */
  readonly persist: () => void
  /** Запомнить показанное как исходное: тронутым будет то, что от него отличается. */
  readonly startTracking: () => void
  /** Что тронуто, пока секция не прочитана: запись → её значение (undefined — убрана). */
  readonly touched: () => ReadonlyMap<string, unknown>
  /** Прочитанная секция: показать её или засеять. `true` — показано значение секции. */
  readonly read: (aPath: string, aStored: unknown) => boolean
}

const isObject = (aRaw: unknown): aRaw is object => typeof aRaw === 'object' && aRaw !== null

export type LaneSettingsStore = ReturnType<typeof createLaneSettingsStore>

/** Построить хранилище настроек слоя. Зовётся в setup слоя один раз. */
export function createLaneSettingsStore(aDeps: LaneSettingsDeps) {
  const { filePath } = aDeps
  const follows = new Map<string, SectionFollow>()

  function storedSetting<T>(aSpec: SettingSpec<T>): StoredSetting<T> {
    const value = ref(aSpec.empty()) as Ref<T>
    /** Карта, какой её видели в последний раз (восстановление или запись), — чтобы узнать тронутое. */
    let seen = new Map<string, string>()
    let touched = new Map<string, unknown>()
    const entriesNow = (): Map<string, string> =>
      new Map(Object.entries(aSpec.entries(value.value)).map(([id, entry]) => [id, JSON.stringify(entry)]))

    return {
      section: aSpec.section,
      value,
      restoreLocal: () => {
        const path = filePath.value
        const local = path === null || aSpec.localKey === null ? undefined : readLocalMap(aSpec.localKey)[path]
        value.value = aSpec.parse(local) ?? aSpec.empty()
      },
      // Секция прочитана — пишется целиком, как всегда; нет — только то, что изменилось с прошлого раза.
      persist: () => {
        const path = filePath.value
        if (path === null) return
        if (aSpec.localKey !== null) writeLocalEntry(aSpec.localKey, path, aSpec.toLocal(value.value))
        const whole = aSpec.toSection(value.value)
        const before = seen
        const now = entriesNow()
        seen = now
        const follow = follows.get(aSpec.section)
        if (follow === undefined || !follow.unread()) {
          writeProjectSectionFor(path, aSpec.section, whole)
          return
        }
        for (const id of new Set([...before.keys(), ...now.keys()])) {
          const text = now.get(id)
          if (before.get(id) === text) continue
          const entry: unknown = text === undefined ? undefined : JSON.parse(text)
          touched.set(id, entry)
          follow.edit(id, (aStored) => aSpec.patch(aStored, id, entry, whole))
        }
      },
      startTracking: () => {
        seen = entriesNow()
        touched = new Map()
      },
      touched: () => touched,
      read: (aPath, aStored) => {
        if (aSpec.missing(aStored)) {
          const seed = aSpec.localKey === null ? null : aSpec.seed(readLocalMap(aSpec.localKey)[aPath])
          if (seed !== null) writeProjectSectionFor(aPath, aSpec.section, seed.value)
          return false
        }
        const parsed = aSpec.parse(aStored)
        if (parsed === null) return false
        value.value = parsed
        return true
      },
    }
  }

  /** Настройка вида `Record<id дорожки, …>`: `parseEntry` отвечает null на негодную запись. */
  function laneMap<T>(aSpec: {
    readonly section: string
    readonly localKey: () => string
    readonly parseEntry: (aRaw: unknown) => T | null
  }): StoredSetting<Record<number, T>> {
    return storedSetting<Record<number, T>>({
      section: aSpec.section,
      localKey: aSpec.localKey,
      empty: () => ({}),
      parse: (aRaw) => {
        if (!isObject(aRaw)) return null
        const out: Record<number, T> = {}
        for (const [id, raw] of Object.entries(aRaw)) {
          const entry = aSpec.parseEntry(raw)
          if (entry !== null) out[Number(id)] = entry
        }
        return out
      },
      missing: (aStored) => !isObject(aStored),
      seed: (aLocal) => (aLocal !== undefined && aLocal !== null && Object.keys(aLocal).length > 0 ? { value: aLocal } : null),
      toLocal: (aValue) => aValue,
      toSection: (aValue) => aValue,
      entries: (aValue) => aValue,
      patch: (aStored, aId, aEntry, aWhole) => {
        const next: Record<string, unknown> = { ...(isObject(aStored) ? aStored : (aWhole as object)) }
        if (aEntry === undefined) delete next[aId]
        else next[aId] = aEntry
        return next
      },
    })
  }

  // GT8.1 (GT-D19): per-lane spectrum-settings override, persisted per file. Absent -> the lane's
  // solo spectrum uses the global settings; present -> an independent SpectrogramSettings.
  const spectrum = laneMap<SpectrogramSettings>({
    section: 'laneSpectrum',
    localKey: () => viewKey(GTRACK_LANE_SPECTRUM_KEY_NAME),
    parseEntry: mergeStoredSettings,
  })
  // SA2.1 (SA-D2 rev): the narrow per-field slot of the owner's manual start/stop (only set fields are stored).
  const spectrumRange = laneMap<LaneSpectrumRange>({
    section: 'laneSpectrumRange',
    localKey: () => viewKey(GTRACK_LANE_SPECTRUM_RANGE_KEY_NAME),
    parseEntry: sanitizeLaneSpectrumRange,
  })
  // SA3.1 (SA-D7): the auto-window seed slot. A lane with a whole-object laneSpectrum override ignores
  // the seed (the override's window is the owner's).
  const spectrumWindow = laneMap<number>({
    section: 'laneSpectrumWindow',
    localKey: () => viewKey(GTRACK_LANE_SPECTRUM_WINDOW_KEY_NAME),
    parseEntry: (aRaw) => (typeof aRaw === 'number' && Number.isFinite(aRaw) && aRaw > 0 ? aRaw : null),
  })
  // owner 2026-07-13: per-voice inclusion in the OVERALL (combined) wave/spectrum — independent of the
  // eye (curve-lane display) and mute (audio). Persisted per file like the lane config, so a same-file
  // reload (Save / mute) keeps it while a file switch loads the new file's set.
  const mix = storedSetting<Set<number>>({
    section: SECTION_MIX_EXCLUDED,
    localKey: () => viewKey(GTRACK_MIX_EXCLUDED_KEY_NAME),
    empty: () => new Set(),
    parse: (aRaw) => {
      const { excluded } = readMixSection(aRaw)
      return excluded === null ? null : new Set(excluded.filter((id): id is number => typeof id === 'number'))
    },
    missing: (aStored) => aStored === null,
    // QF2 (QF-D7): засев — без пометки позиции журнала: localStorage её не знает.
    seed: (aLocal) => (Array.isArray(aLocal) && aLocal.length > 0 ? { value: stampMixSection(aLocal as number[], null) } : null),
    toLocal: (aValue) => [...aValue],
    toSection: (aValue) => stampMixSection([...aValue], aDeps.journalAt()),
    entries: (aValue) => Object.fromEntries([...aValue].map((id) => [String(id), true])),
    patch: (aStored, aId, aEntry, aWhole) => {
      const stored = readMixSection(aStored)
      if (stored.excluded === null) return aWhole
      // Пометка остаётся прежней: она говорит о записанном множестве, а правка — об одном голосе.
      const rest = stored.excluded.filter((id): id is number => typeof id === 'number' && id !== Number(aId))
      return stampMixSection(aEntry === undefined ? rest : [...rest, Number(aId)], stored.journalAt)
    },
  })
  // LP3.2 (LP-D10, бывший BK5-в): «эту проблему больше не показывать» — решение пользователя про
  // конкретный файл, живущее в секции проекта. Правкой модели оно НЕ является и в журнал отмены не
  // пишется (как навигация, PN-D4): отменять здесь нечего, а «вернуть» стоит рядом в самой панели.
  const lintIgnoreKey = (aIgnore: Partial<GTrackLintIgnore>): string => `${aIgnore.voiceId}|${aIgnore.rule}`
  const lint = storedSetting<GTrackLintIgnore[]>({
    section: 'lintIgnores',
    localKey: null,
    empty: () => [],
    // Санитайзер строгий — правило сверяется со списком известных: файл проекта переживает версии
    // редактора, и неизвестное правило иначе висело бы мёртвым скрытием.
    parse: (aRaw) => !Array.isArray(aRaw) ? null : aRaw.flatMap((raw: unknown): GTrackLintIgnore[] => {
      if (!isObject(raw)) return []
      const { voiceId, rule } = raw as { voiceId?: unknown; rule?: unknown }
      return typeof voiceId === 'number' && isGTrackLintRule(rule) ? [{ voiceId, rule }] : []
    }),
    missing: (aStored) => aStored === null,
    seed: () => null,
    toLocal: (aValue) => aValue,
    // Опустевший список пишется пустым массивом — как и у соседних секций: «ничего не скрыто» это
    // осознанное состояние файла, а не отсутствие ответа.
    toSection: (aValue) => aValue.map((i) => ({ voiceId: i.voiceId, rule: i.rule })),
    entries: (aValue) => Object.fromEntries(aValue.map((i) => [lintIgnoreKey(i), { voiceId: i.voiceId, rule: i.rule }])),
    patch: (aStored, aId, aEntry) => {
      const rest = (Array.isArray(aStored) ? aStored : []).filter((raw) => lintIgnoreKey((raw ?? {}) as Partial<GTrackLintIgnore>) !== aId)
      return aEntry === undefined ? rest : [...rest, aEntry]
    },
  })

  // ---- чтение секций ---------------------------------------------------------------------------------

  /** Читаемых секций больше не ждём: файл сменили, слой ушёл или начато новое восстановление. */
  function stopReads(): void {
    for (const follow of follows.values()) follow.stop()
    follows.clear()
  }

  /** Первая краска всех настроек, кроме раскладки (её восстанавливает слой). */
  function restoreLocal(): void {
    spectrum.restoreLocal()
    spectrumRange.restoreLocal()
    spectrumWindow.restoreLocal()
    mix.restoreLocal()
    // LP3.2: страховки у скрытий нет — сбрасываются сразу, иначе чужие пережили бы смену файла.
    lint.restoreLocal()
  }

  function readMix(aPath: string, aStored: unknown): void {
    if (!mix.read(aPath, aStored)) return
    const replayed = aDeps.onMixRead(readMixSection(aStored).journalAt)
    // GAF-D4: шаги, переигранные по пометке, могли быть сделаны ДО правки владельца, пока секция не
    // читалась (добавил голос, исключил его из микса), — последнее слово за правкой.
    if (!replayed || mix.touched().size === 0) return
    const next = new Set(mix.value.value)
    for (const [id, entry] of mix.touched()) {
      if (entry === undefined) next.delete(Number(id))
      else next.add(Number(id))
    }
    mix.value.value = next
    mix.persist()
  }

  /**
   * Начать чтение секций файла. Ответы ПРИДЕРЖАНЫ до `release`: разбираются они после журнала (позиция,
   * с которой сверяется пометка, известна только тогда), а не прочитавшаяся секция приходит сама, когда
   * прочтётся, — тоже не раньше него. Порядок разбора: дорожки, спектр, диапазон, окно, микс, скрытия.
   *
   * `aCurrent` — восстановление всё ещё нужно. `aIgnoreLanes` — раскладку секции не разбирать (NP5.6:
   * документ только что родился из заготовки, и секция описывает прошлое этого пути).
   */
  function startReads(
    aPath: string,
    aCurrent: () => boolean,
    aIgnoreLanes: boolean,
  ): { readonly ready: readonly Promise<unknown>[]; readonly release: () => void } {
    const follow = (aName: string, aApply: (aStored: unknown) => void): void => {
      follows.set(aName, followProjectSection(aPath, aName, (aRead: SectionRead) => {
        if (aCurrent() && aRead.state !== 'failed') aApply(aRead.state === 'value' ? aRead.value : null)
      }, true))
    }
    stopReads()
    for (const setting of [spectrum, spectrumRange, spectrumWindow, mix, lint]) setting.startTracking()
    follow(SECTION_LANES, (aStored) => {
      if (aIgnoreLanes) return
      if (aStored !== null) {
        aDeps.onLanesRead(aStored)
        return
      }
      // No section yet -> one-time migration seeded from localStorage (already applied on screen).
      // QF2 (QF-D7): засев — без пометки позиции журнала: localStorage её не знает.
      const local = readLocalLanes(aPath)
      if (Array.isArray(local) && local.length > 0) writeProjectSectionFor(aPath, SECTION_LANES, stampLanesSection(local as StoredLane[], null))
    })
    for (const setting of [spectrum, spectrumRange, spectrumWindow]) follow(setting.section, (aStored) => void setting.read(aPath, aStored))
    follow(mix.section, (aStored) => readMix(aPath, aStored))
    follow(lint.section, (aStored) => void lint.read(aPath, aStored))
    const started = [...follows.values()]
    return {
      ready: started.map((aFollow) => aFollow.ready),
      release: () => {
        for (const one of started) one.release()
      },
    }
  }

  // ---- действия --------------------------------------------------------------------------------------

  /** Записать раскладку открытого файла. GAF-D4: она цельная — позднее чтение секции правку не сменит. */
  function persistLanes(aSnapshot: StoredLane[]): void {
    const path = filePath.value
    if (path === null) return
    follows.get(SECTION_LANES)?.stop()
    writeStoredLanes(path, aSnapshot, aDeps.journalAt())
  }

  function setMapEntry<T>(aSetting: StoredSetting<Record<number, T>>, aLaneId: number, aEntry: T | null): void {
    const next = { ...aSetting.value.value }
    if (aEntry === null) delete next[aLaneId]
    else next[aLaneId] = aEntry
    aSetting.value.value = next
    aSetting.persist()
  }

  function getLaneSpectrum(laneId: number): SpectrogramSettings | null {
    return spectrum.value.value[laneId] ?? null
  }
  /** Create a lane override (seeded from `seed`, usually the global settings) if absent; return it. */
  function ensureLaneSpectrum(laneId: number, seed: SpectrogramSettings): SpectrogramSettings {
    const existing = spectrum.value.value[laneId]
    if (existing !== undefined) return existing
    const created: SpectrogramSettings = { ...seed }
    setMapEntry(spectrum, laneId, created)
    return created
  }
  function setLaneSpectrum(laneId: number, settings: SpectrogramSettings): void {
    setMapEntry(spectrum, laneId, { ...settings })
  }
  function clearLaneSpectrum(laneId: number): void {
    if (spectrum.value.value[laneId] !== undefined) setMapEntry(spectrum, laneId, null)
  }

  function getLaneSpectrumRange(laneId: number): LaneSpectrumRange | null {
    return spectrumRange.value.value[laneId] ?? null
  }
  /** Record (value) or clear (null) ONE manually entered bound. An empty record is dropped —
   *  a lane without an entry has no manual bounds at all. */
  function setLaneSpectrumRangeField(laneId: number, field: 'startHz' | 'stopHz', value: number | null): void {
    const cur: LaneSpectrumRange = { ...(spectrumRange.value.value[laneId] ?? {}) }
    if (value === null) delete cur[field]
    else cur[field] = value
    setMapEntry(spectrumRange, laneId, cur.startHz === undefined && cur.stopHz === undefined ? null : cur)
  }
  function clearLaneSpectrumRange(laneId: number): void {
    if (spectrumRange.value.value[laneId] !== undefined) setMapEntry(spectrumRange, laneId, null)
  }

  function getLaneSpectrumWindow(laneId: number): number | null {
    return spectrumWindow.value.value[laneId] ?? null
  }
  function setLaneSpectrumWindow(laneId: number, window: number | null): void {
    setMapEntry(spectrumWindow, laneId, window)
  }

  /** Сменить всё множество исключённых из микса (им же пользуется след шага жизненного цикла). */
  function setExcludedFromMix(aNext: Set<number>): void {
    mix.value.value = aNext
    mix.persist()
  }
  function isVoiceInMix(voiceId: number): boolean {
    return !mix.value.value.has(voiceId)
  }
  function setVoiceInMix(voiceId: number, inMix: boolean): void {
    const next = new Set(mix.value.value)
    if (inMix) next.delete(voiceId)
    else next.add(voiceId)
    setExcludedFromMix(next)
  }

  function ignoreDiagnostic(d: GTrackDiagnostic): void {
    if (lint.value.value.some((i) => i.voiceId === d.voiceId && i.rule === d.rule)) return
    lint.value.value = [...lint.value.value, { voiceId: d.voiceId, rule: d.rule }]
    lint.persist()
  }
  function unignoreDiagnostic(voiceId: number, rule: GTrackLintRule): void {
    const next = lint.value.value.filter((i) => !(i.voiceId === voiceId && i.rule === rule))
    if (next.length === lint.value.value.length) return
    lint.value.value = next
    lint.persist()
  }

  return {
    restoreLocal,
    startReads,
    stopReads,
    persistLanes,
    laneSpectrum: spectrum.value,
    getLaneSpectrum,
    ensureLaneSpectrum,
    setLaneSpectrum,
    clearLaneSpectrum,
    laneSpectrumRange: spectrumRange.value,
    getLaneSpectrumRange,
    setLaneSpectrumRangeField,
    clearLaneSpectrumRange,
    laneSpectrumWindow: spectrumWindow.value,
    getLaneSpectrumWindow,
    setLaneSpectrumWindow,
    excludedFromMix: mix.value,
    setExcludedFromMix,
    isVoiceInMix,
    setVoiceInMix,
    lintIgnores: lint.value,
    ignoreDiagnostic,
    unignoreDiagnostic,
  }
}

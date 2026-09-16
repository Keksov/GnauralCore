// new-project NP2.4 (NP-D5): ключи localStorage редактора дорожек, чьё ЗНАЧЕНИЕ — карта
// `Record<путь документа, …>`.
//
// Вынесены из use-gtrack-lanes.ts не ради порядка, а ради ОДНОГО списка. Переименование проекта
// обязано перенести состояние со старого пути документа на новый (per-path-storage.ts), и список
// ключей, который переносчик держал бы у себя строковыми литералами, разошёлся бы с композаблом
// ровно в тот день, когда к раскладке добавят шестой per-path ключ: композабл продолжил бы писать,
// переносчик — молча не переносить.
//
// Модуль намеренно без Vue, без localStorage и без импортов вообще: его читают и композабл
// (4000 строк с Vue, pinia и сетью), и ЧИСТЫЙ юнит переносчика. Через композабл этот список
// импортировать было нельзя — тест переносчика поднимал бы вместе с ним весь редактор.
//
// Сюда попадают ТОЛЬКО карты по путям, и принадлежность проверена по коду записи, а не по имени
// ключа: соседний `mindwave-gtrack-lane-height` — одно число на редактор
// (`localStorage.setItem(KEY, String(laneHeight.value))`), а не карта; `mindwave-gtrack-point-drag-mode`
// и `mindwave-gtrack-base-scale` — тоже настройки редактора, а не документа. Все трое остались в
// use-gtrack-lanes.ts и при переименовании не переносятся, потому что переносить у них нечего.

/** GT2.2: раскладка дорожек — `Record<путь, StoredLane[]>`. */
export const STORAGE_GTRACK_LANES_KEY = 'mindwave-gtrack-lanes'

// GT8.1 (GT-D19): per-file, per-lane spectrum-settings OVERRIDE. A lane WITHOUT an entry uses the
// global spectrogram settings (unchanged behaviour); customizing a lane's solo spectrum stores a
// full independent SpectrogramSettings here (each spectrogram independent, owner req. 36).
export const STORAGE_GTRACK_LANE_SPECTRUM_KEY = 'mindwave-gtrack-lane-spectrum'

// SA2.1 (SA-D2 rev): the owner's EXPLICITLY entered start/stop per lane — a narrow per-field slot,
// deliberately NOT part of the whole-object laneSpectrum override (which set-field seeds from the
// displayed settings, so it cannot distinguish "typed by the owner" from "inherited").
export const STORAGE_GTRACK_LANE_SPECTRUM_RANGE_KEY = 'mindwave-gtrack-lane-spectrum-range'

// SA3.1 (SA-D7, §7б.8 owner): the ONE-TIME auto-window seed of a spectrum sub-lane — a narrow slot
// holding ONLY the window, NOT a whole SpectrogramSettings copy (ensureLaneSpectrum writes 20
// fields into the project, which PR-D13 forbids: never seed defaults).
export const STORAGE_GTRACK_LANE_SPECTRUM_WINDOW_KEY = 'mindwave-gtrack-lane-spectrum-window'

/** owner 2026-07-13: исключение голоса из ОБЩЕГО графика — `Record<путь, number[]>`. */
export const STORAGE_GTRACK_MIX_EXCLUDED_KEY = 'mindwave-gtrack-mix-excluded'

/**
 * Полный per-path список редактора дорожек. Порядок здесь ни на что не влияет — важна полнота:
 * это ЕДИНСТВЕННОЕ место, куда смотрит перенос ключей при переименовании (NP-D5).
 */
export const GTRACK_PER_PATH_STORAGE_KEYS = [
  STORAGE_GTRACK_LANES_KEY,
  STORAGE_GTRACK_LANE_SPECTRUM_KEY,
  STORAGE_GTRACK_LANE_SPECTRUM_RANGE_KEY,
  STORAGE_GTRACK_LANE_SPECTRUM_WINDOW_KEY,
  STORAGE_GTRACK_MIX_EXCLUDED_KEY,
] as const

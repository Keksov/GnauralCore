// lane-panel LNP2.1 (LNP-D1…D4, LNP-D8, LNP-D12, LNP-D13): сериализуемая модель панели «Дорожки».
//
// Панель — мастер-деталь (LNP-D1): слева строки блоков стека, справа форма выбранного. Вид чистый (PW-D11, LNP-D8):
// рисует ОДИН снимок и шлёт по действию на жест; своего состояния gtracks у него нет. Три потребителя контракта, как у
// «Списка треков» (track-list-model.ts): адаптер в окне строит снимок из общих синглтонов и применяет действия сам;
// отсоединённое окно получает снимок по мосту и пересылает действия; родитель отсоединённого окна применяет их тем же
// применителем (`lane-panel-actions.ts`). Поэтому ВСЁ здесь — JSON: снимок и каждое действие идут через BroadcastChannel.
//
// Строки (LNP-D2): по ДОРОЖКАМ, не по голосам — голос может стоять в нескольких дорожках (LNP-D3) и виден в каждой.
// Скрытые дорожки остаются в списке на своих местах (LNP-D6), общие графики документа — тоже строки (LNP-D13); голоса
// без единой дорожки — отдельная группа с «+ дорожка» (LNP-D3). Подписи — данными (режимы, имена голосов, ключ
// локали), а не готовым текстом: язык у вида свой.
//
// Форма — только у ВЫБРАННОЙ строки (риск плана «снимок растёт»). Выбор живёт в синглтоне `lane-panel-selection.ts`
// и переразрешается после пересборки модели (LNP-D12); здесь — чистое правило переразрешения.
import { laneSoloGraphsShown, laneSoloHiddenParts, type LaneSoloGraphsInput } from './lane-solo-graphs'
import type { SoloPart } from './lane-solo-audio'
import { ownModesOf, voiceHasBeatBand, type GTrackMode } from './gtrack-render'
import type { VoicePointMode } from './voice-point-params'
import { laneBlockId, resolveOrder } from './graph-order'
import { laneAccentColor, laneOwnColor, laneStripeColor } from './gtrack-voice-color'
import { laneAudioViewOf, laneIsAudioOnly, type LaneAudioView, type LaneAudioViewShown } from './lane-audio-view'
import type { WaveformFormAction, WaveformFormSnapshot, WaveformScale } from './waveform-form-model'
import type { OverridesAction, OverridesSnapshot } from './overall-spectrum-overrides-model'

// ── выбор строки ────────────────────────────────────────────────────────────────────────────────────

/** Выбранная строка панели. Общие графики адресуются id реестра (`OVERALL_GRAPHS[].id`). */
export type LanePanelSelection =
  | { readonly kind: 'lane'; readonly laneId: number }
  | { readonly kind: 'overall'; readonly graphId: string }

/**
 * Память выбора для переразрешения (LNP-D12): файл, id дорожки и её состав. Id дорожек монотонны внутри слоя
 * (`nextLaneId++`): правка дорожки id сохраняет, а полная пересборка модели (F-0023) чеканит НОВЫЕ id — прежний исчезает,
 * и узнать дорожку остаётся только по составу. Файл — потому что панель одна на страницу, а id дорожек у разных вкладок
 * пересекаются (у каждого файла они начинаются с 1).
 */
export type LanePanelSelectionMemo =
  | { readonly kind: 'lane'; readonly filePath: string | null; readonly laneId: number; readonly voiceIds: readonly number[] }
  | { readonly kind: 'overall'; readonly filePath: string | null; readonly graphId: string }

/**
 * LNP-D12: выбор после пересборки. Другой файл — выбора нет. Дорожка с тем же id — она (состав мог измениться правкой).
 * Id исчез — по составу памяти, тем же способом, что цель редактора трека (`resolveTrackEditorTargetLane`): дорожка,
 * содержащая все голоса памяти, затем — хоть один; пустая дорожка по составу не узнаётся. Общий график — пока он есть в
 * документе. Ничего не нашлось — `null`. Сравнение путей — правило путей проекта хозяина (`aSamePath`).
 */
export function resolveLanePanelSelection(
  aMemo: LanePanelSelectionMemo | null,
  aFilePath: string | null,
  aLanes: readonly { readonly id: number; readonly voiceIds: readonly number[] }[],
  aOverallIds: readonly string[],
  aSamePath: (aLeft: string, aRight: string) => boolean = (aLeft, aRight) => aLeft === aRight,
): LanePanelSelection | null {
  if (aMemo === null) return null
  const sameFile = aMemo.filePath === null || aFilePath === null ? aMemo.filePath === aFilePath : aSamePath(aMemo.filePath, aFilePath)
  if (!sameFile) return null
  if (aMemo.kind === 'overall') return aOverallIds.includes(aMemo.graphId) ? { kind: 'overall', graphId: aMemo.graphId } : null
  const byId = aLanes.find((aLane) => aLane.id === aMemo.laneId)
  if (byId !== undefined) return { kind: 'lane', laneId: byId.id }
  if (aMemo.voiceIds.length === 0) return null
  const exact = aLanes.find((aLane) => aMemo.voiceIds.every((aId) => aLane.voiceIds.includes(aId)))
  if (exact !== undefined) return { kind: 'lane', laneId: exact.id }
  const partial = aLanes.find((aLane) => aLane.voiceIds.some((aId) => aMemo.voiceIds.includes(aId)))
  return partial === undefined ? null : { kind: 'lane', laneId: partial.id }
}

// ── снимок ──────────────────────────────────────────────────────────────────────────────────────────

export interface LanePanelLaneRow {
  readonly kind: 'lane'
  readonly blockId: string
  readonly laneId: number
  /** Подпись строится видом: режимы через «+», затем имена голосов (как заголовок дорожки на трекбаре). */
  readonly modes: readonly GTrackMode[]
  readonly voiceNames: readonly string[]
  /** Состав дорожки (ид голосов). */
  readonly voiceIds: readonly number[]
  /** LCL-D1 (было GT-D20): свой цвет полосы; не задан — у одноголосой цвет её голоса, у многоголосой цвета нет. */
  readonly accentColor: string | null
  readonly hidden: boolean
  readonly folded: boolean
  /** BK8a: дорожка заглушена, когда заглушены ВСЕ её голоса (пустая — нет). */
  readonly muted: boolean
  /** Дорожка «в общем миксе», когда в нём все её голоса (пустая — да). */
  readonly inMix: boolean
  readonly voiceCount: number
}

export interface LanePanelOverallRow {
  readonly kind: 'overall'
  readonly blockId: string
  readonly graphId: string
  readonly labelKey: string
  readonly hidden: boolean
  readonly folded: boolean
}

export type LanePanelRow = LanePanelLaneRow | LanePanelOverallRow

/**
 * LNP3.7 (LNP-D20, п. 13): строка раздела «Голоса» — свойства ГОЛОСА (звук, микс), отдельно от полос. Голос без единой
 * полосы (LNP-D3; полоса скрытая тоже считается) — `laneCount === 0`, у строки «+ полоса».
 */
export interface LanePanelVoiceRow {
  readonly voiceId: number
  readonly label: string
  readonly dotColor: string
  readonly muted: boolean
  readonly inMix: boolean
  readonly laneCount: number
}

/** Строка голоса в форме дорожки: состав (чекбокс) и свойства ГОЛОСА — mute, микс, preparse (LNP-D4). */
export interface LaneFormVoice {
  readonly voiceId: number
  readonly label: string
  readonly type: string
  readonly dotColor: string
  /** LCL-D4: свой цвет голоса (по форме) или null — по палитре; значение пикера на точке. */
  readonly ownColor: string | null
  /** LCL-D6: цвет палитры по ТЕКУЩЕМУ индексу голоса — его пишет «сбросить» у точки. */
  readonly paletteColor: string
  readonly inLane: boolean
  readonly muted: boolean
  readonly inMix: boolean
  /** GT-D9: голос развёрнут генератором — у строки кнопка «зафиксировать». */
  readonly preparse: boolean
}

/** Полная форма выбранной дорожки (LNP-D4): всё, что было в пропсах меню-глаза, плюс голоса. */
export interface LaneFormSnapshot {
  readonly laneId: number
  readonly modes: readonly GTrackMode[]
  readonly voiceNames: readonly string[]
  readonly hidden: boolean
  readonly soloMode: LaneSoloGraphsInput['soloMode']
  readonly soloInline: boolean
  readonly graphsShown: boolean
  readonly hiddenParts: readonly SoloPart[]
  readonly curvesShown: boolean
  readonly beatBand: boolean
  /** sam-voice SAM-D16: есть ли на полосе голос, у которого полоса бита бывает (не SAM и не «Шум»). Пустая полоса — да. */
  readonly beatBandAvailable: boolean
  readonly balanceBand: boolean
  readonly clipBand: boolean
  readonly clipBandAvailable: boolean
  /** Режимы, которые есть у голосов этой полосы и не у всех: «Глубина» у SAM (SAM-D13), «Движение», «Скорость движения» и
   *  «Ширина» у «Шума» (NV-D19). */
  readonly ownModes: readonly VoicePointMode[]
  readonly clipStrip: boolean
  readonly clipStripAvailable: boolean
  /**
   * LNP3.9 (LNP-D22, п. 14): в полосе есть голоса и ВСЕ они — аудиофайлы (PCM). У такой полосы своя форма: частотных
   * графиков у аудиофайла нет (PCV-D17), клипы и уровни — по смыслу. Смешанная и пустая полоса — обычная форма.
   */
  readonly audioOnly: boolean
  /**
   * LNP5.3 (LNP-D24, п. 15): вид аудиополосы — один график клипов «Блоки | Капсулы | Скрыть» и баланс; то, что ВИДНО
   * (laneAudioViewOf). Считается у любой полосы, рисуется только при `audioOnly`.
   */
  readonly audioView: LaneAudioViewShown
  /** LNP5.5 (LNP-D25, п. 16.1): шкала соло-волны полосы (lin | dB) — строка блока «Аудио-графики». */
  readonly soloWaveScale: WaveformScale
  /** LCL-D3: свой цвет полосы (по форме, null — не задан) и цвет её полоски, каким он виден (laneStripeColor). */
  readonly color: { readonly own: string | null; readonly shown: string }
  /** NP-D13: имя голоса, который уберёт «Удалить голос»; `null` — пункта нет. */
  readonly removableVoiceName: string | null
  /** Все голоса расписания по порядку, у каждого — стоит ли он в этой дорожке. */
  readonly voices: readonly LaneFormVoice[]
}

/**
 * LNP4.2 (LNP-D9, LNP-D17): форма выбранной строки общего графика — существующие формы волны и спектра. У остальных
 * общих графиков формы нет (LNP-D13).
 */
export type LanePanelOverallForm =
  | { readonly kind: 'wave'; readonly snapshot: WaveformFormSnapshot }
  | { readonly kind: 'spectrum'; readonly snapshot: OverridesSnapshot }

export interface LanePanelSnapshot {
  /** Не расписание (wav/flac) — у панели нет дорожек; показываются только общие графики. */
  readonly isGnaural: boolean
  readonly rows: readonly LanePanelRow[]
  /** Все голоса расписания в порядке модели (у не-расписания — пусто). */
  readonly voices: readonly LanePanelVoiceRow[]
  readonly selection: LanePanelSelection | null
  /** Форма выбранной дорожки; у выбранного общего графика и без выбора — `null`. */
  readonly form: LaneFormSnapshot | null
  /** LNP4.2: форма выбранной строки «Общая волна» / «Общий спектр»; иначе — `null`. */
  readonly overallForm: LanePanelOverallForm | null
  /** «Скрыть все» / «Показать все» в меню «Раскладка»: true, когда скрыты все дорожки. */
  readonly allLanesHidden: boolean
}

// ── вход сборщика (чистые данные; реактивный адаптер собирает их из gtracks и стора) ──────────────────

export interface LanePanelLaneInput extends LaneSoloGraphsInput {
  readonly id: number
  readonly modes: readonly GTrackMode[]
  readonly hidden: boolean
  readonly folded: boolean
  readonly soloInline: boolean
  readonly curvesHidden: boolean
  readonly beatBand: boolean
  readonly balanceBand: boolean
  /** Уже РАЗРЕШЁННЫЕ переключатели клипов (PCV-D5, PCV-D15) — как их получает канва. */
  readonly clipBand: boolean
  readonly clipBandAvailable: boolean
  readonly clipStrip: boolean
  readonly clipStripAvailable: boolean
  /** LNP-D25: шкала соло-волны (разрешённая — умолчание 'linear' уже подставлено). */
  readonly soloWaveScale: WaveformScale
  /** LCL-D1: свой цвет полосы как записан (по форме или нет — разбирает правило, LCL-D2); null — не задан. */
  readonly color: string | null
}

export interface LanePanelVoiceInput {
  readonly id: number
  readonly label: string
  readonly type: string
  /** Индекс типа голоса (voice-types.ts); PCM — аудиофайл (LNP-D22). */
  readonly typeIndex: number
  readonly dotColor: string
  /** LCL-D4: свой цвет голоса по форме (voiceOwnColor) или null. */
  readonly ownColor: string | null
  /** LCL-D6: цвет палитры по индексу голоса в модели (voicePaletteColor). */
  readonly paletteColor: string
  readonly muted: boolean
  readonly inMix: boolean
  readonly preparse: boolean
}

export interface LanePanelOverallInput {
  readonly graphId: string
  readonly blockId: string
  readonly labelKey: string
  /** PCV3.2: есть ли график в этом документе (нет — не строка). */
  readonly available: boolean
  readonly hidden: boolean
  readonly folded: boolean
}

export interface LanePanelBuildInput {
  readonly isGnaural: boolean
  /** Дорожки в порядке модели (`gtracks.lanes`), скрытые включительно. */
  readonly lanes: readonly LanePanelLaneInput[]
  /** Голоса расписания в порядке модели. */
  readonly voices: readonly LanePanelVoiceInput[]
  /** Общие графики в порядке реестра. */
  readonly overall: readonly LanePanelOverallInput[]
  /** Сохранённый порядок блоков вкладки (`graphLayout.blocks`), может быть устаревшим. */
  readonly storedBlockOrder: readonly string[] | undefined
  readonly selection: LanePanelSelection | null
  /** NP-D13: правило «какой голос уберёт «Удалить голос»» — у хозяина (оно читает выбор точки). */
  readonly removableVoiceName: (aLaneId: number) => string | null
  /**
   * LNP4.2: снимки форм общей волны и общего спектра вкладки (чистые данные). Нет поля или `null` — у строки формы
   * нет. Попадает в снимок панели только форма ВЫБРАННОЙ строки (снимок отсоединённого окна не растёт, риск плана).
   */
  readonly overallForms?: { readonly wave: WaveformFormSnapshot | null; readonly spectrum: OverridesSnapshot | null }
}

/**
 * Снимок панели. Порядок строк — порядок стека: канон = все дорожки (скрытые тоже) по модели + общие графики
 * документа по реестру, поверх — сохранённый порядок вкладки (`resolveOrder`). Скрытой дорожки в стеке нет, и в
 * сохранённом порядке её может не быть — `resolveOrder` ставит её рядом с каноническим соседом, то есть на её место.
 */
export function buildLanePanelSnapshot(aInput: LanePanelBuildInput): LanePanelSnapshot {
  const voiceById = new Map(aInput.voices.map((aVoice) => [aVoice.id, aVoice]))
  const lanes = aInput.isGnaural ? aInput.lanes : []
  const laneVoices = (aLane: LanePanelLaneInput): LanePanelVoiceInput[] =>
    aLane.voiceIds.flatMap((aId) => {
      const voice = voiceById.get(aId)
      return voice === undefined ? [] : [voice]
    })

  const laneRows = new Map<string, LanePanelLaneRow>()
  for (const lane of lanes) {
    const voices = laneVoices(lane)
    laneRows.set(laneBlockId(lane.id), {
      kind: 'lane',
      blockId: laneBlockId(lane.id),
      laneId: lane.id,
      modes: lane.modes.slice(),
      voiceNames: voices.map((aVoice) => aVoice.label),
      voiceIds: voices.map((aVoice) => aVoice.id),
      accentColor: laneAccentColor(lane.color, voices.map((aVoice) => aVoice.dotColor)),
      hidden: lane.hidden || lane.modes.length === 0,
      folded: lane.folded,
      muted: voices.length > 0 && voices.every((aVoice) => aVoice.muted),
      inMix: voices.every((aVoice) => aVoice.inMix),
      voiceCount: voices.length,
    })
  }
  const overallRows = new Map<string, LanePanelOverallRow>()
  for (const graph of aInput.overall) {
    if (!graph.available) continue
    overallRows.set(graph.blockId, {
      kind: 'overall', blockId: graph.blockId, graphId: graph.graphId, labelKey: graph.labelKey, hidden: graph.hidden, folded: graph.folded,
    })
  }
  const order = resolveOrder([...laneRows.keys(), ...overallRows.keys()], aInput.storedBlockOrder)
  const rows: LanePanelRow[] = order.map((aId) => laneRows.get(aId) ?? overallRows.get(aId)!)

  const voices: LanePanelVoiceRow[] = aInput.isGnaural
    ? aInput.voices.map((aVoice) => ({
      voiceId: aVoice.id, label: aVoice.label, dotColor: aVoice.dotColor, muted: aVoice.muted, inMix: aVoice.inMix,
      laneCount: lanes.filter((aLane) => aLane.voiceIds.includes(aVoice.id)).length,
    }))
    : []

  // Выбор, указывающий на то, чего в снимке нет, снимается здесь же: вид не рисует форму-призрак.
  const selection = aInput.selection !== null && rowOf(rows, aInput.selection) !== undefined ? aInput.selection : null
  const selectedLane = selection?.kind === 'lane' ? lanes.find((aLane) => aLane.id === selection.laneId) : undefined
  const form = selectedLane === undefined
    ? null
    : buildLaneFormSnapshot(selectedLane, aInput.voices, aInput.isGnaural, aInput.removableVoiceName(selectedLane.id))

  const overallForm: LanePanelOverallForm | null = selection?.kind !== 'overall'
    ? null
    : selection.graphId === 'wave' && aInput.overallForms?.wave != null
      ? { kind: 'wave', snapshot: aInput.overallForms.wave }
      : selection.graphId === 'spectrum' && aInput.overallForms?.spectrum != null
        ? { kind: 'spectrum', snapshot: aInput.overallForms.spectrum }
        : null

  return {
    isGnaural: aInput.isGnaural,
    rows,
    voices,
    selection,
    form,
    overallForm,
    allLanesHidden: lanes.length > 0 && lanes.every((aLane) => aLane.hidden || aLane.modes.length === 0),
  }
}

/** Строка снимка, на которую указывает выбор. */
export function rowOf(aRows: readonly LanePanelRow[], aSelection: LanePanelSelection): LanePanelRow | undefined {
  return aRows.find((aRow) => (aSelection.kind === 'lane'
    ? aRow.kind === 'lane' && aRow.laneId === aSelection.laneId
    : aRow.kind === 'overall' && aRow.graphId === aSelection.graphId))
}

/**
 * Форма одной дорожки (LNP-D4). Её же строит трекбар для меню-глаза (LNP2.2) — одна сборка на оба места.
 * `aVoices` — ВСЕ голоса расписания по порядку (форма показывает каждый с галкой состава).
 */
export function buildLaneFormSnapshot(
  aLane: LanePanelLaneInput,
  aVoices: readonly LanePanelVoiceInput[],
  aIsGnaural: boolean,
  aRemovableVoiceName: string | null,
): LaneFormSnapshot {
  const byId = new Map(aVoices.map((aVoice) => [aVoice.id, aVoice]))
  const laneVoices = aLane.voiceIds.flatMap((aId) => {
    const voice = byId.get(aId)
    return voice === undefined ? [] : [voice]
  })
  return {
    laneId: aLane.id,
    modes: aLane.modes.slice(),
    voiceNames: laneVoices.map((aVoice) => aVoice.label),
    hidden: aLane.hidden || aLane.modes.length === 0,
    soloMode: aLane.soloMode,
    soloInline: aLane.soloInline,
    graphsShown: laneSoloGraphsShown(aLane, aIsGnaural),
    hiddenParts: laneSoloHiddenParts(aLane, aIsGnaural),
    curvesShown: !aLane.curvesHidden,
    beatBand: aLane.beatBand,
    beatBandAvailable: laneVoices.length === 0 || laneVoices.some(voiceHasBeatBand),
    balanceBand: aLane.balanceBand,
    clipBand: aLane.clipBand,
    clipBandAvailable: aLane.clipBandAvailable,
    ownModes: ownModesOf(laneVoices),
    clipStrip: aLane.clipStrip,
    clipStripAvailable: aLane.clipStripAvailable,
    audioOnly: laneIsAudioOnly(laneVoices),
    audioView: laneAudioViewOf(aLane.modes, aLane.clipBand, aLane.curvesHidden),
    soloWaveScale: aLane.soloWaveScale,
    color: { own: laneOwnColor(aLane.color), shown: laneStripeColor(aLane.color, laneVoices.map((aVoice) => aVoice.dotColor)) },
    removableVoiceName: aRemovableVoiceName,
    voices: aVoices.map((aVoice) => ({
      voiceId: aVoice.id,
      label: aVoice.label,
      type: aVoice.type,
      dotColor: aVoice.dotColor,
      ownColor: aVoice.ownColor,
      paletteColor: aVoice.paletteColor,
      inLane: aLane.voiceIds.includes(aVoice.id),
      muted: aVoice.muted,
      inMix: aVoice.inMix,
      preparse: aVoice.preparse,
    })),
  }
}

// ── действия ────────────────────────────────────────────────────────────────────────────────────────

/**
 * Одно действие на жест. Переключатели — set с ЯВНЫМ значением, не тоглы (VF-D7): действие из отсоединённого окна
 * может прийти поверх уже применённого состояния, и тогл перевернул бы его обратно.
 */
export type LanePanelAction =
  | { readonly kind: 'select'; readonly selection: LanePanelSelection | null }
  // строка дорожки
  | { readonly kind: 'set-lane-hidden'; readonly laneId: number; readonly hidden: boolean }
  | { readonly kind: 'set-lane-folded'; readonly laneId: number; readonly folded: boolean }
  | { readonly kind: 'set-lane-muted'; readonly laneId: number; readonly muted: boolean }
  | { readonly kind: 'set-lane-in-mix'; readonly laneId: number; readonly inMix: boolean }
  // строка общего графика (LNP-D13)
  | { readonly kind: 'set-overall-hidden'; readonly graphId: string; readonly hidden: boolean }
  | { readonly kind: 'set-overall-folded'; readonly graphId: string; readonly folded: boolean }
  // голос без дорожки (LNP-D3)
  | { readonly kind: 'add-lane-for-voice'; readonly voiceId: number }
  // форма дорожки (LNP-D4)
  | { readonly kind: 'toggle-solo-part'; readonly laneId: number; readonly part: SoloPart; readonly on: boolean }
  | { readonly kind: 'set-solo-inline'; readonly laneId: number; readonly value: boolean }
  | { readonly kind: 'set-graphs-shown'; readonly laneId: number; readonly value: boolean }
  | { readonly kind: 'set-curves-shown'; readonly laneId: number; readonly value: boolean }
  | { readonly kind: 'toggle-mode'; readonly laneId: number; readonly mode: GTrackMode; readonly on: boolean }
  | { readonly kind: 'set-beat-band'; readonly laneId: number; readonly value: boolean }
  | { readonly kind: 'set-balance-band'; readonly laneId: number; readonly value: boolean }
  | { readonly kind: 'set-clip-band'; readonly laneId: number; readonly value: boolean }
  | { readonly kind: 'set-clip-strip'; readonly laneId: number; readonly value: boolean }
  // LNP5.3 (LNP-D24): жест аудиоформы несёт ВЕСЬ вид (VF-D7: явное значение, не тогл)
  | { readonly kind: 'set-audio-view'; readonly laneId: number; readonly view: LaneAudioView }
  // LNP5.5 (LNP-D25): шкала соло-волны полосы
  | { readonly kind: 'set-solo-wave-scale'; readonly laneId: number; readonly value: WaveformScale }
  /** LCL-D4/LCL-D6: цвет голоса — всегда цвет (сброс у точки уже стал цветом палитры по индексу). */
  | { readonly kind: 'set-voice-color'; readonly voiceId: number; readonly color: string }
  /** LCL-D3: свой цвет полосы; null — «не задан» (правило по голосам). */
  | { readonly kind: 'set-lane-color'; readonly laneId: number; readonly color: string | null }
  | { readonly kind: 'set-lane-voice'; readonly laneId: number; readonly voiceId: number; readonly inLane: boolean }
  | { readonly kind: 'remove-lane'; readonly laneId: number }
  | { readonly kind: 'remove-voice'; readonly laneId: number }
  // голос в форме — свойства ГОЛОСА, прежними путями (LNP-D4)
  | { readonly kind: 'set-voice-muted'; readonly voiceId: number; readonly muted: boolean }
  | { readonly kind: 'set-voice-in-mix'; readonly voiceId: number; readonly inMix: boolean }
  | { readonly kind: 'fix-preparse'; readonly voiceId: number }
  // меню «Раскладка» (LNP-D10) — семантика пресетов прежняя
  | { readonly kind: 'merge-all' }
  | { readonly kind: 'spread-all' }
  | { readonly kind: 'show-all-modes' }
  | { readonly kind: 'show-all-modes-stacked' }
  | { readonly kind: 'set-all-mode'; readonly mode: GTrackMode }
  | { readonly kind: 'set-all-hidden'; readonly hidden: boolean }
  // LNP4.2: жест встроенной формы общего графика — действие самой формы, обёрнутое; применяет хозяин вкладки.
  | { readonly kind: 'waveform-form'; readonly action: WaveformFormAction }
  | { readonly kind: 'spectrum-form'; readonly action: OverridesAction }

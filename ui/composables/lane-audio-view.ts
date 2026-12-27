// lane-panel LNP5.3 (LNP-D24, владелец п. 15: «для PCM голосов настройки избыточны … разве Показывать клипы не дублирует
// Аудио-графики? И зачем такой дорожке Полоса клипов, когда она сам и есть полоса клипов?»): правила АУДИОПОЛОСЫ —
// полосы, у которой есть голоса и все они аудиофайлы (PCM). Чистые: без Vue и без gtracks; их зовут модель полос
// (`use-gtrack-lanes.ts`: резолвер полосы клипов, смена состава, сеттер вида) и снимок формы (`lane-panel-model.ts`).
//
// У аудиополосы один график клипов — шкала громкости 0..1 с клипами — и три способа его показать: «Блоки» (режим
// «Клипы»), «Капсулы» («Громкость» с капсулами `clipBand`) и «Скрыть». Баланс — отдельный график. Полосы клипов над
// стеком у неё нет: клипы и так на графике (PCV-D15 «Полоса клипов» — для СМЕШАННОЙ полосы).
import { GTRACK_MODES, type GTrackMode } from './gtrack-render'
import { isVoicePointMode } from './voice-point-params'
import { PCM_TYPE_INDEX } from './voice-types'

/** Как аудиополоса показывает клипы. */
export type AudioClipView = 'blocks' | 'capsules' | 'hidden'
export const AUDIO_CLIP_VIEWS: readonly AudioClipView[] = ['blocks', 'capsules', 'hidden']

/** Вид аудиополосы целиком — то, что задаёт её форма. */
export interface LaneAudioView {
  readonly clipView: AudioClipView
  readonly balance: boolean
}

/** У полосы есть голоса, и ВСЕ они — аудиофайлы (LNP-D22). Пустая и смешанная полоса — не аудиополоса. */
export function laneIsAudioOnly(aVoices: readonly { readonly typeIndex: number }[]): boolean {
  return aVoices.length > 0 && aVoices.every((aVoice) => aVoice.typeIndex === PCM_TYPE_INDEX)
}

/** Режимы полосы показывают её клипы: «Клипы» или «Громкость» с капсулами (`aClipBand` — уже разрешённый, PCV-D5). */
export function laneModesShowClips(aModes: readonly GTrackMode[], aClipBand: boolean): boolean {
  return aModes.includes('clips') || (aModes.includes('volume') && aClipBand)
}

/** Что показывает форма аудиополосы. */
export interface LaneAudioViewShown {
  /** Горящая кнопка; `null` — ни одна (состояние не из трёх). */
  readonly clipView: AudioClipView | null
  readonly balance: boolean
  /** Вид клипов, который несёт жест «Баланса»: горящий, а при `null` — ближайший («Клипы» → блоки, «Громкость» → капсулы). */
  readonly keepClipView: AudioClipView
}

/**
 * Что форма показывает — то, что ВИДНО (LNP-D24). Кривые, спрятанные флажком блока прежней формы (`curvesHidden`), —
 * это «Скрыть» и баланс снят. Состояние, которого нет среди трёх (оба режима; «Громкость» без капсул), — `null`: ни одна
 * кнопка не горит, любой выбор приводит полосу к одному из трёх.
 */
export function laneAudioViewOf(aModes: readonly GTrackMode[], aClipBand: boolean, aCurvesHidden: boolean): LaneAudioViewShown {
  if (aCurvesHidden) return { clipView: 'hidden', balance: false, keepClipView: 'hidden' }
  const clips = aModes.includes('clips')
  const volume = aModes.includes('volume')
  const clipView: AudioClipView | null =
    clips && !volume ? 'blocks'
      : volume && !clips && aClipBand ? 'capsules'
        : !clips && !volume ? 'hidden'
          : null
  const keepClipView: AudioClipView = clipView ?? (clips ? 'blocks' : 'capsules')
  return { clipView, balance: aModes.includes('balance'), keepClipView }
}

/** Поля полосы, которые пишет вид. */
export interface LaneAudioViewFields {
  readonly modes: readonly GTrackMode[]
  readonly clipBand?: boolean
  readonly curvesHidden?: boolean
}

/**
 * Применить вид к полосе ОДНОЙ правкой (LNP-D24): режимы, капсулы и видимость кривых. «Блоки» — «Клипы» без «Громкости»;
 * «Капсулы» — «Громкость» без «Клипов», и явный отказ от капсул (`clipBand: false`) снимается; «Скрыть» — ни того, ни
 * другого. Включённый раньше частотный режим (и режим другого типа голоса: «Глубина», «Движение»…) остаётся (его строка в форме — чтобы его можно было снять, LNP-D22).
 * Если показывать нечего («Скрыть» без баланса), режимы НЕ трогаются, а кривые прячутся: полоса без режимов ушла бы из
 * стека (VS-D5), а с ней и аудио-графики; следующий выбор вернёт кривые. Любой другой выбор кривые возвращает.
 */
export function applyLaneAudioView<TLane extends LaneAudioViewFields>(aLane: TLane, aView: LaneAudioView): TLane {
  const wanted = new Set<GTrackMode>()
  if (aView.clipView === 'blocks') wanted.add('clips')
  if (aView.clipView === 'capsules') wanted.add('volume')
  if (aView.balance) wanted.add('balance')
  if (wanted.size === 0) return { ...aLane, curvesHidden: true }
  for (const mode of aLane.modes) if (mode === 'base' || mode === 'beat' || isVoicePointMode(mode)) wanted.add(mode)
  const next: TLane = { ...aLane, modes: GTRACK_MODES.filter((aMode) => wanted.has(aMode)), curvesHidden: false }
  return aView.clipView === 'capsules' && aLane.clipBand === false ? { ...next, clipBand: true } : next
}

/**
 * Смена состава (LNP-D24, ответ владельца на конфликт с pcm-viz п. 24 — «Клипы остаются в графике»): полоса, которая
 * БЫЛА не аудиополосой (`aAudioOnlyBefore` — false), стала аудиополосой, и клипы на ней не видны ни в одном режиме, —
 * получает режим «Клипы». Так клипы не пропадают вместе с полосой клипов, которой у аудиополосы нет. Полоса, которой до
 * смены не было (воссоздана журналом), или без режимов (ушла из стека, VS-D5) не трогается; остальные — тот же объект.
 */
export function giveClipsToNewAudioLanes<TLane extends { readonly id: number; readonly modes: readonly GTrackMode[] }>(
  aAfter: readonly TLane[],
  aAudioOnlyBefore: ReadonlyMap<number, boolean>,
  aNow: (aLane: TLane) => { readonly audioOnly: boolean; readonly clipsShown: boolean },
): TLane[] {
  return aAfter.map((lane) => {
    if (aAudioOnlyBefore.get(lane.id) !== false || lane.modes.length === 0) return lane
    const now = aNow(lane)
    if (!now.audioOnly || now.clipsShown) return lane
    return { ...lane, modes: GTRACK_MODES.filter((aMode) => aMode === 'clips' || lane.modes.includes(aMode)) }
  })
}

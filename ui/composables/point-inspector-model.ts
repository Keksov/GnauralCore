// PI3.1 (point-inspector-panel): the serializable view-model + action contract for «Параметры точки».
//
// Same three-consumer shape as track-list (PW5.7): PointInspectorView is a pure view — it renders a
// PointInspectorSnapshot and emits exactly one PointInspectorAction per committed gesture. It holds no
// composable/gtracks state; only a transient INPUT BUFFER for the numeric fields (PI-D8). Consumers:
//   * the in-window adapter (PointInspectorPanel) builds a snapshot from the shared use-point-inspector
//     singleton and applies actions straight back via applyPointInspectorAction;
//   * the detached child adapter (PointInspectorRemote) receives the snapshot over the panel bridge and
//     forwards actions back — it owns NO gtracks/composable/localStorage state (PW-D11: the child window
//     is a separate JS realm and must not clobber the shared per-file state);
//   * the child's parent (PointInspectorDialog) applies the forwarded actions to the authoritative
//     singletons and pushes the updated snapshot back.
// Everything here MUST stay JSON-serializable — a snapshot and every action cross a BroadcastChannel.

import { clampSamDepth, samDepthPart } from './sam-depth'

/** Single-point form values. `beatFreq` is the FULL beat (2x half, GT-D6) as shown/edited. */
export interface PointFormValues {
  readonly timeSec: number
  readonly baseFreq: number
  readonly beatFreq: number
  readonly volL: number
  readonly volR: number
  /** sam-voice: only from a form that has the field, that is of a SAM voice. */
  readonly samDepth?: number
}

/** One row of the multi-select table. `timeSec` is read-only there (GT10.40). */
export interface PointTableRow {
  readonly voiceId: number
  readonly pointIndex: number
  readonly timeSec: number
  readonly baseFreq: number
  readonly beatFreq: number
  readonly volL: number
  readonly volR: number
  /** sam-voice: present exactly when the point has a depth, that is in a SAM voice. */
  readonly samDepth?: number
}

/**
 * QA-I01: на циклическом расписании значения ПОСЛЕДНЕЙ точки голоса — копия первой (`mirrorCyclicTail`, gtrack-model.ts),
 * своё у неё только время. Правка её значений молча возвращается, поэтому форма и таблица говорят об этом словами.
 */
export function pointMirrorsFirst(aCyclic: boolean, aPointCount: number, aPointIndex: number): boolean {
  return aCyclic && aPointCount > 1 && aPointIndex === aPointCount - 1
}

export interface PointTableGroup {
  readonly voiceId: number
  readonly name: string
  readonly rows: readonly PointTableRow[]
  /** Среди строк есть последняя точка, и её значения — копия первой (`pointMirrorsFirst`): под строками стоит пояснение. */
  readonly tailMirrorsFirst?: true
  /** pcm-viz PCV-D20: голос — PCM: ячейки частот его строк не правятся (движок их у клипа не читает). */
  readonly pcm?: boolean
}

/**
 * pcm-viz PCV-D20 (владелец п. 17: «Свой набор для клипа»): что форма знает о точке PCM-голоса — для
 * строки-сведения над полями. Данными, а не текстом: снимок пересекает мост отсоединённого окна, а слова —
 * дело языка формы. Считает `pcmClipPointInfo` (pcm-clip-point-info.ts) той же моделью запусков, что
 * рисует блоки.
 *   * `sounds`    — точка запускает клип: длина клипа, сколько звучит, длина отрезка (`null` —
 *                   статичный голос, отрезок до конца), обрезан ли следующей точкой;
 *   * `no-launch` — у точки нулевой отрезок: клип с неё не запускается;
 *   * `unknown`   — сводки клипа нет (ещё считается, старый сервер): длина неизвестна;
 *   * `refused`   — движок файл не загрузит (и почему);
 *   * `no-file`   — файл голосу не назначен (черновик нового PCM-голоса).
 */
export type PointClipInfo =
  | { readonly kind: 'sounds'; readonly file: string; readonly clipSec: number; readonly playSec: number; readonly entrySec: number | null; readonly truncated: boolean }
  | { readonly kind: 'no-launch'; readonly file: string }
  | { readonly kind: 'unknown'; readonly file: string }
  | { readonly kind: 'refused'; readonly file: string; readonly reason: string }
  | { readonly kind: 'no-file' }

export interface PointInspectorSnapshot {
  readonly mode: 'single' | 'table' | 'none'
  /**
   * pcm-viz PCV-D20: точка PCM-голоса — свой набор полей (время, громкость, L, R, баланс; частот нет) и
   * строка-сведение над ними. `null` — тональная точка или формы нет: набор прежний.
   */
  readonly clip: PointClipInfo | null
  /** Voice display name for the title (empty when nothing is targeted). */
  readonly voiceName: string
  /** Multi-selection size (drives the table-mode title count). */
  readonly multiCount: number
  /**
   * new-project NP5.1 (NP-D8): does a LIVE EDITOR stand behind this form?
   *
   * Объявленное поле контракта, а не режим внутри панели. Им закрыты ровно три блока — те, что
   * говорят не о ЗНАЧЕНИЯХ точки, а о редакторе вокруг неё: панель журнала (undo/redo), кнопки над
   * НАБОРОМ точек («Удалить точку» / «Добавить точку →») и редакторская настройка «Показывать
   * выбранную точку». Каждому из трёх нужно то, чего у хоста может не быть: журнал, набор точек,
   * вьюпорт.
   *
   * `false` ставит «Диалог создания голоса» (NP5.1): у черновика нового голоса нет ни журнала, ни
   * отмены, ни вьюпорта, а число точек там выбрано переключателем «две/одну/ноль» (требование
   * владельца п. 7), и кнопки, правящие набор, спорили бы с ним. Поля `canUndo`, `canRedo` и
   * `followViewport` при этом до разметки не доходят вовсе.
   *
   * Почему полем, а не проверкой «а не черновик ли это» в разметке: имя режима в шаблоне — это
   * второй способ сказать то же самое, и он разъезжается с первым. Здесь названа СПОСОБНОСТЬ хоста,
   * и новый потребитель отвечает на тот же вопрос, а не дописывает себя в чужое условие.
   */
  readonly editorOps: boolean
  readonly canUndo: boolean
  readonly canRedo: boolean
  // Single mode:
  readonly mono: boolean
  // NP6.1 (NP-D15): поля `hasNext` здесь больше нет. Оно отвечало на вопрос «есть ли у осмотренной
  // точки правый сосед» ради ОДНОГО потребителя — запрета на кнопке «Добавить точку →», — а по
  // требованию владельца п.12 точка добавляется и после последней (голос при этом удлиняется).
  // Поле контракта, до которого не доходит ни один потребитель, стоило бы ровно столько же, сколько
  // стоил бы `hotkey` без читателя (NP-D10), и вдобавок ездило бы через мост панели на каждый снимок.
  /** Model-derived form values; null unless mode==='single' with a live point. */
  readonly form: PointFormValues | null
  /** PTI-D4 (owner 2026-08-07): the inspected point's 1-based number — the SAME numbering the
   *  journal rows/tips use (index+1). Positional, not the id: it renumbers on insert/remove.
   *  null unless mode==='single' with a live point. */
  readonly pointNumber: number | null
  /** PS-D3: the point's serial (unique within the voice, never reused) and the voice's point
   *  count — the header renders «Точка #<serial> <number>/<count>». Serial is null for legacy
   *  points that predate serials (display degrades to the positional part). */
  readonly pointSerial: number | null
  readonly pointCount: number | null
  /** Точка формы — последняя на циклическом расписании: её значения повторяют первую (`pointMirrorsFirst`). */
  readonly mirrorsFirst: boolean
  /**
   * new-project NP7.9 (NP-D36): может ли хост ПЕРЕВЕСТИ ЭТУ форму на другую точку — то есть живой
   * ли редактор номера в шапке («Точка [n]/N», PN1.3), или номер в ней только называет точку.
   *
   * Живой редактор отвечает `true`: у него одна форма и выбор, который по номеру и переезжает
   * (`select-point-number`). `false` ставит «Диалог создания голоса» с тех пор, как владелец
   * потребовал показывать ОБА редактора сразу (NP-D36): каждый из них приколот к своей позиции
   * («первая» / «вторая»), переводить его некуда, и действие ему не предлагается. Без этого поля
   * номер оставался бы редактируемым, а панель, пересеяв буфер номера сразу после эмита (PN-D3),
   * показала бы в шапке «2/2» над формой первой точки — шапка солгала бы о том, что она правит.
   *
   * Отдельным полем, а не частью `editorOps`: там названы блоки, которые хост СКРЫВАЕТ целиком, а
   * номер скрыть нельзя — он и есть опознание точки. Здесь названа другая способность, и у неё
   * другой отклик разметки: номер гаснет, как у голоса из одной точки, но остаётся на месте.
   */
  readonly canNavigate: boolean
  /** VF1.1 (viewport-follow-point, VF-D3/VF-D10): ЗЕРКАЛО редакторской настройки «Показывать
   *  выбранную точку». Источник истины — синглтон use-follow-viewport (localStorage главного
   *  окна), не модель файла; в снапшоте оно есть только потому, что иначе отсоединённому окну
   *  нечем нарисовать чекбокс (PW-D11). Тот же флаг показан вторым видом в «Списке треков» —
   *  состояние ОДНО, зеркал два. */
  readonly followViewport: boolean
  // Table mode:
  readonly groups: readonly PointTableGroup[]
}

/** Value patch for a table row (time is not editable there). */
export interface PointRowValues {
  readonly baseFreq: number
  readonly beatFreq: number
  readonly volL: number
  readonly volR: number
  readonly samDepth?: number
}

// pcm-viz PCV-D18 (владелец п. 15): `live: true` on a value-carrying action — the field's value TYPED SO FAR,
// shown on the graph at once inside the field's open edit. The same action without the flag is the
// field's commit (blur/Enter): it closes that edit as one journal step. `live-end` closes it when the
// commit itself has nothing to send (the model already holds what was typed).
export type PointInspectorAction =
  | { readonly kind: 'apply'; readonly values: PointFormValues; readonly live?: true }
  | { readonly kind: 'live-end' }
  /** PN1.1 (point-number-nav): navigate to the point with this 1-based POSITIONAL number (PN-D2).
   *  Absolute, not ±1 (PN-D10): a snapshot one bridge round-trip stale in the detached window can
   *  miss the target, but cannot accumulate drift. Selection change only — never journalled (PN-D4). */
  | { readonly kind: 'select-point-number'; readonly pointNumber: number }
  /** VF1.1 (VF-D7): редакторская настройка «Показывать выбранную точку» — SET с явным значением,
   *  как все домашние контракты (set-voice-visible, set-mono, {kind:'set',key,value}), а не тогл:
   *  чекбокс отсоединённого окна — зеркало, отстающее на круг моста ПО ПОСТРОЕНИЮ, и тогл флипал
   *  бы дважды. Не мутация модели и не запись в журнал — состояние живёт в синглтоне. */
  | { readonly kind: 'set-follow-viewport'; readonly value: boolean }
  | { readonly kind: 'delete-point' }
  | { readonly kind: 'add-point-right' }
  | { readonly kind: 'undo' }
  | { readonly kind: 'redo' }
  | { readonly kind: 'apply-row'; readonly voiceId: number; readonly pointIndex: number; readonly values: PointRowValues; readonly live?: true }
  /** TE3.2 (TE-D7): a row's TIME, committed on its own (the time cell's blur/Enter under autosave). */
  | { readonly kind: 'apply-row-time'; readonly voiceId: number; readonly pointIndex: number; readonly timeSec: number; readonly live?: true }
  | { readonly kind: 'apply-all-rows'; readonly rows: readonly { readonly voiceId: number; readonly pointIndex: number; readonly values: PointRowValues; readonly timeSec?: number }[]; readonly live?: true }
  // TE3.4 (owner p. 15): the Excel row operations. They replaced the old bare 'remove-checked' — the
  // owner requires deletion to ASK about the tail (p. 16), so every delete now carries a mode. That
  // mode is already resolved by the table: it owns the dialog and the remembered setting (TE-D8), so
  // hosts never ask anything.
  | { readonly kind: 'delete-rows'; readonly refs: readonly { readonly voiceId: number; readonly pointIndex: number }[]; readonly mode: PointTailMode }
  | { readonly kind: 'insert-after'; readonly voiceId: number; readonly pointIndex: number }
  | { readonly kind: 'append-point'; readonly voiceId: number }
  | {
      readonly kind: 'paste-rows'
      readonly voiceId: number
      readonly pointIndex: number
      readonly mode: PointTailMode
      /** The copied block travels INSIDE the action, so it crosses the panel bridge with it. */
      readonly block: readonly PointClipboardEntry[]
    }

/** Mirrors TailMode in point-table-ops — kept here so the serializable contract owns its own types. */
export type PointTailMode = 'in-place' | 'ripple'

/** Mirrors ClipboardPoint in point-table-ops (model units: half-beat). */
export interface PointClipboardEntry {
  readonly dtSec: number
  readonly baseFreq: number
  readonly beatFreqHalf: number
  readonly volL: number
  readonly volR: number
  readonly samDepth?: number
}

/**
 * track-editor TE3.1: the subset of the contract the POINT TABLE emits. The table moved into its own
 * component (PointTableView) so the per-track editor can host the same table with a different commit
 * adapter (TE-D6); the group-edit host (PointInspectorView) simply forwards these upward, so the
 * action contract — and the detached-window bridge that carries it — is unchanged.
 */
export type PointTableAction = Extract<
  PointInspectorAction,
  {
    kind: 'apply-row' | 'apply-row-time' | 'apply-all-rows' | 'live-end'
      | 'delete-rows' | 'insert-after' | 'append-point' | 'paste-rows'
  }
>

// ---- the beat convention (GT-D6), in ONE place -------------------------------------------------
// The table and the form show and edit the FULL beat; the model stores the HALF (beatFreqHalf). Both
// commit adapters — the live-model one (use-point-inspector) and the staging one (the track editor,
// TE3.3) — must do the same halving on the way in and the same doubling on the way out, or staging
// doubles the beat on every round-trip. So it lives here, next to the contract, and is unit-tested.

/** Model half-beat → the full beat the table/form displays. */
export function beatFromHalf(beatFreqHalf: number): number {
  return (Number(beatFreqHalf) || 0) * 2
}

/** What a committed row or form changes in a point. sam-voice: the depth is there only when the row had one. */
export interface PointValuePatch {
  baseFreq: number
  beatFreqHalf: number
  volL: number
  volR: number
  samDepth?: number
}

/** Committed table/form values → the model's value patch (full beat → half, volumes clamped 0..1). */
export function tableValuesToPointPatch(values: {
  readonly baseFreq: number
  readonly beatFreq: number
  readonly volL: number
  readonly volR: number
  readonly samDepth?: number
}): PointValuePatch {
  return {
    baseFreq: Math.max(0, Number(values.baseFreq) || 0),
    beatFreqHalf: Math.max(0, Number(values.beatFreq) || 0) / 2,
    volL: Math.max(0, Math.min(1, Number(values.volL) || 0)),
    volR: Math.max(0, Math.min(1, Number(values.volR) || 0)),
    ...samDepthPart(values.samDepth === undefined ? undefined : clampSamDepth(Number(values.samDepth) || 0)),
  }
}

// ---- table-mode buffer reconciliation (PI: undo refreshes the open form) ----------------------
// The multi-select table keeps a LOCAL editable buffer per row (the user's in-progress values +
// checked state). It must survive unrelated snapshot recomputes (mid-typing not clobbered) yet pick
// up MODEL changes — a committed edit or, crucially, an undo/redo done while the form is open. The
// discriminator is `seedSig`: a row's model value signature. It is stable while the user types
// (typing touches only the buffer, not the model → snapshot unchanged), and changes when the model
// changes — exactly when the buffer should re-seed.

/** Editable buffer for one multi-select table row. */
export interface TableRowBuf {
  voiceId: number
  pointIndex: number
  timeSec: number
  baseFreq: number
  beatFreq: number
  volL: number
  volR: number
  samDepth?: number
  checked: boolean
  /** Model value signature the buffer was last seeded from (see reconcileTableRows). */
  seedSig: string
}

/** A row's MODEL value signature — changes only when the underlying point values change. */
export function rowModelSig(r: PointTableRow): string {
  return `${r.timeSec},${r.baseFreq},${r.beatFreq},${r.volL},${r.volR}${r.samDepth === undefined ? '' : `,${r.samDepth}`}`
}

/**
 * TD3.3: does this buffer still hold exactly what the model seeded it with — i.e. did the user type
 * nothing here?
 *
 * Why it matters (found on the detached «Редактор трека», two real windows): leaving a cell commits
 * it (`@blur`), and clicking the panel's undo button is such a leave. In ONE window that commit is
 * harmless — it carries the same values the model already has, and the journal drops the no-op. In a
 * DETACHED window the same commit is a time bomb: the click and the blur both fly to the main window,
 * the undo lands first, and the blur then re-applies the values the child was showing BEFORE it —
 * silently putting the undone edit back. The child's buffer cannot be fresher; the snapshot it was
 * seeded from is one bridge round trip behind by construction.
 *
 * So the rule is not «commit on blur» but «commit what the user CHANGED on blur», which is what the
 * gesture meant all along and is realm-independent.
 */
export function rowBufIsPristine(buf: TableRowBuf): boolean {
  return rowModelSig(buf) === buf.seedSig
}

/**
 * TD3.3: the buffer has just been SENT to the model, so stop calling it dirty. Without this, Enter
 * (commit) followed by leaving the cell sends the same values twice — invisible in one window, but in
 * a detached one the second send can arrive after an undo and put the edit back.
 *
 * Optimistic on purpose: if the model refuses or clamps the values, the snapshot that comes back
 * carries a different signature and reconcileTableRows re-seeds the row from it.
 */
export function markRowBufCommitted(buf: TableRowBuf): void {
  buf.seedSig = rowModelSig(buf)
}

/**
 * PN1.0 (PN-D9): the single-point FORM's mirror of rowBufIsPristine — did the user change anything
 * in the form since it was seeded from the snapshot?
 *
 * The form used to emit `apply` on every blur/Enter unconditionally, and the composable reads the
 * TARGET at apply time. While the target sits still that is a harmless no-op (the journal drops it),
 * but point-number navigation makes the target movable — and the very blur that accompanies the move
 * would write the OLD point's values into the NEW one (the same TD3.3 race the table closed with
 * rowBufIsPristine). So the form commits only what the user actually changed.
 *
 * The predicate lives here, not inline in commitForm: the form buffer is a `reactive` inside the
 * component, and a guard written in place cannot be unit-tested on the pure model. The form's seed
 * discriminator is `formKey` (a value signature, like `seedSig`); the buffer is compared to the
 * snapshot form it was seeded from, field by field. A null snapshot form means there is nothing to
 * commit to — pristine by definition.
 *
 * Bonus (same as markRowBufCommitted, without needing one): after Enter commits, the model moves,
 * the formKey watch re-seeds the buffer, and the follow-up blur finds it pristine — the Enter→blur
 * double send is gone.
 */
export function formBufIsPristine(
  buf: { readonly timeSec: number; readonly baseFreq: number; readonly beatFreq: number; readonly volL: number; readonly volR: number; readonly samDepth?: number },
  snapshotForm: PointFormValues | null,
): boolean {
  if (snapshotForm === null) return true
  return buf.timeSec === snapshotForm.timeSec
    && buf.baseFreq === snapshotForm.baseFreq
    && buf.beatFreq === snapshotForm.beatFreq
    && buf.volL === snapshotForm.volL
    && buf.volR === snapshotForm.volR
    && buf.samDepth === snapshotForm.samDepth
}

/**
 * Reconcile the previous row buffers against the current snapshot groups. Per row key:
 *   - absent before                → seed from the snapshot (checked);
 *   - present, model UNCHANGED     → keep the buffer (mid-edit typing survives);
 *   - present, model CHANGED       → re-seed from the snapshot (undo/redo/committed edit shows up),
 *                                    preserving the checked state;
 *   - present, key in `aKeep`        → keep the buffer whatever the model says (PCV-D18: a row being
 *                                    typed into gets its own typing back from the model).
 * Deselected keys drop (not carried over). Pure — unit-testable without a mounted component.
 */
export function reconcileTableRows(
  prev: readonly TableRowBuf[],
  groups: readonly PointTableGroup[],
  /**
   * Checked state for a row appearing for the FIRST time. The group-edit table seeds them checked —
   * the checkboxes mirror the graph multi-selection the user just made. The per-track editor seeds
   * them UNCHECKED (owner, live check of phase C): opening a track must not look like a selection of
   * every point in it.
   */
  defaultChecked = true,
  aKeep: ReadonlySet<string> = new Set(),
): TableRowBuf[] {
  const existing = new Map(prev.map((r) => [`${r.voiceId}:${r.pointIndex}`, r]))
  const next: TableRowBuf[] = []
  for (const g of groups) {
    for (const r of g.rows) {
      const buf = existing.get(`${r.voiceId}:${r.pointIndex}`)
      const sig = rowModelSig(r)
      if (buf !== undefined && (buf.seedSig === sig || aKeep.has(`${r.voiceId}:${r.pointIndex}`))) next.push(buf)
      else {
        next.push({
          voiceId: r.voiceId, pointIndex: r.pointIndex, timeSec: r.timeSec,
          baseFreq: r.baseFreq, beatFreq: r.beatFreq, volL: r.volL, volR: r.volR, ...samDepthPart(r.samDepth),
          checked: buf?.checked ?? defaultChecked, seedSig: sig,
        })
      }
    }
  }
  return next
}

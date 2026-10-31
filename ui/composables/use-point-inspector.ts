// PI1.1 (point-inspector-panel): the point inspector's TARGET + authoritative model operations, lifted
// out of TracksPanel so they can be shared by the Треки tab (which triggers open on a vertex click) AND
// the AudioPage-hosted PanelWindow that renders it (PI-D5). Like useSharedGtrackLanes (PW5.6a) this is a
// process-wide SINGLETON living in a DETACHED effect scope: its selection-follow watch then lives for the
// app's lifetime, which is what a shared inspector wants.
//
// PI3.x (PI-D8): the input BUFFER (the numeric-field state, the multi-select table, the derived
// volume/balance and the Alt+Arrow big-step) moved into the pure PointInspectorView, which both the
// in-window adapter and the detached child render. This composable keeps only the target/mode + the
// authoritative, value-taking commit operations that applyPointInspectorAction drives.
//
// Deliberately UI-free: it never calls useI18n/useQuasar (unavailable in a detached scope with no
// component instance). The $q confirm for a locked (preparse) voice and the i18n labels stay in the
// hosting component; this composable only exposes state + model operations over the shared gtracks.

import { computed, effectScope, watch } from 'vue'
import { createTabBoundTarget } from '../stores/tab-bound-target'
import { useSharedGtrackLanes, type GTrackPointRef } from './use-gtrack-lanes'
import type { PointClipboardEntry, PointFormValues, PointRowValues, PointTailMode } from './point-inspector-model'
import { tableValuesToPointPatch } from './point-inspector-model'
import type { GTrackPoint } from './gtrack-model'
import {
  deletePoints,
  insertAfter as insertAfterOp,
  pasteAt,
} from './point-table-ops'

export interface PointInspectorTarget {
  laneId: number
  voiceId: number
  pointIndex: number
  /** PTI-D1 (F-0007, QA-I16): стабильная личность точки (BM-D2). Позиция — производная: внешние
   *  вставки/удаления/отмены сдвигают точки под индексами, и цель без личности молча показывала
   *  СОСЕДНЮЮ точку (у владельца — бит 3.87 соседки вместо 9 у правленной). null — точка не была
   *  разрешима в момент постройки цели; тогда действует старое позиционное поведение. */
  pointId: string | null
}

function buildPointInspector() {
  const gtracks = useSharedGtrackLanes()

  // GT3.3/GT3.12: the point inspector. Opened by double-clicking a vertex in point mode; edits every
  // entry field in one undo unit (time uses crossover semantics — see applyPointEdit). GT3.12 (GT-D18)
  // makes it a non-modal LIVE inspector: follows the selection, delete-node + add-node-to-the-right.
  // ET2.4 (ET-D2): цель принадлежит ВКЛАДКЕ — id дорожки и точка из модели одной вкладки не имеют смысла в
  // модели другой. На чужой вкладке инспектор цели не видит (и ничего не правит в чужой модели), при
  // возврате цель видна снова и сверяется сверкой личности (`resolveTargetIdentity`, наблюдатель ниже).
  const pointDialogTarget = createTabBoundTarget<PointInspectorTarget>(() => gtracks.filePath.value)

  const pointDialogVoiceName = computed(() => {
    const tgt = pointDialogTarget.value
    if (tgt === null) return ''
    const v = gtracks.getVoice(tgt.voiceId)
    if (v === undefined) return ''
    return v.description.trim() !== '' ? v.description : `#${v.id}`
  })
  const pointDialogVoiceMono = computed(() => {
    const tgt = pointDialogTarget.value
    return tgt !== null && (gtracks.getVoice(tgt.voiceId)?.mono ?? false)
  })
  // NP6.1 (NP-D15): `pointDialogHasNext` больше нет. Он существовал ради ОДНОГО потребителя —
  // запрета на кнопке «Добавить точку →», — а запрет снят требованием владельца п.12: точка после
  // последней добавляется, и голос удлиняется. Вычисление, которое никто не спрашивает, и поле
  // снимка, до которого не доходит разметка, — это обещание, которое нечем запереть; поэтому убрано
  // целиком, а не оставлено «на всякий случай» (та же причина, по которой NP-D10 не завёл поле
  // `hotkey` без потребителя).

  /** PTI-D1: единственный конструктор цели — штампует личность точки, стоящей под позицией. */
  function targetFor(laneId: number, voiceId: number, pointIndex: number): PointInspectorTarget {
    return { laneId, voiceId, pointIndex, pointId: gtracks.getPoint({ voiceId, pointIndex })?.id ?? null }
  }

  // PTI-D1 (F-0007, QA-I16): сверка ЛИЧНОСТИ, а не только границ. Предшественник closeIfPointGone
  // ловил лишь выход индекса за массив — а откат вставки, сделанный снаружи, подводил под тот же
  // индекс СОСЕДНЮЮ точку, и форма молча показывала её (bit 3.87 соседки неотличим на глаз от 3.88
  // исчезнувшей). Теперь: тот же id под индексом — позиция честная; id найден на другом индексе —
  // цель и селекция переезжают за точкой (crossover, вставка/удаление соседа); id исчез — форма
  // закрывается и протухшая селекция снимается, чтобы кружок не помечал чужую точку.
  // GT10.33 сохранён: голос опустел (последняя точка удалена) — цель заморожена ради Undo.
  function resolveTargetIdentity(): void {
    const tgt = pointDialogTarget.value
    if (tgt === null) return
    const voice = gtracks.getVoice(tgt.voiceId)
    if (voice === undefined) {
      pointDialogTarget.value = null // the voice is gone — nothing to show
      return
    }
    if (voice.points.length === 0) return // GT10.33: voice emptied — keep the frozen target for Undo
    const under = voice.points[tgt.pointIndex]
    if (tgt.pointId === null) {
      // Личность не была разрешима при постройке — старое позиционное поведение (за границей = закрыть).
      if (under === undefined) pointDialogTarget.value = null
      return
    }
    if (under !== undefined && under.id === tgt.pointId) return // позиция честная
    const ni = voice.points.findIndex((p) => p.id === tgt.pointId)
    if (ni >= 0) {
      pointDialogTarget.value = { laneId: tgt.laneId, voiceId: tgt.voiceId, pointIndex: ni, pointId: tgt.pointId }
      gtracks.selectPoint(tgt.laneId, { voiceId: tgt.voiceId, pointIndex: ni })
      return
    }
    pointDialogTarget.value = null
    gtracks.clearSelection()
  }

  // PI1.1: the non-prompt core of the old openPointDialog. The preparse gate ($q confirm) stays in the
  // hosting component (it needs i18n + Quasar) and calls this only when the voice is editable.
  // GT10.35 (owner 2026-07-12): move the visual focus (selected vertex / white circle) to the clicked
  // point too, so it doesn't stay on the previously added/selected node.
  function setTarget(laneId: number, p: GTrackPointRef): void {
    pointDialogTarget.value = targetFor(laneId, p.voiceId, p.pointIndex)
    gtracks.selectPoint(laneId, { voiceId: p.voiceId, pointIndex: p.pointIndex })
  }

  // GT3.16 (review #4): closing the inspector clears BOTH the multi-selection and the single target, so
  // dismissing the table can't "reveal" a stale single inspector left over from before the
  // multi-selection began.
  function closeInspector(): void {
    gtracks.settleLiveEdit() // PCV-D18: a detached window can close mid-typing — its blur never arrives
    gtracks.clearMultiSelection()
    pointDialogTarget.value = null
  }

  // GT3.12 (owner req. 27+29): while the inspector is open, follow the selection — clicking or dragging a
  // different vertex re-targets it (the crossover re-index and a plain click stay in sync in one flush).
  // The view re-derives its fields from the snapshot; here we only keep the target valid.
  watch(
    () => [gtracks.selection.value, gtracks.voices.value] as const,
    ([sel], [oldSel]) => {
      const tgt = pointDialogTarget.value
      if (tgt === null) return
      if (sel !== null && (sel.voiceId !== tgt.voiceId || sel.pointIndex !== tgt.pointIndex)) {
        pointDialogTarget.value = targetFor(sel.laneId, sel.voiceId, sel.pointIndex)
        return
      }
      // PTI-D2: селекция пере-подтверждена ЭТИМ ЖЕ тиком — каждый selectPoint кладёт новый объект,
      // так что смена ссылки при той же позиции означает явное действие пользователя (вставка с
      // автоселекцией, crossover-правка). Воля пользователя побеждает сверку личности: цель
      // принимает точку селекции и её id. Сверка по id идёт только при нетронутой селекции —
      // иначе переезд цели за старой точкой перебивал бы намеренный выбор новой.
      if (sel !== null && sel !== oldSel) {
        pointDialogTarget.value = targetFor(sel.laneId, sel.voiceId, sel.pointIndex)
        return
      }
      resolveTargetIdentity()
    },
  )

  // GT3.15 (owner req. 30, GT-D18): the inspector shows the single-point form, or — once 2+ vertices are
  // Ctrl/Shift-selected — a table. Table mode takes priority whenever it applies.
  const inspectorMode = computed<'single' | 'table' | 'none'>(() => {
    if (gtracks.multiSelection.value.size >= 2) return 'table'
    if (pointDialogTarget.value !== null) return 'single'
    return 'none'
  })

  // GT10.36 (owner 2026-07-12): after undo/redo, move the focus to the point that CHANGED — a restored
  // (previously deleted) node becomes selected, wherever it landed. We diff the inspected voice's point
  // times before/after: a time that (re)appears is the restored/added node.
  function withRestoredFocus(op: () => boolean): void {
    const tgt = pointDialogTarget.value
    if (tgt === null) { op(); return }
    const { laneId, voiceId } = tgt
    const before = gtracks.getVoice(voiceId)?.points.map((p) => p.timeSec) ?? []
    const decidedByJournal = op()
    // PS7.3 (владелец 2026-08-11: «Программу перезапустил. Ничего не изменилось. #15 → добавить →
    // Ctrl+Z → #16»). Вот почему PS7.1/PS7.2 не доехали: Ctrl+Z в панели идёт СЮДА, и правило ниже
    // переставляло выделение уже после отмены. Когда шаг несёт записанную активную точку, спорить
    // не о чем — она сильнее любого диффа: журнал знает, что было, а дифф только гадает по временам.
    // Требования не конфликтуют: отмена удаления и по журналу возвращает выделение на удалённую
    // точку — то же, чего добивался GT10.36, — а расходятся они там, где ничего не «появилось»
    // (отмена вставки), и там правило GT10.36 как раз и подсовывало соседа.
    if (decidedByJournal) {
      const sel = gtracks.selection.value
      if (sel !== null) pointDialogTarget.value = targetFor(sel.laneId, sel.voiceId, sel.pointIndex)
      return
    }
    const voice = gtracks.getVoice(voiceId)
    if (voice === undefined) return
    // Multiset of prior times; the first current point whose time isn't accounted for is the one that
    // (re)appeared (a restored/added node).
    const remaining = new Map<number, number>()
    for (const t of before) remaining.set(t, (remaining.get(t) ?? 0) + 1)
    let idx = -1
    for (let i = 0; i < voice.points.length; i += 1) {
      const t = voice.points[i]!.timeSec
      const n = remaining.get(t) ?? 0
      if (n > 0) { remaining.set(t, n - 1); continue }
      idx = i
      break
    }
    if (idx < 0) idx = Math.min(tgt.pointIndex, voice.points.length - 1) // no new node — keep/clamp
    if (idx < 0) return
    // PTI-D1: намеренный перенос фокуса — цель штампуется личностью точки, на которую он лёг.
    pointDialogTarget.value = targetFor(laneId, voiceId, idx)
    gtracks.selectPoint(laneId, { voiceId, pointIndex: idx })
  }
  function undoWithFocus(): void { withRestoredFocus(() => gtracks.undoEdit()) }
  // Повтор пометок не несёт (жест ещё не совершён) — там правило GT10.36 остаётся единственным.
  function redoWithFocus(): void { withRestoredFocus(() => { gtracks.redoEdit(); return false }) }

  // GT3.12 (owner req. 31) / GT10.33 (owner req. 82, revised 2026-07-12): delete the inspected point and
  // MOVE FOCUS — to the right neighbour (same index after the shift), else the previous point. Deleting
  // the LAST point empties the voice but keeps the dialog OPEN (frozen values) so the user can Undo. No
  // min-2 floor / no block.
  function deleteCurrentPointFromDialog(): void {
    const tgt = pointDialogTarget.value
    if (tgt === null) return
    const voice = gtracks.getVoice(tgt.voiceId)
    if (voice === undefined) return
    const countBefore = voice.points.length
    const idx = tgt.pointIndex
    if (!gtracks.deletePointAt(tgt.laneId, { voiceId: tgt.voiceId, pointIndex: idx })) return
    const remaining = countBefore - 1
    if (remaining <= 0) return // voice emptied — leave the dialog open (frozen) for Undo
    // Right neighbour has shifted into `idx`; if we deleted the last point, fall back to the previous.
    // PTI-D1: намеренный перенос (правило GT3.12/GT10.33) — цель штампуется личностью соседа.
    const nextIndex = Math.min(idx, remaining - 1)
    pointDialogTarget.value = targetFor(tgt.laneId, tgt.voiceId, nextIndex)
    gtracks.selectPoint(tgt.laneId, { voiceId: tgt.voiceId, pointIndex: nextIndex })
  }
  // GT3.12 (owner req. 32): вставить точку справа от осмотренной.
  //
  // NP6.1 (NP-D15, требование владельца п.12): БОЛЬШЕ НЕ ТРЕБУЕТ ПРАВОГО СОСЕДА. Между соседями —
  // по-прежнему середина; после последней — `t_last + шаг`, и голос от этого удлиняется (NP1.7
  // выводит длительность расписания из точек). Прежняя ранняя ветка «нет next — выходим» была
  // второй половиной того же запрета, что стоял на кнопке (`:disable="!hasNext"`), и ушла вместе с
  // ним: правило шага теперь ОДНО и живёт в `gtracks.addPointAfter` (point-table-ops + стор NP3.1).
  function addPointToRight(): void {
    const tgt = pointDialogTarget.value
    if (tgt === null) return
    gtracks.addPointAfter(tgt.voiceId, tgt.pointIndex, tgt.laneId)
  }
  // PN1.2 (point-number-nav): navigate to the 1-based POSITIONAL number n (PN-D2, the same numbering
  // the journal rows/tips use). Selection change only — never journalled (PN-D4). The clamp here is
  // the INVARIANT (the view's min/max is convenience); the action carries an absolute number, so a
  // stale detached-window snapshot can miss the target but cannot accumulate drift (PN-D10).
  function selectPointByNumber(n: number): void {
    const tgt = pointDialogTarget.value
    if (tgt === null) return
    const voice = gtracks.getVoice(tgt.voiceId)
    if (voice === undefined) return
    const count = voice.points.length
    if (count === 0) return // GT10.33: voice emptied, target frozen for Undo — nowhere to go
    const idx = Math.max(0, Math.min(count - 1, Math.round(Number(n) || 1) - 1))
    // PTI-D1: намеренный перенос фокуса — цель штампуется личностью точки под новым индексом.
    pointDialogTarget.value = targetFor(tgt.laneId, tgt.voiceId, idx)
    gtracks.selectPoint(tgt.laneId, { voiceId: tgt.voiceId, pointIndex: idx })
  }

  // PI3.2 (point-inspector-panel): value-taking commit methods invoked by applyPointInspectorAction — the
  // same authoritative applier used by the in-window adapter and the detached-window parent. The view
  // holds the input buffer; these take explicit committed values (beat = full, GT-D6).
  // TE3.3: the halving itself moved to point-inspector-model (tableValuesToPointPatch) so the staging
  // adapter of the track editor uses the very same conversion — see the note there.
  const toValuePatch = tableValuesToPointPatch
  // PCV-D18: `live` — the value typed so far; it lands in the field's live edit at once, and the
  // field's own commit (or endLiveEdit) closes that edit as one journal step.
  function commitForm(values: PointFormValues, live = false): void {
    const tgt = pointDialogTarget.value
    if (tgt === null) return
    gtracks.applyPointEdit(
      { voiceId: tgt.voiceId, pointIndex: tgt.pointIndex },
      { timeSec: Math.max(0, Number(values.timeSec) || 0), ...toValuePatch(values) },
      live,
    )
  }
  function commitRow(voiceId: number, pointIndex: number, values: PointRowValues, live = false): void {
    gtracks.setPointValues({ voiceId, pointIndex }, toValuePatch(values), live)
  }
  // TE3.2 (TE-D7): the table's time cell. Clamping lives in setPointTime/movePoint, so a typed time
  // can never reorder the rows and the positional keys stay valid.
  function commitRowTime(voiceId: number, pointIndex: number, timeSec: number, live = false): void {
    gtracks.setPointTime({ voiceId, pointIndex }, Math.max(0, Number(timeSec) || 0), live)
  }
  function commitAllRows(rowsIn: readonly { readonly voiceId: number; readonly pointIndex: number; readonly values: PointRowValues; readonly timeSec?: number }[], live = false): void {
    gtracks.setMultiplePointValues(rowsIn.map((r) => ({
      ref: { voiceId: r.voiceId, pointIndex: r.pointIndex },
      patch: toValuePatch(r.values),
      ...(r.timeSec === undefined ? {} : { timeSec: Math.max(0, Number(r.timeSec) || 0) }),
    })), live)
  }
  // TE3.4: the Excel row operations against the LIVE model. Each is ONE transaction built from the
  // pure transforms in point-table-ops, applied through replaceVoicePoints — the same primitive the
  // track editor's staging adapter uses, so both surfaces share the semantics, not just the UI.
  function editVoicePoints(
    perVoice: ReadonlyMap<number, readonly number[]>,
    transform: (points: readonly GTrackPoint[], indices: readonly number[]) => GTrackPoint[] | null,
    kind: string,
  ): boolean {
    let touched = false
    const ok = gtracks.applyEditTransaction((live) => {
      for (const [voiceId, indices] of perVoice) {
        if (!live.isVoiceEditable(voiceId)) continue
        const voice = live.schedule.voices.find((v) => v.id === voiceId)
        if (voice === undefined) continue
        const next = transform(voice.points, indices)
        if (next === null) continue
        live.replaceVoicePoints(voiceId, next)
        touched = true
      }
      // JF4.1: a third argument used to route this transaction by capture — a group operation over a
      // captured track's voices landed in its staging copy instead of the project journal. One model,
      // one journal: there is nothing left to route.
    }, kind)
    return ok && touched
  }
  function groupRefs(refs: readonly { readonly voiceId: number; readonly pointIndex: number }[]): Map<number, number[]> {
    const byVoice = new Map<number, number[]>()
    for (const ref of refs) {
      const list = byVoice.get(ref.voiceId) ?? []
      list.push(ref.pointIndex)
      byVoice.set(ref.voiceId, list)
    }
    return byVoice
  }
  function deleteRows(refs: readonly { readonly voiceId: number; readonly pointIndex: number }[], mode: PointTailMode): void {
    if (refs.length === 0) return
    const changed = editVoicePoints(groupRefs(refs), (points, indices) => deletePoints(points, indices, mode), 'point-remove')
    // The multi-selection is keyed by position, so a delete invalidates it (same reason
    // removePointsBulk clears it).
    if (changed) gtracks.clearMultiSelection()
  }
  function insertAfter(voiceId: number, pointIndex: number): void {
    editVoicePoints(new Map([[voiceId, [pointIndex]]]), (points) => insertAfterOp(points, pointIndex), 'point-insert')
  }
  // NP6.1 (NP-D15): табличный Append — тот же жест «Добавить после», только адреса точки у него нет:
  // добавляется после ПОСЛЕДНЕЙ (`null`). Константы `+1 с` здесь больше нет — шаг выводит общее
  // правило, а умолчание ему даёт стор Настроек. Каретку таблица не трогает (см. addPointAfter).
  function appendPoint(voiceId: number): void {
    gtracks.addPointAfter(voiceId, null)
  }
  function pasteRows(voiceId: number, pointIndex: number, block: readonly PointClipboardEntry[], mode: PointTailMode): void {
    if (block.length === 0) return
    editVoicePoints(new Map([[voiceId, [pointIndex]]]), (points) => pasteAt(points, pointIndex, block, mode), 'point-insert')
  }

  return {
    // state
    pointDialogTarget,
    // computed
    pointDialogVoiceName,
    pointDialogVoiceMono,
    inspectorMode,
    // target ops
    setTarget,
    closeInspector,
    undoWithFocus,
    redoWithFocus,
    deleteCurrentPointFromDialog,
    addPointToRight,
    selectPointByNumber,
    // PI3.2: value-taking commit methods for the remote-control applier
    commitForm,
    endLiveEdit: gtracks.settleLiveEdit,
    commitRow,
    commitRowTime,
    commitAllRows,
    deleteRows,
    insertAfter,
    appendPoint,
    pasteRows,
  }
}

// Process-wide singleton (PI-D5), mirroring useSharedGtrackLanes: a detached effect scope keeps the
// inspector's watch alive for the app's lifetime and shared across every window/component that reads it.
let sharedPointInspector: ReturnType<typeof buildPointInspector> | null = null

export function usePointInspector(): ReturnType<typeof buildPointInspector> {
  if (sharedPointInspector === null) {
    const scope = effectScope(true)
    sharedPointInspector = scope.run(() => buildPointInspector()) ?? null
    if (sharedPointInspector === null) throw new Error('usePointInspector: initialisation failed')
  }
  return sharedPointInspector
}

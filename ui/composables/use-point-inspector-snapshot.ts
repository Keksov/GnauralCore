// PI3.1 (point-inspector-panel): build the reactive «Параметры точки» snapshot from the authoritative
// singletons (shared gtracks + the use-point-inspector target/mode). Both the in-window adapter
// (PointInspectorPanel) and the detached-window parent (PointInspectorDialog) read the SAME snapshot —
// the latter pushes it over the panel bridge to the stateless child. Form/table values are MODEL-derived
// (rounded to 3 decimals, beat shown as the full 2x-half), NOT the view's input buffer (PI-D8). Must run
// where the singletons are live (main window only).
import { computed, watch, type ComputedRef } from 'vue'
import { useSharedGtrackLanes, type GtrackLanes } from './use-gtrack-lanes'
import { usePointInspector } from './use-point-inspector'
import { useFollowViewport } from './use-follow-viewport'
import { pointMirrorsFirst, type PointClipInfo, type PointFormValues, type PointInspectorSnapshot, type PointTableGroup, type PointTableRow } from './point-inspector-model'
import { getClipSummaryStore } from './clip-summary-store'
import { pcmClipPointInfo } from './pcm-clip-point-info'
import { samDepthPart } from './sam-depth'
import { PCM_TYPE_INDEX } from './voice-types'

const r3 = (n: number): number => Number(n.toFixed(3))

export function usePointInspectorSnapshot(): ComputedRef<PointInspectorSnapshot> {
  const gtracks: Pick<GtrackLanes, 'canRedo' | 'canUndo' | 'cyclic' | 'getVoice' | 'multiSelection' | 'multiSelectionPoints'> = useSharedGtrackLanes()
  const inspector = usePointInspector()
  const { followViewport } = useFollowViewport()
  const clipStore = getClipSummaryStore()

  // PCV-D20: сводка клипа нужна сведению формы и тогда, когда голоса нет ни на одной дорожке (его точку
  // открыли из таблицы или журнала). Запрос — здесь, а не в computed: тот только читает запись стора.
  watch(() => {
    const target = inspector.pointDialogTarget.value
    const voice = target === null ? undefined : gtracks.getVoice(target.voiceId)
    return voice !== undefined && voice.typeIndex === PCM_TYPE_INDEX ? voice.audioFilePath : ''
  }, (aPath) => { if (aPath !== '') clipStore.request(aPath) }, { immediate: true })

  return computed<PointInspectorSnapshot>(() => {
    const mode = inspector.inspectorMode.value
    const target = inspector.pointDialogTarget.value

    let form: PointFormValues | null = null
    let pointNumber: number | null = null
    let pointSerial: number | null = null
    let pointCount: number | null = null
    let mirrorsFirst = false
    let clip: PointClipInfo | null = null
    if (mode === 'single' && target !== null) {
      const voice = gtracks.getVoice(target.voiceId)
      const point = voice?.points[target.pointIndex]
      if (voice !== undefined && point !== undefined) {
        form = {
          timeSec: r3(point.timeSec),
          baseFreq: r3(point.baseFreq),
          beatFreq: r3(point.beatFreqHalf * 2), // display = full beat (GT-D6)
          volL: r3(point.volL),
          volR: r3(point.volR),
          ...samDepthPart(point.samDepth === undefined ? undefined : r3(point.samDepth)),
        }
        // PTI-D4 + PS-D3: «#серийник позиция/всего». Живые: цель после PTI-D1 следует за личностью
        // точки, и номер честно перечитывается при вставках/удалениях соседей.
        pointNumber = target.pointIndex + 1
        pointSerial = point.serial ?? null
        pointCount = voice.points.length
        mirrorsFirst = pointMirrorsFirst(gtracks.cyclic.value, voice.points.length, target.pointIndex)
        // PCV-D20: точка PCM-голоса — свой набор полей и сведение о клипе.
        if (voice.typeIndex === PCM_TYPE_INDEX) {
          clip = pcmClipPointInfo(voice, target.pointIndex, voice.audioFilePath === '' ? undefined : clipStore.entry(voice.audioFilePath))
        }
      }
    }

    const groups: PointTableGroup[] = []
    if (mode === 'table') {
      const byVoice = new Map<number, { voiceId: number; name: string; rows: PointTableRow[]; pcm?: boolean; tailMirrorsFirst?: true }>()
      for (const { voiceId, pointIndex, point } of gtracks.multiSelectionPoints.value) {
        let g = byVoice.get(voiceId)
        if (g === undefined) {
          const v = gtracks.getVoice(voiceId)
          const name = v === undefined ? `#${voiceId}` : v.description.trim() !== '' ? v.description : `#${v.id}`
          // PCV-D20: у строк PCM-голоса частоты не правятся.
          g = { voiceId, name, rows: [], ...(v !== undefined && v.typeIndex === PCM_TYPE_INDEX ? { pcm: true } : {}) }
          byVoice.set(voiceId, g)
        }
        if (pointMirrorsFirst(gtracks.cyclic.value, gtracks.getVoice(voiceId)?.points.length ?? 0, pointIndex)) g.tailMirrorsFirst = true
        g.rows.push({
          voiceId,
          pointIndex,
          timeSec: r3(point.timeSec),
          baseFreq: r3(point.baseFreq),
          beatFreq: r3(point.beatFreqHalf * 2),
          volL: r3(point.volL),
          volR: r3(point.volR),
          ...samDepthPart(point.samDepth === undefined ? undefined : r3(point.samDepth)),
        })
      }
      groups.push(...byVoice.values())
    }

    return {
      mode,
      clip,
      voiceName: inspector.pointDialogVoiceName.value,
      multiCount: gtracks.multiSelection.value.size,
      // NP5.1: ЭТО и есть живой редактор — журнал, соседние точки и вьюпорт здесь настоящие, и все
      // три блока панели работают. Литерал, а не вычисление: у этого поставщика снимка другого
      // значения не бывает (единственный `false` ставит черновик нового голоса, voice-create-model).
      editorOps: true,
      canUndo: gtracks.canUndo.value,
      canRedo: gtracks.canRedo.value,
      mono: inspector.pointDialogVoiceMono.value,
      form,
      pointNumber,
      pointSerial,
      pointCount,
      mirrorsFirst,
      // NP7.9: у живого редактора одна форма и выбор, который по номеру и переезжает (PN1.1).
      canNavigate: true,
      // VF1.1: ref настройки читается ВНУТРИ computed — только тогда он от неё зависит и пуш
      // моста срабатывает на переключение; заполнение поля в обход computed молча протушило бы
      // чекбокс отсоединённого окна (класс F-0039/F-0051).
      followViewport: followViewport.value,
      groups,
    }
  })
}

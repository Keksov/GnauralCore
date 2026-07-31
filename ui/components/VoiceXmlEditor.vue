<template>
  <!-- track-editor TE5.4 (TE-D21, owner 2026-07-31): «XML редактор должен подсвечивать XML синтаксис»,
       «должен показывать номера строк в колонке слева», «в случае ошибки — метку ошибки в колонке с
       номерами строк». All three are CodeMirror's own: basicSetup brings the numbers, lang-xml the
       highlighting, lintGutter the markers. The runtime is imported dynamically — CodeMirror is heavy
       and only this panel needs it, which is also how the general editor loaded it before phase A. -->
  <div class="voice-xml-editor">
    <div ref="hostEl" class="voice-xml-editor__host" />
    <div v-if="loadError !== ''" class="voice-xml-editor__fallback text-caption text-negative">
      {{ loadError }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { GnauralEditorRuntime } from './gnaural-editor-runtime'

/** One marked line, as the hatch's checks and Gnaural's own diagnostic both produce. */
export interface VoiceXmlMarker {
  /** 1-based line in this text. */
  readonly line: number
  readonly message: string
}

const props = defineProps<{
  modelValue: string
  markers?: readonly VoiceXmlMarker[]
  readonly?: boolean
}>()

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

type EditorViewInstance = InstanceType<GnauralEditorRuntime['EditorView']>

const hostEl = ref<HTMLDivElement | null>(null)
const loadError = ref('')
let runtime: GnauralEditorRuntime | null = null
let view: EditorViewInstance | null = null

async function mountEditor(): Promise<void> {
  if (hostEl.value === null) return
  try {
    const module = await import('./gnaural-editor-runtime')
    runtime = module.createGnauralEditorRuntime()
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : String(error)
    return
  }
  if (hostEl.value === null) return

  const { EditorState, EditorView, basicSetup, xml, oneDark, lintGutter } = runtime
  view = new EditorView({
    parent: hostEl.value,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        basicSetup,
        xml(),
        oneDark,
        lintGutter(),
        EditorView.lineWrapping,
        EditorState.readOnly.of(props.readonly === true),
        EditorView.editable.of(props.readonly !== true),
        // The text is the single source of truth upstream: every keystroke goes out, and the watch
        // below only writes back when the incoming value actually differs (no echo loop).
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return
          emit('update:modelValue', update.state.doc.toString())
        }),
        EditorView.theme({
          '&': { height: '100%', fontSize: '12px' },
          '.cm-content, .cm-gutters': { fontFamily: "ui-monospace, Consolas, 'Courier New', monospace" },
          '.cm-scroller': { overflow: 'auto' },
        }),
      ],
    }),
  })
  applyMarkers()
}

/** Push the current markers into the lint gutter. An empty list clears it. */
function applyMarkers(): void {
  if (runtime === null || view === null) return
  const doc = view.state.doc
  const diagnostics = (props.markers ?? []).flatMap((marker) => {
    if (marker.line < 1 || marker.line > doc.lines) return []
    const line = doc.line(marker.line)
    return [{ from: line.from, to: line.to, severity: 'error' as const, message: marker.message }]
  })
  view.dispatch(runtime.setDiagnostics(view.state, diagnostics))
}

onMounted(() => { void mountEditor() })

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

watch(() => props.modelValue, (value) => {
  if (view === null) return
  const current = view.state.doc.toString()
  if (current === value) return
  view.dispatch({ changes: { from: 0, to: current.length, insert: value } })
})

watch(() => props.markers, () => { applyMarkers() }, { deep: true })
</script>

<style scoped>
.voice-xml-editor {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* CodeMirror sizes itself to its parent, so the host owns the height. */
.voice-xml-editor__host {
  border: 1px solid rgba(148, 163, 184, 0.3);
  border-radius: 4px;
  height: 55vh;
  min-height: 240px;
  overflow: hidden;
}

.voice-xml-editor__fallback {
  padding-top: 6px;
}
</style>

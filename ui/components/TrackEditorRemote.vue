<template>
  <!-- track-editor-detach TD3.1 (TD-D1): the DETACHED «Редактор трека» adapter — the child OS
       window's content, resolved from module.ts panels[] by PanelHostPage. It holds NO gtracks /
       composable / localStorage state of its own (PW-D11: the child is a separate JS realm and must
       not clobber the shared per-file state). It renders whatever snapshot the parent pushes over the
       bridge (the reactive `bridgeState` prop) and forwards every gesture back as one serializable
       TrackEditorAction; the parent (TrackEditorDialog) applies it to the authoritative singletons and
       pushes the updated snapshot back.
       TD-D3: the XML hatch is the exception — it is request-RESPONSE, so it goes through the bridge's
       `bridgeRequest` function prop and comes back with the main window's answer. -->
  <TrackEditorView :snapshot="snapshot" :xml-api="xmlApi" @action="onAction" />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import TrackEditorView from './TrackEditorView.vue'
import {
  EMPTY_TRACK_EDITOR_SNAPSHOT,
  TRACK_EDITOR_RPC,
  type TrackEditorAction,
  type TrackEditorSnapshot,
  type TrackEditorXmlApi,
} from '../composables/track-editor-model'
import type { AudioFileRefCheck, VoiceXmlReplaceResult } from '../composables/use-track-editor'
import type { VoiceXmlIssue } from '../composables/voice-xml-edit'

const props = defineProps<{
  readonly bridgeState?: unknown
  /** TD2.1 (TD-D3): supplied by PanelHostPage because the manifest sets bridgeRequests: true. */
  readonly bridgeRequest?: (name: string, ...args: unknown[]) => Promise<unknown>
}>()

const emit = defineEmits<{ action: [action: TrackEditorAction]; close: [] }>()

// Until the first snapshot arrives (child-ready triggers the parent's immediate push), render the
// empty state — hasLane:false also keeps every control out of the way during that brief gap.
const snapshot = computed<TrackEditorSnapshot>(
  () => (props.bridgeState as TrackEditorSnapshot | undefined) ?? EMPTY_TRACK_EDITOR_SNAPSHOT,
)

/** One bridged call. A window without a bridge refuses immediately rather than hanging. */
async function call(name: string, ...args: unknown[]): Promise<unknown> {
  const request = props.bridgeRequest
  if (request === undefined) {
    throw new Error(`panel-request "${name}": this window got no bridge`)
  }
  return await request(name, ...args)
}

// The view cannot tell these from useTrackEditor's own methods — that is what makes ONE view enough
// for both windows. The casts are the realm boundary: what comes back has been through
// structuredClone, so it is plain data of the shape the parent's handler promised.
const xmlApi: TrackEditorXmlApi = {
  readVoiceXml: async (voiceId: number): Promise<string> => String(await call(TRACK_EDITOR_RPC.read, voiceId)),
  lintVoiceXml: async (voiceId: number, block: string): Promise<readonly VoiceXmlIssue[]> =>
    ((await call(TRACK_EDITOR_RPC.lint, voiceId, block)) ?? []) as readonly VoiceXmlIssue[],
  replaceVoiceXml: async (voiceId: number, block: string): Promise<VoiceXmlReplaceResult> =>
    (await call(TRACK_EDITOR_RPC.replace, voiceId, block)) as VoiceXmlReplaceResult,
  // PVF4.2: ворота идут через главное окно — в отсоединённом нет ни документа, ни модели (PW-D11),
  // и заводить там вторую реализацию правила нельзя тем более (PVF-D3).
  applyAudioFileRef: async (voiceId: number, reference: string): Promise<AudioFileRefCheck> =>
    (await call(TRACK_EDITOR_RPC.applyAudioRef, voiceId, reference)) as AudioFileRefCheck,
}

function onAction(action: TrackEditorAction): void {
  // TD-D4: Escape in a detached editor closes the WINDOW (PanelHostPage handles 'close'), and the
  // panel comes back to where it was docked (PW-D6). Everything else is the parent's business.
  if (action.kind === 'close-panel') {
    emit('close')
    return
  }
  emit('action', action)
}
</script>

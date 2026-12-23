// track-editor-mute-wait TMW-D2 (F-0147, QA-I117): доставка ЖДУЩЕГО состояния голосов от страницы её поддереву.
//
// Источник один — очередь команд страницы (`AudioPage`, `pendingVoiceState`), правило чтения одно —
// `voiceMutedWithPending` (voice-state-model.ts). Здесь только проводка: снимок «Редактора трека» строят два
// компонента (TrackEditorPanel — главное окно, TrackEditorDialog — то, что мост везёт отдельному окну), и пропом
// значение пришлось бы вести через оба.
import { computed, hasInjectionContext, inject, provide, type InjectionKey, type Ref } from 'vue'

import type { PendingVoiceState } from './voice-state-model'

const PENDING_VOICE_STATE: InjectionKey<Readonly<Ref<PendingVoiceState | null>>> = Symbol('pending-voice-state')
const NOTHING_PENDING: Readonly<Ref<PendingVoiceState | null>> = computed(() => null)

/** Страница: отдать поддереву ждущее состояние голосов показанного файла. */
export function providePendingVoiceState(aPending: Readonly<Ref<PendingVoiceState | null>>): void {
  provide(PENDING_VOICE_STATE, aPending)
}

/** Компонент поддерева: ждущее состояние страницы; без поставщика — ничего не ждёт, всё от дампа. */
export function injectPendingVoiceState(): Readonly<Ref<PendingVoiceState | null>> {
  return hasInjectionContext() ? inject(PENDING_VOICE_STATE, NOTHING_PENDING) : NOTHING_PENDING
}

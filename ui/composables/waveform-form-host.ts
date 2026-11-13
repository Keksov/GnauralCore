// lane-panel LNP4.1 (LNP-D8): откуда форма общей волны берёт снимок и куда отдаёт действия, когда её рисует не диалог
// вкладки (панель «Параметры полос» в окне и в отсоединённом окне, LNP4.2).
//
// ЗАМЕР перед шагом (риск плана «форма волны сейчас в экземпляре вкладки»): настройки общей волны — СВОИ у каждой
// вкладки: TracksPanel держит их в своих ref и при открытии файла читает секцию проекта 'waveform' (PR-D13), а
// localStorage — лишь умолчание редактора. Перенос самих значений в один модуль сделал бы их общими для всех вкладок —
// это смена поведения. Поэтому синглтон здесь — РЕГИСТРАТОР, как lane-panel-host.ts: TracksPanel вкладки регистрирует
// снимок и контекст применителя, потребитель читает их у АКТИВНОЙ вкладки. Значения остаются у вкладки и в проекте.
import { computed, shallowRef, type ComputedRef } from 'vue'

import {
  applyWaveformFormAction,
  type WaveformFormAction,
  type WaveformFormContext,
  type WaveformFormSnapshot,
} from './waveform-form-model'

/** Что регистрирует TracksPanel вкладки (общая волна; соло-волна полосы — своя форма-диалог, LNP-D11). */
export interface WaveformFormHost {
  /** Реактивный снимок формы общей волны этой вкладки. */
  readonly snapshot: () => WaveformFormSnapshot
  /** Контекст применителя — тот же, что у диалога этой вкладки. */
  readonly ctx: () => WaveformFormContext
}

interface Entry {
  readonly host: WaveformFormHost
  readonly active: () => boolean
}

const entries = shallowRef<readonly Entry[]>([])

/** TracksPanel вкладки: зарегистрироваться; `aActive` — реактивный признак «эта вкладка показана». Вернёт отписку. */
export function registerWaveformFormHost(aHost: WaveformFormHost, aActive: () => boolean): () => void {
  const entry: Entry = { host: aHost, active: aActive }
  entries.value = [...entries.value, entry]
  return () => {
    entries.value = entries.value.filter((aE) => aE !== entry)
  }
}

const activeHost = computed(() => entries.value.find((aE) => aE.active())?.host ?? null)

/** Снимок формы общей волны АКТИВНОЙ вкладки; нет активной вкладки — `null` (форму не рисовать). */
export const activeWaveformFormSnapshot: ComputedRef<WaveformFormSnapshot | null> = computed(
  () => activeHost.value?.snapshot() ?? null,
)

/** Применить действие (в т. ч. пришедшее из отсоединённого окна) к активной вкладке; нет её — ничего. */
export function applyWaveformFormActionToActiveHost(aAction: WaveformFormAction): void {
  const host = activeHost.value
  if (host !== null) applyWaveformFormAction(aAction, host.ctx())
}

/** Только юниты: bun test делит модули между файлами. */
export function resetWaveformFormHostsForTests(): void {
  entries.value = []
}

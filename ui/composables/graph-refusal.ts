// spectrum-stale-tail SST1.2 (F-0169, QA-I126) — ПОЧЕМУ У ФАЙЛА НЕТ ГРАФИКОВ.
//
// Общие графики файла ждут одного анализа (мета-анализ TracksPanel). Его отказ раньше глотал `catch`: сервер присылал
// причину («open-analysis failed: WavReader: PCM 24-bit not supported (only 16-bit)»), а на экране у WAV и FLAC стояло
// «Выберите аудиофайл…», хотя файл выбран, у `.gnaural` графиков просто не было. Теперь причина пишется на месте
// графиков (SST-D5), как её прислал сервер (SST-D6).
//
// Молчит (SST-D7): файла нет; ответа ещё ждут; открытие отменил сам клиент (перебор файлов) или отпустил
// его файл (вкладка ушла в фон или закрыта); рендер остановлен пользователем — у него свой текст и диалог
// (render-stall-state.ts, SLW1.6). Отказ принадлежит файлу: новое открытие (другой файл, правка этого)
// начинается с `loading` и сброса `error` в use-spectrogram.
import { computed, type ComputedRef } from 'vue'

import { RENDER_STOPPED_CODE } from '../protocol/audio'
import { SPECTROGRAM_OPEN_CANCELLED, SPECTROGRAM_OPEN_RELEASED } from '../protocol/spectrogram'
import type { RenderFailure } from './render-stall-state'

export function useGraphRefusal(aOptions: {
  readonly filePath: () => string | null
  /** Последний отказ открытия (`error` и `errorFailure` use-spectrogram). */
  readonly error: () => string | null
  readonly failure: () => RenderFailure
  /** Ждёт ли потребитель ответа на открытие. */
  readonly loading: () => boolean
}): ComputedRef<string | null> {
  return computed(() => {
    const filePath = aOptions.filePath()
    if (filePath === null || filePath === '' || aOptions.loading()) return null
    const error = aOptions.error()
    if (error === null || error === SPECTROGRAM_OPEN_CANCELLED || error === SPECTROGRAM_OPEN_RELEASED) return null
    return aOptions.failure().code === RENDER_STOPPED_CODE ? null : error
  })
}

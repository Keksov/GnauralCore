import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { AudioBrowserMessage, AudioFileKind } from '../protocol'
import { useI18n } from 'vue-i18n'
import { useWsService } from './use-ws'
import { useAudioStore } from '../stores/audio'

type LocalAudioFileKind = Exclude<AudioFileKind, 'gnaural'>

function isLocalAudioFileKind(fileKind: AudioFileKind | null): fileKind is LocalAudioFileKind {
  return fileKind === 'wav' || fileKind === 'flac'
}

export function formatAudioTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '00:00'
  }

  const totalSeconds = Math.floor(value)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function useAudioTransport() {
  const { t } = useI18n()
  const wsService = useWsService()
  const audio = useAudioStore()
  const optimisticSeekPositionSec = ref<number | null>(null)
  let optimisticSeekResetTimer: ReturnType<typeof setTimeout> | null = null

  const canStart = computed(() => {
    if (!audio.canStart) {
      return false
    }

    if (audio.selectedFileKind === 'gnaural') {
      return wsService.connectionState.value === 'connected'
    }

    return true
  })

  // SK2.4 (seek-any-graph, SK-D3 corrected 2026-08-24): the Tracks editor no longer reads this —
  // SK2.2 made the overall wave/spectrum unconditionally seekable, because clickability must not
  // depend on the transport (owner 2026-08-22), and a dead socket is reported by the seek itself
  // (sendAudioMessage -> audio.wsSendFailed) rather than pre-authorized by a flag. The ONE consumer
  // left is BodyMonitorCore's MonitoringPage, which mounts GnauralScheduleView and gates its
  // gestures on this — a page outside that requirement, so it keeps the old behaviour.
  const canSeek = computed(() => {
    if (!audio.canSeek) {
      return false
    }

    if (audio.activePlaybackMode === 'gnaural' || (audio.activePlaybackMode === null && audio.displayMode === 'gnaural')) {
      return wsService.connectionState.value === 'connected'
    }

    return true
  })

  const startStopButtonLabel = computed(() => {
    return audio.canStop ? t('audio.stop') : t('audio.start')
  })

  const startStopButtonIcon = computed(() => {
    return audio.canStop ? 'stop' : 'play_arrow'
  })

  const startStopButtonColor = computed(() => {
    return audio.canStop ? 'negative' : 'primary'
  })

  const startStopButtonFlat = computed(() => {
    return audio.canStop
  })

  const startStopDisabled = computed(() => {
    return audio.canStop === false && canStart.value === false
  })

  const pauseResumeButtonLabel = computed(() => {
    return audio.canResume ? t('audio.resume') : t('audio.pause')
  })

  const pauseResumeButtonIcon = computed(() => {
    return audio.canResume ? 'play_circle' : 'pause'
  })

  const pauseResumeDisabled = computed(() => {
    return audio.canPause === false && audio.canResume === false
  })

  const displayedPositionSec = computed(() => {
    return optimisticSeekPositionSec.value ?? audio.positionSec
  })

  const positionLabel = computed(() => {
    return formatAudioTime(displayedPositionSec.value)
  })

  const durationLabel = computed(() => {
    return formatAudioTime(audio.durationSec)
  })

  function clearOptimisticSeekResetTimer(): void {
    if (optimisticSeekResetTimer !== null) {
      clearTimeout(optimisticSeekResetTimer)
      optimisticSeekResetTimer = null
    }
  }

  function clearOptimisticSeekPosition(): void {
    clearOptimisticSeekResetTimer()
    optimisticSeekPositionSec.value = null
  }

  function clampSeekValue(value: number): number {
    const sliderMax = audio.durationSec > 0 ? audio.durationSec : 1
    return Math.max(0, Math.min(value, sliderMax))
  }

  function setOptimisticSeekPosition(value: number): void {
    clearOptimisticSeekResetTimer()
    optimisticSeekPositionSec.value = clampSeekValue(value)
    optimisticSeekResetTimer = setTimeout(() => {
      optimisticSeekPositionSec.value = null
      optimisticSeekResetTimer = null
    }, 1500)
  }

  function sendAudioMessage(message: AudioBrowserMessage, fallbackMessage = t('audio.wsSendFailed')): boolean {
    if (!wsService.send(message)) {
      audio.setClientError(fallbackMessage)
      return false
    }

    return true
  }

  // FSC3.2 (план file-selection-command, FSC-D4): три команды транспорта начинают ВОЗВРАЩАТЬ
  // признак вместо того, чтобы молча его выбрасывать. Раньше возврат `sendAudioMessage` здесь
  // терялся, и `stopLiveSession()` при выборе файла не мог узнать, ушла ли остановка (F-0043).
  //
  // ЧТО ЗНАЧИТ ВОЗВРАТ — И ЧЕГО ОН НЕ ЗНАЧИТ. Это НЕ подтверждение доставки:
  //   true  — команду удалось отдать сокету (или её и не надо было слать: локальный путь);
  //   false — отдать не удалось, и пользователю УЖЕ выставлено сообщение (sendAudioMessage).
  // Замер FSC1.1 доказал прямо: на полуоткрытом сокете `wsService.send()` вернул `true` 19 раз из
  // 19 по каналу, куда не доехало ни байта. Поэтому строить на этом возврате ГАРАНТИЮ остановки
  // нельзя — гарантия строится на подтверждении от сервера и признаке живости канала (FSC3.2a).
  // Здесь возврат нужен ровно для одного: отличить «даже отдать не смогли» от «отдали».
  function pausePlayback(): boolean {
    if (isLocalAudioFileKind(audio.activePlaybackMode)) {
      audio.pauseLocalPlayback()
      return true
    }

    return sendAudioMessage({ type: 'audio_pause' })
  }

  function resumePlayback(): boolean {
    if (isLocalAudioFileKind(audio.activePlaybackMode)) {
      void audio.resumeLocalPlayback()
      return true
    }

    return sendAudioMessage({ type: 'audio_resume' })
  }

  function stopPlayback(): boolean {
    if (isLocalAudioFileKind(audio.activePlaybackMode)) {
      audio.stopLocalPlayback()
      return true
    }

    // editor-tabs ET3.4 (ET-D3, ET-D25): гарантия доставки (F-0043) переехала с выбора файла на ЯВНЫЙ
    // стоп — выбор звук больше не трогает. Долг гасит только статус `idle` сервера (или выход движка);
    // по оборванному каналу его дошлёт сторож ниже после переподключения.
    if (audio.remoteTransportState !== 'idle') audio.oweRemoteStop()
    return sendAudioMessage({ type: 'audio_stop' })
  }

  /** FSC3.2: признак не гасится здесь, а ПРОБРАСЫВАЕТСЯ вызывающему — выбрасывать его решает он. */
  function handlePauseResume(): boolean {
    if (audio.canResume) {
      return resumePlayback()
    }

    return pausePlayback()
  }

  function handleSeek(value: number | null): void {
    if (value === null) {
      return
    }

    const nextPositionSec = clampSeekValue(value)
    setOptimisticSeekPosition(nextPositionSec)

    if (isLocalAudioFileKind(audio.activePlaybackMode) || isLocalAudioFileKind(audio.displayMode)) {
      audio.seekLocalPlayback(nextPositionSec)
      return
    }

    if (!sendAudioMessage({ type: 'audio_seek', positionSec: nextPositionSec })) {
      clearOptimisticSeekPosition()
    }
  }

  // FSC3.3 — ДОЕЗД ОТЛОЖЕННОГО СТОПА. Единственное место, где долг остановки превращается в
  // команду: стор объявляет долг (вебсокет ему недоступен по устройству — QA-I47), а отправляет
  // отсюда, где сервис есть.
  //
  // ET3.4: КОГДА СТОРОЖ ШЛЁТ. Долг объявляют только явные остановки (Стоп, закрытие вкладки играющего,
  // локальный запуск поверх сессии), и каждая В ТОТ ЖЕ МИГ сама шлёт `audio_stop`. Сторожу остаётся
  // переподключение: переход `connectionState` в `connected` при непогашенном долге — его даёт лестница
  // переподключения после того, как признак живости (FSC3.2a) закроет мёртвый сокет. До ET3.4 сторож
  // смотрел и на появление долга (его объявлял ещё снимок, противоречащий свежему выбору, — без
  // отправки), отчего стоп при выборе уходил дважды; со снятием свежего выбора такого объявления нет.
  watch(
    () => wsService.connectionState.value,
    (connectionState, previousState) => {
      if (audio.remoteStopDebt === null || connectionState !== 'connected' || previousState === 'connected') {
        return
      }

      void sendAudioMessage({ type: 'audio_stop' })
    },
  )

  watch(() => audio.positionSec, (positionSec) => {
    if (optimisticSeekPositionSec.value === null) {
      return
    }

    if (Math.abs(positionSec - optimisticSeekPositionSec.value) <= 0.25) {
      clearOptimisticSeekPosition()
    }
  })

  watch(() => [audio.displayFilePath, audio.transportState] as const, ([filePath, transportState]) => {
    if (filePath === null || transportState === 'idle') {
      clearOptimisticSeekPosition()
    }
  })

  onBeforeUnmount(() => {
    clearOptimisticSeekPosition()
  })

  return {
    audio,
    canStart,
    canSeek,
    startStopButtonLabel,
    startStopButtonIcon,
    startStopButtonColor,
    startStopButtonFlat,
    startStopDisabled,
    pauseResumeButtonLabel,
    pauseResumeButtonIcon,
    pauseResumeDisabled,
    displayedPositionSec,
    positionLabel,
    durationLabel,
    sendAudioMessage,
    pausePlayback,
    resumePlayback,
    stopPlayback,
    handlePauseResume,
    handleSeek,
  }
}
// PVF4.2 (pcm-voice-file-ref, F-0036 / QA-I43): куда уходит файл, выбранный в КАНОНИЧЕСКОМ диалоге
// «Открыть файл».
//
// Владелец выбрал форму поверхности словами «И то и другое: поле-ссылка + кнопка выбора», а правило
// переиспользования канонических форм запрещает заводить под кнопку свой обозреватель файлов. Поэтому
// кнопка открывает ТОТ ЖЕ FileOpenDialog/FileOpenPanel, что и «Открыть файл», — меняется только
// АДРЕСАТ его выбора, и он живёт здесь: mode/target-адаптер вместо второй формы (PVF-D6).
//
// Модуль намеренно крошечный: цель выбора — состояние приложения, а не панели, и её читает AudioPage
// (владелец обработчика @open), не зная ничего про редактор трека.
import { ref, type Ref } from 'vue'

import { proposeAudioFileRef } from './audio-file-ref'
import { useTrackEditor, type AudioFileRefCheck } from './use-track-editor'

export type AudioFilePickTarget =
  /** Обычный режим: выбранный файл ОТКРЫВАЕТСЯ как документ. */
  | { readonly kind: 'document' }
  /** Выбор аудиофайла для голоса-ссылки: файл не открывается, а становится ссылкой этого голоса. */
  | { readonly kind: 'voice-audio'; readonly voiceId: number }
  /**
   * NP7.3 (NP-D26): выбор ПАПКИ для «Сохранить как…». Единственный адресат, который меняет не
   * только куда уходит выбор, но и ЧТО выбирается: диалог переходит в режим папки (объявленный
   * проп `pick-folder` FileOpenPanel), а выбранное уходит в форму имени (`chooseFolder`). Своего
   * обозревателя папок не заводим по той же причине, по которой его нет у голоса (PVF-D6).
   */
  | { readonly kind: 'project-folder' }

const target = ref<AudioFilePickTarget>({ kind: 'document' })

/** Текущий адресат выбора. Читатель — AudioPage, в обработчике @open диалога. */
export function audioFilePickTarget(): Ref<AudioFilePickTarget> {
  return target
}

/** Кнопка «выбрать файл» у голоса-ссылки: следующий выбор адресован этому голосу. */
export function requestVoiceAudioPick(voiceId: number): void {
  target.value = { kind: 'voice-audio', voiceId }
}

/** Кнопка выбора папки в форме «Сохранить как…»: следующий выбор — папка копии (NP7.3). */
export function requestProjectFolderPick(): void {
  target.value = { kind: 'project-folder' }
}

/**
 * Вернуть диалог в обычный режим — обязательно сразу после того, как выбор состоялся, И когда
 * разговор кончился без выбора: панель закрыли, пункт «Открыть файл» позвали заново (NP7.3). До
 * NP7.3 второго не было, и адресат переживал отмену: закрытый крестиком выбор файла голоса
 * превращал следующее обычное «Открыть файл» в переуказание голоса.
 */
export function clearAudioFilePickTarget(): void {
  target.value = { kind: 'document' }
}

/**
 * Применить выбранный файл к голосу — ТЕМИ ЖЕ воротами, что и набор пути руками
 * (`applyAudioFileRef`): выбор в диалоге не привилегированнее набора, и правило у них одно.
 * Отказ возвращается вызывающему, потому что показать его человеку (QA-I37) обязана поверхность.
 */
export async function applyPickedAudioFile(
  voiceId: number,
  pickedPath: string,
  documentPath: string | null,
): Promise<{ readonly reference: string; readonly check: AudioFileRefCheck }> {
  const staging = useTrackEditor()
  const reference = proposeAudioFileRef(documentPath, pickedPath)
  return { reference, check: await staging.applyAudioFileRef(voiceId, reference) }
}

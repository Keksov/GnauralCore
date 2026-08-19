// Как вид шага журнала выглядит в строке: иконка + ярлык. Живёт ОТДЕЛЬНО от UndoJournalPanel.vue,
// потому что замок F-0034 должен гонять именно этот код с настоящим vue-i18n и слушать консоль, а
// смонтировать панель в bun test нельзя (она тянет Quasar, которого в devDeps GnauralCore нет).
//
// Правило, ради которого файл существует (F-0034, владелец 2026-08-19 «Три ошибки в js консоле»):
// отсутствие сообщения — ШТАТНЫЙ исход пробы на множественное число. У большинства видов её нет и не
// должно быть — версионные операции («Правка вне программы», «Откат к версии», «Мердж ветки») читаются
// одинаково при любом числе точек. Поэтому СПРАШИВАЙ, есть ли сообщение (te), а не переводи его и
// сравнивай результат с ключом (t): t() на промахе печатает три предупреждения intlify — нет в текущей
// локали, откат на резервную, нет и там — и делает это на КАЖДОЙ перерисовке такой строки.

/** Виды шагов, которые журнал умеет показывать; ключи — то же, что `GTrackUndoStep.kind`. */
export const KIND_ICONS: Record<string, string> = {
  'point-edit': 'edit',
  'point-move': 'open_with',
  'point-insert': 'add_circle_outline',
  'point-remove': 'delete_outline',
  'fix-preparse': 'build',
  'lint-fix': 'healing',
  'checkout': 'history',
  // JF7.11: a change that arrived through the FILE, not through the editor.
  'external': 'insert_drive_file',
  // F-0024: тот же разрыв «файл ушёл вперёд журнала», но байты НАШИ (тень сверила хеш) — журнал
  // отстал от собственной записи. Иконка другая намеренно: это не чужой файл, это рассинхрон.
  'unlogged-write': 'sync_problem',
  // JF6.2: the document's cyclic flag.
  'cyclic': 'loop',
  // JF6.4: the «Свойства расписания» dialog's edits.
  'schedule-props': 'tune',
  // TE2.3 (track-editor): «Применить» lands as ONE step of this kind, whatever it contains.
  'track-editor-apply': 'edit_note',
  'merge': 'call_merge',
  'snapshot': 'photo_camera',
  'meta': 'archive',
}

/** Ровно два вызова vue-i18n, которые нужны ярлыку — чтобы тест мог передать настоящий Composer. */
export interface KindLabelI18n {
  /** vue-i18n `t`: переводит и ПРЕДУПРЕЖДАЕТ, когда ключа нет. */
  readonly t: (key: string) => string
  /** vue-i18n `te`: молча отвечает, есть ли ключ в ОДНОЙ локали. */
  readonly te: (key: string, locale?: string) => boolean
}

// te() смотрит одну локаль, поэтому резервная спрашивается явно — зеркало
// createI18n({ fallbackLocale: 'en' }) из MindWaveCore/ui/src/boot/i18n.ts.
export function hasMessage(i18n: KindLabelI18n, key: string): boolean {
  return i18n.te(key) || i18n.te(key, 'en')
}

// PGS-D11 (problem 4): a step touching >1 point reads «Правка точек» (plural) when a plural variant
// exists; otherwise fall back to the singular label, then to the generic «Правка».
export function kindLabel(i18n: KindLabelI18n, kind: string, plural = false): string {
  if (plural) {
    const pkey = `audio.undoKind_${kind}_plural`
    if (hasMessage(i18n, pkey)) return i18n.t(pkey)
  }
  const key = `audio.undoKind_${kind}`
  return hasMessage(i18n, key) ? i18n.t(key) : i18n.t('audio.undoKind_edit') // unknown kind -> generic «Правка»
}

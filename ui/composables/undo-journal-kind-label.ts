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
  // new-project NP-D6: жизненный цикл ГОЛОСА — намеренно другая пара значков, чем у точек: строка
  // журнала должна различаться с одного взгляда («добавлена точка» и «добавлен голос» — разные по
  // цене события). Оба значка есть в базовом наборе material-icons, которым собран хост.
  'voice-add': 'person_add',
  'voice-remove': 'person_remove',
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

/**
 * VNC7.1 (владелец 2026-08-20: «Любая операция, попадающая в журнал, должна иметь осмысленный
 * тултип»): ЧЕМ вид шага объясняет себя при наведении.
 *
 *  * `'delta'` — данными самого шага: точки, имя/mono голоса, свойства расписания. Собирают
 *    `describe*`-хелперы в `gtrack-model.ts`, ничего дополнительно не хранится.
 *  * `'static'` — своей дельты у шага нет ПО ПОСТРОЕНИЮ (откат к версии, правка снаружи, мердж),
 *    поэтому объясняет строка `audio.undoTipKind_<вид>`.
 *
 * Таблица НЕСУЩАЯ, а не справочная: `kindTipNote` ниже спрашивает её, и панель показывает статичное
 * описание только тем видам, что помечены здесь. Новый вид обязан появиться в ней — замок T-56 не
 * пропустит ни вид с иконкой, но без тултипа, ни статичный вид без перевода в обеих локалях.
 */
export const KIND_TIP_SOURCE: Record<string, 'delta' | 'static'> = {
  'point-edit': 'delta',
  'point-move': 'delta',
  'point-insert': 'delta',
  'point-remove': 'delta',
  // Правки голоса (с 2026-08-20 читаются «Свойства голоса»): имя, mono, вставка XML целым блоком.
  'voice-name': 'delta',
  'voice-mono': 'delta',
  'voice-own': 'delta', // noise-voice NV-D17: цвет шума, вид движения, уши
  'voice-xml': 'delta',
  // NP-D6: дельта у них СВОЯ — GTrackVoiceLifecycleDelta несёт весь голос, его позицию и членство
  // в дорожках, а describeStepVoiceLifecycle превращает это в строку тултипа. Статичного описания
  // им поэтому не положено (два объяснения одного шага — шум), и T-56 это проверяет жестом.
  'voice-add': 'delta',
  'voice-remove': 'delta',
  'schedule-props': 'delta',
  'cyclic': 'delta',
  'lint-fix': 'delta',
  'track-editor-apply': 'delta',
  // Дельты нет: шаг описывает СОБЫТИЕ, а не разницу значений.
  'fix-preparse': 'static',
  'checkout': 'static',
  'external': 'static',
  'unlogged-write': 'static',
  'merge': 'static',
  'snapshot': 'static',
  'meta': 'static',
}

/** Ровно два вызова vue-i18n, которые нужны ярлыку — чтобы тест мог передать настоящий Composer. */
export interface KindLabelI18n {
  /** vue-i18n `t`: переводит и ПРЕДУПРЕЖДАЕТ, когда ключа нет. */
  readonly t: (key: string) => string
  /** vue-i18n `te`: молча отвечает, есть ли ключ в ОДНОЙ локали. */
  readonly te: (key: string, locale?: string) => boolean
}

// te() смотрит одну локаль, поэтому резервная спрашивается явно — зеркало
// createI18n({ fallbackLocale: 'en' }) хоста (installHostI18n, HostKitCore/ui/app/host-i18n.ts).
export function hasMessage(i18n: KindLabelI18n, key: string): boolean {
  return i18n.te(key) || i18n.te(key, 'en')
}

// PGS-D11 (problem 4): a step touching >1 point reads «Правка точек» (plural) when a plural variant
// exists; otherwise fall back to the singular label, then to the generic «Правка».
/**
 * VNC7.1: статичное описание вида для тултипа — ТОЛЬКО у видов без собственной дельты
 * (`KIND_TIP_SOURCE`). Пустая строка = вид объясняет себя дельтой, статичной строки ему не нужно.
 * Ключ спрашивается через `te` (правило F-0034: `t()` на промахе печатает три предупреждения
 * intlify на КАЖДОЙ перерисовке строки).
 */
export function kindTipNote(i18n: KindLabelI18n, kind: string): string {
  if (KIND_TIP_SOURCE[kind] !== 'static') return ''
  const key = `audio.undoTipKind_${kind}`
  return hasMessage(i18n, key) ? i18n.t(key) : ''
}

export function kindLabel(i18n: KindLabelI18n, kind: string, plural = false): string {
  if (plural) {
    const pkey = `audio.undoKind_${kind}_plural`
    if (hasMessage(i18n, pkey)) return i18n.t(pkey)
  }
  const key = `audio.undoKind_${kind}`
  return hasMessage(i18n, key) ? i18n.t(key) : i18n.t('audio.undoKind_edit') // unknown kind -> generic «Правка»
}

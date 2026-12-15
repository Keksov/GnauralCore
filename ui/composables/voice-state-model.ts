// project-store PR2.4 (PR-D11, owner req 9): the PURE half of the voiceState section — merge/seed/
// patch logic with no Vue or transport imports, so it unit-tests under `bun test` from the repo
// root (use-project pulls in vue, which the GnauralCore runner cannot resolve). The IO wrappers
// live in use-voice-state.ts.
//
// new-project NP5.5: здесь же живёт и ПРАВИЛО ЖИЗНЕННОГО ЦИКЛА — что делает с секцией появление
// голоса (`voiceStateAfterLifecycleStep`). Оно чистое по той же причине, что и всё остальное в этом
// файле: слой, который его зовёт, — Vue-композабл, и юнита на нём не бывает. С NP7.6 рядом живёт
// и его двойник для секции `mixExcluded` (`mixExcludedAfterLifecycleStep`): одна модель на обе
// секции, которые ключуются id голоса.
import type { GnauralScheduleData } from '../protocol'

import { stepLifecycleVoices, type LifecycleSide } from './voice-lifecycle-lanes'
import type { GTrackUndoStep } from './gtrack-model'

export const VOICE_STATE_SECTION = 'voiceState'

export interface VoiceStateEntry {
  readonly color?: string | null
  readonly hidden?: boolean
  readonly muted?: boolean
}

export type VoiceStateSection = Record<string, VoiceStateEntry>

export interface VoiceStatePatch {
  readonly voiceId: number
  readonly color?: string
  readonly hidden?: boolean
  readonly muted?: boolean
}

const isEntry = (value: unknown): value is VoiceStateEntry => value !== null && typeof value === 'object'

// voice-state-in-dump VSD2.1 (F-0037, QA-I44, VSD-D6): the OVERLAY used to live here
// (mergeVoiceStateIntoSchedule) and is gone. It never actually ran — the guard that installed its
// result compared the object put into a deep `ref` with the reactive proxy read back out, which is
// false always — so the section was invisible to every reader while its unit tests stayed green.
// The rule now lives ONCE, on the server: MindWaveCore/server/project-voice-state.ts
// (applyVoiceStateToDump), applied by dumpGnauralSchedule to every dump the UI reads. Two agreed
// implementations would be second-best (VSD-D6); a dead one is worse than either.
//
// What stays here is what the server does NOT do: the first-open migration seed below, and the
// patch merge the UI writes back into the section.

/** First-open migration seed: capture the file's current values as the project's own. */
export function seedVoiceStateFromSchedule(data: GnauralScheduleData): VoiceStateSection {
  const section: VoiceStateSection = {}
  for (const voice of data.voices) {
    section[String(voice.id)] = { color: voice.color, hidden: voice.hidden, muted: voice.muted }
  }
  return section
}

/** new-project NP2.7 (NP-D24): one live-mute order for the RUNNING engine — the voice addressed
 *  BOTH ways. Same shape as `AudioVoiceMuteItem` in protocol.ts, which the server parses. */
export interface LiveVoiceMuteItem {
  readonly voiceIndex: number
  readonly voiceId: number
  readonly muted: boolean
}

/**
 * new-project NP2.7 (NP-D24): the mute orders a batch of voice-state patches owes the RUNNING engine.
 *
 * WHY BOTH ADDRESSES. The index is counted here, in the dump of the FILE — and the engine plays the
 * schedule it LOADED. Saving while it plays does not reload it, so after a voice is deleted
 * mid-playback (NP5.2) the two compositions differ and the same index means different voices on the
 * two sides. `voiceId` is therefore what the server resolves against the loaded composition;
 * `voiceIndex` rides along as the fallback for a server that predates NP2.7 and for the case where
 * the engine has loaded nothing to resolve against.
 *
 * WHY A PURE FUNCTION rather than three lines inside AudioPage. The component cannot be booted under
 * `bun test` (GnauralCore's devDependencies carry vue and pinia, not Quasar), so a rule left there is
 * a rule with no lock — and this one is precisely an ADDRESSING rule, the kind that fails silently:
 * a wrong index mutes the wrong voice and nothing reports an error. The IO (the POST itself) stays in
 * the component.
 *
 * Semantics carried over verbatim from the block this replaces: only patches that speak about `muted`
 * produce an order, and a voice the dump does not know is dropped — an index of -1 would be refused
 * by the server for the WHOLE batch (`voiceIndex: int >= 0`), taking its healthy siblings with it.
 */
export function liveVoiceMuteItems(
  voices: readonly { readonly id: number }[],
  patches: readonly VoiceStatePatch[],
): LiveVoiceMuteItem[] {
  const items: LiveVoiceMuteItem[] = []
  for (const patch of patches) {
    if (patch.muted === undefined) {
      continue
    }
    const voiceIndex = voices.findIndex((voice) => voice.id === patch.voiceId)
    if (voiceIndex < 0) {
      continue
    }
    items.push({ voiceIndex, voiceId: patch.voiceId, muted: patch.muted === true })
  }
  return items
}

/** NP5.5: две записи секции об одном голосе — одно и то же? Три поля, по значению. Нужно затем,
 *  чтобы отмена удаления, которая ничего не меняет (запись на месте), не стоила записи на диск. */
function sameEntry(a: VoiceStateEntry | undefined, b: VoiceStateEntry): boolean {
  return a !== undefined && a.color === b.color && a.hidden === b.hidden && a.muted === b.muted
}

/**
 * new-project NP5.5 — ПРАВИЛО ЖИЗНЕННОГО ЦИКЛА СЕКЦИИ, одной фразой:
 *
 *   ГОЛОС, КОТОРЫЙ ПОЯВЛЯЕТСЯ В РАСПИСАНИИ, ПОЛУЧАЕТ РОВНО ТО СОСТОЯНИЕ, КОТОРОЕ ЗАПИСАНО В ЕГО
 *   LIFECYCLE-ДЕЛЬТЕ, — новый голос никакого (запись из секции удаляется), возвращённый отменой —
 *   своё. Голос, который ИСЧЕЗАЕТ, секцию не трогает.
 *
 * ЗАЧЕМ. Идентификатор выдаётся как «максимум живых плюс один» (NP-D6, `nextVoiceId`), то есть id
 * удалённого голоса СВОБОДЕН и достаётся следующему добавленному. Секция `voiceState` ключуется
 * идентификатором и не чистилась ничем: новый голос молча наследовал цвет и ПРИГЛУШЕНИЕ прежнего —
 * для владельца это «добавил голос, а он не звучит». Дословный прецедент рядом: NP-D6 так же
 * возит в дельте членство в дорожках («дорожки — секция, не журнал»), и цвет с приглушением — такая
 * же секция.
 *
 * ПОЧЕМУ ЧИСТИТ ПОЯВЛЕНИЕ, А НЕ ИСЧЕЗНОВЕНИЕ. Вычистить запись при удалении значило бы вернуть
 * голос отменой БЕЗ его цвета и приглушения — вторая половина verify шага запрещает ровно это.
 * Удаление поэтому не трогает секцию вовсе, и обычная отмена работает БЕЗ ЕДИНОЙ СТРОКИ здесь: она
 * возвращает голос в секцию, которая про него и не забывала. Оставшаяся при этом запись мёртвого
 * голоса — мусор, но мусор НЕНАБЛЮДАЕМЫЙ ПО ПОСТРОЕНИЮ: увидеть его может только голос, которому
 * достанется тот же id, а он приходит через появление, то есть через это правило. Вторая половина
 * решения — та самая, из-за которой дельта возит состояние: последовательность «удалил, добавил
 * новый, отменил добавление, отменил удаление» должна вернуть СТАРОЕ состояние, а к этому моменту
 * добавление уже стёрло запись. Возвращает её дельта удаления.
 *
 * СТАРЫЕ ЗАПИСИ ЖУРНАЛА (BM-D4, «читаемы всегда»). Шаг, записанный до NP5.5, поля `voiceState` не
 * несёт — и такой шаг НЕ ГОВОРИТ НИЧЕГО: секция остаётся как есть. Это не деградация, а точное
 * поведение: удаление тех времён секцию тоже не трогало, значит запись и так на месте.
 *
 * `null` в ответе — «писать нечего»: ни одного появления, все они молчат, или секция уже такова.
 * Вызывающий на этом экономит запись в проект, а не изобретает своё «а изменилось ли».
 */
export function voiceStateAfterLifecycleStep(
  section: VoiceStateSection,
  step: Pick<GTrackUndoStep, 'voices'> | undefined,
  side: LifecycleSide,
): VoiceStateSection | null {
  // Сторону («что на ней ПОЯВЛЯЕТСЯ») спрашиваем у того же правила, что и дорожки: отмена `add` —
  // исчезновение, отмена `remove` — возвращение. Второй экземпляр этой развилки разошёлся бы с
  // дорожками молча.
  const { appearing } = stepLifecycleVoices(step, side)
  let next: VoiceStateSection | null = null
  for (const delta of appearing) {
    // Поле ОТСУТСТВУЕТ — шаг молчит (см. BM-D4 выше). `null` при этом ЗНАЧЕНИЕ: «записи нет».
    if (!('voiceState' in delta)) continue
    const recorded = delta.voiceState
    // Секция и журнал — пользовательский JSON: всё, что не похоже на запись, читается как «записи
    // нет». Отказываться от шага из-за мусорного поля было бы хуже самой находки.
    const state = recorded !== null && typeof recorded === 'object' && !Array.isArray(recorded)
      ? (recorded as VoiceStateEntry)
      : null
    // Аннотация обязательна, а не украшение: без неё вывод типов уходит в круг (`next` получает
    // значение из выражения, которое читает `current`, а `current` читает `next`) и TS7022 гасит
    // оба в `any`. Ошибка видна только настоящим typecheck-ом — `bun test` типов не проверяет.
    const current: VoiceStateSection = next ?? section
    const key = String(delta.voiceId)
    if (state === null) {
      if (!Object.hasOwn(current, key)) continue
      const without: VoiceStateSection = { ...current }
      delete (without as Record<string, VoiceStateEntry>)[key]
      next = without
      continue
    }
    if (sameEntry(current[key], state)) continue
    next = { ...current, [key]: state }
  }
  return next
}

/**
 * new-project NP7.6 (NP-D29, владелец: «возвращать всё») — ТО ЖЕ ПРАВИЛО для секции `mixExcluded`
 * (множество id голосов, исключённых из общей волны и общего спектра):
 *
 *   ГОЛОС, КОТОРЫЙ ПОЯВЛЯЕТСЯ, ПОЛУЧАЕТ РОВНО ТО ЧЛЕНСТВО, КОТОРОЕ ЗАПИСАНО В ЕГО LIFECYCLE-ДЕЛЬТЕ, —
 *   новый входит в микс, возвращённый отменой — каким был. ГОЛОС, КОТОРЫЙ ИСЧЕЗАЕТ, МНОЖЕСТВО
 *   ПОКИДАЕТ.
 *
 * До NP-D29 первой половины не было: удаление вычищало id, отмена возвращала голос в микс «по
 * умолчанию», и «был исключён» удаления не переживало (решение NP1.4, «осознанная потеря»). Теперь
 * членство едет в дельте удаления рядом с `voiceState` — одна модель на обе секции.
 *
 * ПОЧЕМУ ЗДЕСЬ ИСЧЕЗНОВЕНИЕ ЧИСТИТ, а у `voiceState` нет. Там чистка на удалении вернула бы шаг,
 * записанный ДО NP5.5 (поля нет), без цвета и приглушения — а удаление тех времён секцию не трогало,
 * и запись была цела. Здесь наоборот: удаление ДО NP7.6 id из множества уже вычищало, так что
 * старому шагу без поля терять нечего. А id, переживший свой голос, НАБЛЮДАЕМ: множество читается по
 * id, и голос, получивший этот номер мимо журнала (правка файла снаружи), молча выпал бы из общих
 * графиков. Отмене чистка ничего не стоит — членство едет в дельте.
 *
 * Порядок тот же, что у дорожек (`lanesAfterLifecycleStep`): сперва все исчезновения, потом все
 * появления.
 *
 * Мусор на месте поля (журнал — пользовательский JSON) читается как «не исключён»: исключение —
 * утверждение, и выводить его из мусора нельзя. `null` в ответе — «множество не изменилось»: вызывающий
 * экономит на нём запись секции.
 */
export function mixExcludedAfterLifecycleStep(
  excluded: ReadonlySet<number>,
  step: Pick<GTrackUndoStep, 'voices'> | undefined,
  side: LifecycleSide,
): Set<number> | null {
  const { disappearing, appearing } = stepLifecycleVoices(step, side)
  const next = new Set(excluded)
  for (const delta of disappearing) next.delete(delta.voiceId)
  for (const delta of appearing) {
    if (!('mixExcluded' in delta)) continue // шаг до NP7.6 молчит — множество как есть
    if (delta.mixExcluded === true) next.add(delta.voiceId)
    else next.delete(delta.voiceId)
  }
  if (next.size === excluded.size && [...next].every((id) => excluded.has(id))) return null
  return next
}

/** Merge UI patches into a section value (immutably). */
export function mergeVoiceStatePatchesInto(base: VoiceStateSection, patches: readonly VoiceStatePatch[]): VoiceStateSection {
  const next: VoiceStateSection = { ...base }
  for (const patch of patches) {
    const key = String(patch.voiceId)
    const previous = isEntry(next[key]) ? next[key] : {}
    next[key] = {
      ...previous,
      ...(patch.color !== undefined ? { color: patch.color } : {}),
      ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}),
      ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
    }
  }
  return next
}

// ─── voice-command-write-wait VCW-D5/VCW-D6 (F-0143, QA-I117): команды над голосом, которые ЖДУТ ───────────────────
//
// Владелец 2026-12-15 (приёмка VCW2.2): «Двойной = туда и обратно» — второй щелчок «Без звука» (или Shift+S), поданный,
// пока первый ждёт идущую запись, отменяет первый. Значит, переключатель считается не от дампа (он узнает о команде только
// после записи), а от «дамп + ждущее». Страница (AudioPage) держит ОДНУ упорядоченную очередь команд — команда встаёт в
// неё в момент щелчка и уходит, только когда применена или снята; панель читает поверх дампа то, что в очереди. Правила
// очереди — здесь, чистыми функциями: компонент под `bun test` не поднимается, а правило без замка — правило без замка.

/** Команда над голосами одного файла, поданная и ещё не применённая (или не снятая). */
export interface PendingVoiceCommand {
  readonly filePath: string
  readonly patches: readonly VoiceStatePatch[]
}

/** Ждущее состояние голосов файла: последнее по голосу и полю. Его читает панель поверх дампа. */
export interface PendingVoiceState {
  readonly filePath: string
  readonly byVoice: ReadonlyMap<number, VoiceStatePatch>
}

/**
 * Схлопнуть патчи по голосу и полю: последнее побеждает, поля одного голоса сливаются, голоса — в порядке первого
 * появления. Очередь применяется ОДНОЙ записью схлопнутого (VCW3.1, выбор «схлопнуть», а не «по порядку»):
 *  • «туда и обратно» тогда — ни одного лишнего движения: по порядку играющий движок сперва заглушил бы голос и тут же
 *    вернул (слышимый провал), а секция проекта записалась бы дважды;
 *  • и патчи одного голоса не теряют полей: `audio.applyVoiceStateLocally` ключует пачку по голосу, и из
 *    `[{B, muted}, {B, color}]` применил бы локально только цвет.
 */
export function collapseVoiceStatePatches(aPatches: readonly VoiceStatePatch[]): VoiceStatePatch[] {
  const byVoice = new Map<number, { color?: string; hidden?: boolean; muted?: boolean }>()
  for (const patch of aPatches) {
    const fields = byVoice.get(patch.voiceId) ?? {}
    if (patch.color !== undefined) fields.color = patch.color
    if (patch.hidden !== undefined) fields.hidden = patch.hidden
    if (patch.muted !== undefined) fields.muted = patch.muted
    byVoice.set(patch.voiceId, fields)
  }
  return [...byVoice].map(([voiceId, fields]) => ({ voiceId, ...fields }))
}

/** Ждущее состояние файла `aFilePath` по очереди: команды других файлов сюда не попадают; пусто — `null`. */
export function pendingVoiceStateOf(
  aQueue: readonly PendingVoiceCommand[],
  aFilePath: string | null,
): PendingVoiceState | null {
  if (aFilePath === null) return null
  const patches = aQueue.filter((command) => command.filePath === aFilePath).flatMap((command) => command.patches)
  if (patches.length === 0) return null
  return { filePath: aFilePath, byVoice: new Map(collapseVoiceStatePatches(patches).map((patch) => [patch.voiceId, patch])) }
}

/** «Дамп + ждущее» для флага `muted`: ждущая команда о голосе побеждает дамп; нет её — дамп. */
export function voiceMutedWithPending(
  aPending: PendingVoiceState | null,
  aVoiceId: number,
  aDumpMuted: boolean,
): boolean {
  return aPending?.byVoice.get(aVoiceId)?.muted ?? aDumpMuted
}

/** «Дамп + ждущее» для цвета голоса: ждущий цвет побеждает цвет модели; нет его — цвет модели. */
export function voiceColorWithPending(
  aPending: PendingVoiceState | null,
  aVoiceId: number,
  aColor: string | null,
): string | null {
  return aPending?.byVoice.get(aVoiceId)?.color ?? aColor
}

/**
 * Снять из очереди команды, которые применить уже нельзя: их файл — не показанный (сменился, пока они ждали запись).
 * К другому файлу они не применяются (QF13); `dropped` — сколько снято, чтобы страница сказала об этом плашкой (VCW-D4),
 * а ждущее состояние — вернулось к дампу вместе с очередью.
 */
export function dropForeignVoiceCommands(
  aQueue: readonly PendingVoiceCommand[],
  aFilePath: string | null,
): { readonly kept: PendingVoiceCommand[]; readonly dropped: number } {
  const kept = aQueue.filter((command) => command.filePath === aFilePath)
  return { kept, dropped: aQueue.length - kept.length }
}

/**
 * Снять из очереди отработанные команды — по ЛИЧНОСТИ, не по содержимому: и применённые, и отказанные записью (тогда
 * иконка возвращается к дампу, а не остаётся «оптимистичной»). Команды, вставшие в очередь, пока шла запись этой
 * пачки, остаются — их возьмёт следующий круг.
 */
export function settleVoiceCommands(
  aQueue: readonly PendingVoiceCommand[],
  aSettled: readonly PendingVoiceCommand[],
): PendingVoiceCommand[] {
  const settled = new Set(aSettled)
  return aQueue.filter((command) => !settled.has(command))
}

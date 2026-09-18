// project-store PR2.4 (PR-D11, owner req 9): voice colour/hidden/muted are PROJECT data — they
// live in the project's 'voiceState' section, not in the .gnaural file. On the first open of a
// file whose project has no section yet, the section is seeded from the file's own values
// (one-time migration); after that the project is the source of truth: the file's tags are
// ignored on read and never written again (stale tags stay in old files, see plan R9).
//
// VSD2.1 (F-0037): «the project is the source of truth on read» became true only here — until then
// nothing merged the section into the dump, and the state was visible solely through the optimistic
// in-memory overlay. The merge now happens server-side; this module keeps the seed and the writes.
//
// The pure seed/patch logic lives in voice-state-model.ts (unit-tested there).
import type { GnauralScheduleData } from '@protocol'
import { readProjectSectionFor, writeProjectSectionFor, writeProjectSectionNowFor } from './use-project'
import {
  VOICE_STATE_SECTION,
  mergeVoiceStatePatchesInto,
  seedVoiceStateFromSchedule,
  voiceStateAfterLifecycleStep,
  type VoiceStatePatch,
  type VoiceStateSection,
} from './voice-state-model'
import type { LifecycleSide } from './voice-lifecycle-lanes'
import type { GTrackUndoStep } from './gtrack-model'

export type { VoiceStateEntry, VoiceStatePatch, VoiceStateSection } from './voice-state-model'
export { VOICE_STATE_SECTION } from './voice-state-model'

/**
 * First open of a file whose project has no section yet: capture the file's own values as the
 * project's (one-time migration). No-op afterwards.
 *
 * The MERGE is NOT here anymore (VSD2.1, F-0037/QA-I44): the schedule dump arrives with the section
 * already overlaid, done server-side in MindWaveCore/server/server.ts::dumpGnauralSchedule via
 * project-voice-state.ts::applyVoiceStateToDump — the same reader the renders take their mute from,
 * so what is heard and what is shown cannot come from two different rules (VSD-D6).
 *
 * The seed still belongs on this side: it is a migration of the FILE's values, and the server has no
 * business inventing project data. It reads the section first, so a project that already has one is
 * never overwritten — including the case where the dump it seeds from was itself already overlaid.
 */
export async function seedProjectVoiceState(path: string, data: GnauralScheduleData): Promise<void> {
  const stored = await readProjectSectionFor<VoiceStateSection>(path, VOICE_STATE_SECTION)
  if (stored === null || typeof stored !== 'object') {
    writeProjectSectionFor(path, VOICE_STATE_SECTION, seedVoiceStateFromSchedule(data))
  }
}

/**
 * NP5.5: КАЖДАЯ запись секции идёт по очереди, одна за другой.
 *
 * Обе записи ниже устроены как «прочитать — слить — записать», и с NP5.5 их стало возможно завести
 * одновременно: откат журнала через несколько шагов переигрывает их пачкой, а поверх может идти
 * правка цвета. Две такие пары внахлёст читают ОДНУ базу и записывают каждая своё — вторая молча
 * отменяет первую. Очередь делает это невыразимым; ждать в ней нечего (запись редкая и короткая).
 *
 * Отказ одной записи не рвёт очередь: хвост всегда «успешен», ошибку получает тот, кто ждал СВОЮ.
 */
let sectionQueue: Promise<unknown> = Promise.resolve()
function queued<T>(job: () => Promise<T>): Promise<T> {
  const result = sectionQueue.then(job)
  sectionQueue = result.catch(() => undefined)
  return result
}

/**
 * Persist UI patches: read the current section (pending-write aware), merge, write back.
 *
 * The write is IMMEDIATE, not debounced (owner 2026-07-29): the caller updates the cached schedule
 * the moment this resolves, which re-opens the graphs — and the backend renders them from the
 * project file on disk. Under the 500 ms section debounce that render read the previous mute state,
 * so a mute showed up one click late (and the pending seed/patch could then clobber it).
 */
export function writeVoiceStatePatches(
  path: string,
  patches: readonly VoiceStatePatch[],
  seedFallback: GnauralScheduleData | null,
): Promise<void> {
  return queued(async () => {
    const stored = await readProjectSectionFor<VoiceStateSection>(path, VOICE_STATE_SECTION)
    const base: VoiceStateSection = stored !== null && typeof stored === 'object'
      ? stored
      : seedFallback !== null
        ? seedVoiceStateFromSchedule(seedFallback)
        : {}
    await writeProjectSectionNowFor(path, VOICE_STATE_SECTION, mergeVoiceStatePatchesInto(base, patches))
  })
}

/**
 * new-project NP5.5: след ОДНОГО шага журнала в секции `voiceState` — ввод-вывод вокруг чистого
 * правила `voiceStateAfterLifecycleStep` (там же и вся мотивация).
 *
 * СЕКЦИИ НЕТ — НЕТ И РАБОТЫ, и это не оптимизация. Пока проект не высказал своей воли, дамп приходит
 * с собственными значениями файла: новому голосу нечего наследовать, возвращённому нечего терять.
 * Завести секцию здесь значило бы обогнать разовую миграцию `seedProjectVoiceState` и навсегда
 * лишить проект его собственных стартовых значений.
 *
 * ЗАПИСЬ НЕМЕДЛЕННАЯ (не дебаунс) — ровно по доводу `writeVoiceStatePatches` выше: вслед за правкой
 * идёт сохранение файла, а за ним перечитывание дампа, и подмешивает в него секцию СЕРВЕР. Секция,
 * задержавшаяся в очереди, показала бы новый голос со старым приглушением — то есть ровно ту
 * находку, ради которой шаг и заведён.
 */
export function applyVoiceStateLifecycle(
  path: string,
  step: Pick<GTrackUndoStep, 'voices'> | undefined,
  side: LifecycleSide,
): Promise<void> {
  return queued(async () => {
    const stored = await readProjectSectionFor<VoiceStateSection>(path, VOICE_STATE_SECTION)
    if (stored === null || typeof stored !== 'object') return
    const next = voiceStateAfterLifecycleStep(stored, step, side)
    if (next === null) return
    await writeProjectSectionNowFor(path, VOICE_STATE_SECTION, next)
  })
}

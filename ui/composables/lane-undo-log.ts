// GAF3.4 (gnauralcore-audit-fixes, GAF-D7) — ЖУРНАЛ ПРАВОК СЛОЯ ДОРОЖЕК НА СЕРВЕРЕ: синхронизация истории модели
// с цепочкой коммитов, усыновление журнала при открытии файла, глубокая история, ветки и метки.
//
// Состояние — экземпляра: у каждой вкладки свой файл и своя карта позиций. Историю модели ведёт сама модель, отмену,
// возврат и откат — слой: он зовёт sync после каждой правки, reset и pinBase — когда строит модель заново, trim —
// когда подрезает историю. Модуль меняет модель ровно в трёх местах: усыновление при открытии (adoptOnOpen),
// «Применить» старое состояние (checkoutUndoCommit) и слияние ветки (applyUndoBranchMergeFor).
import { getCurrentScope, onScopeDispose, ref, shallowRef, watch, type Ref, type UnwrapRef } from 'vue'

import type { GnauralScheduleData, ProjectUndoLogBranch, ProjectUndoLogChainResponse, ProjectUndoLogCommit, ProjectUndoLogCommitInput, ProjectUndoLogGcPolicy } from '../protocol'

import {
  GTrackModel,
  SCHEDULE_META_FIELDS,
  createGTrackHistory,
  normalizeScheduleData,
  sameScheduleContent,
  scheduleContentSignature,
  trimUndoJournal,
  type DeltaIdMismatchReporter,
  type GTrackPoint,
  type GTrackRebaseReport,
  type GTrackScheduleMeta,
  type GTrackUndoJournal,
  type GTrackUndoStep,
} from './gtrack-model'
import { journalDiag, journalTripwire, resetJournalTripwire } from './journal-diag'
import { takeJournalWipeOnOpen } from './journal-wipe-on-open'
import { journalPositionOf } from './lifecycle-section-stamp'
import { perfLog, perfLogVerbose, perfNow } from './perf-log'
import { isSameProjectPath } from './project-name-rules'
import {
  canMergeBranch,
  planBranchMerge,
  resolveBranchMerge,
  type MergeChoice,
  type PlannedBranchMerge,
} from './undo-branch-merge'
import {
  commitToStep,
  lastReplayReport,
  planExternalChangeAdoption,
  planUndoLogAdoption,
  snapshotSig,
  stepToCommitInput,
  undoLogHasEarlierHistory,
  unloggedWriteKind,
} from './undo-log-adoption'
import { baseSharesPointIdentity, type IdentitySchedule } from './undo-log-sync'
import {
  appendProjectUndoLogNowFor,
  clearProjectUndoLogFor,
  deleteProjectUndoLogBranchFor,
  discardPendingUndoLogFor,
  flushProjectUndoLogFor,
  onProjectGone,
  onUndoLogAppendResult,
  queueProjectUndoLogCommitsFor,
  queueProjectUndoLogRefsFor,
  readProjectShadowFor,
  readProjectUndoLogBranchesFor,
  readProjectUndoLogChainFor,
  writeProjectShadowFor,
} from './use-project'
import { useUndoJournalSettings } from './use-undo-journal-settings'
import { sameVoiceOwnValues, voiceOwnValues, type VoiceOwnValues } from './noise-voice'
import { VOICE_POINT_PARAMS } from './voice-point-params'

/** VL5.1 (undo-versioned-log): a pre-window history row for the panel — a commit older than the
 *  in-memory undo window, living only in the log. Delta rows carry the mapped step (tooltips). */
export interface GTrackDeepUndoRow {
  readonly cid: string
  readonly type: 'delta' | 'snapshot' | 'meta'
  readonly kind: string
  readonly label: string
  readonly atMs: number
  readonly step: GTrackUndoStep | null
}

/** SRW-D2/SRW-D3 (F-0031): пересадка идентификаторов больше не отчитывается успехом вслепую.
 *  Голос, чью раскладку наложить не удалось, — не «частичный успех»: ворота подписи выше уже
 *  доказали, что содержимое ровно то же самое, значит разошлись ЧИТАТЕЛЬ и ПИСАТЕЛЬ тождества, и
 *  дельты журнала адресуют точки, которых в модели нет. Пятнадцать дней это молчало, поэтому счёт
 *  «пересажено X из N» уходит в след ВСЕГДА, когда что-то не сошлось (QA-I19, QA-I37). */
function rebaseTook(aReport: GTrackRebaseReport, aWhere: string): boolean {
  if (!aReport.signatureMatched) return false
  if (aReport.skippedVoices > 0) {
    journalDiag(`${aWhere}: РАСКЛАДКА ТОЖДЕСТВА НЕ СОШЛАСЬ — голоса пропущены`, {
      skippedVoices: aReport.skippedVoices,
      voices: aReport.voices,
      points: `${aReport.rebasedPoints}/${aReport.totalPoints}`,
    })
    return false
  }
  if (aReport.idlessVoices > 0) {
    // Легаси-снимок без идентификаторов: пересаживать нечего, но и отказом это не является —
    // цельноголосые дельты такого журнала работают. Молчать всё равно нельзя.
    journalDiag(`${aWhere}: опора без идентификаторов точек`, {
      idlessVoices: aReport.idlessVoices,
      voices: aReport.voices,
    })
  }
  return true
}

type LiveGTrackModel = UnwrapRef<GTrackModel>

export interface LaneUndoLogDeps {
  readonly filePath: Readonly<Ref<string | null>>
  readonly model: Readonly<Ref<LiveGTrackModel | null>>
  /** Голоса генераторов: в подпись содержимого входят (GT3.7). */
  readonly preparseVoiceIds: () => readonly number[]
  /** Закрыть живую правку поля шагом журнала. */
  readonly settleLiveEdit: () => void
  /** Отдать расписание модели на экран. */
  readonly syncSchedule: () => void
  /** Пересчитать состояние правок; `true` (умолчание) — и дописать новые шаги сюда же (sync). */
  readonly refreshEditState: (aPersistJournal?: boolean) => void
  /** Прикидка на временных моделях: её отказ — не жест пользователя (F-0019). */
  readonly withReplayProbe: <T>(aRun: () => T) => T
  readonly reportDeltaIdMismatch: DeltaIdMismatchReporter
}

export function createLaneUndoLog(aDeps: LaneUndoLogDeps) {
  const { filePath, model, settleLiveEdit, syncSchedule, refreshEditState, withReplayProbe, reportDeltaIdMismatch } = aDeps

  // UG4.1 (req 5) + VL-D6: the bounds come from the settings dialog; the default is «хранить
  // всегда». Since VL4.2 the same numbers are forwarded to the SERVER as the undo-log GC policy
  // (the log is unbounded otherwise), while
  // computePersistedJournal below keeps approximating what that GC would trim, so the panel's
  // doomed-row marking retains its meaning. «Очищать при закрытии проекта» = the log is wiped
  // on restore and never appended to: history lives only in memory for the session.
  const { settings: undoJournalSettings } = useUndoJournalSettings()
  const EMPTY_JOURNAL: GTrackUndoJournal = { version: 3, currentSig: '', cursor: 0, steps: [] }

  /** What the CURRENT settings would let survive on disk — the single source of truth shared by the
   *  actual write and the panel's doomed-row marking (UG4.1b, req 13). */
  function computePersistedJournal(): GTrackUndoJournal | null {
    const m = model.value
    if (m === null) return null
    const s = undoJournalSettings.value
    if (s.clearOnClose) return EMPTY_JOURNAL
    return trimUndoJournal(m.exportUndoJournal(s.maxSteps > 0 ? s.maxSteps : Number.MAX_SAFE_INTEGER), {
      maxAgeMs: s.maxAgeDays > 0 ? s.maxAgeDays * 24 * 60 * 60 * 1000 : undefined,
      maxBytes: s.maxSizeKb > 0 ? s.maxSizeKb * 1024 : undefined,
      nowMs: Date.now(),
    })
  }

  // UG4.1b (req 13): ids of the steps that WILL survive closing the file under the current
  // settings. The panel marks everything else as doomed (amber stripe + divider).
  const persistedUndoStepIds = shallowRef<ReadonlySet<string>>(new Set())
  function refreshPersisted(): void {
    persistedUndoStepIds.value = new Set((computePersistedJournal()?.steps ?? []).map((st) => st.id))
  }

  // --- undo-log sync (undo-versioned-log VL4.2) -----------------------------------------------
  // The append-only commit log replaces the whole-journal v3 write. undoLogPositions maps
  // history POSITIONS (0..steps.length) to the topmost server-chain cid of that state: a delta
  // advances a position, a snapshot/meta re-labels the current one. The map is what gives every
  // new delta its parent and every cursor its head ref.
  /** The reactive ref unwraps the class structurally (private members drop out of the proxy
   *  type) — the sync engine is typed against the public surface it actually touches. */
  type UndoLogModelView = Pick<
    GTrackModel,
    'historyCursor' | 'historySteps' | 'currentSignature' | 'savedSignature' | 'schedule' | 'adoptUndoJournal' | 'toScheduleWithIds'
  >

  let undoLogPositions: (string | null)[] = [null]
  let undoLogMainTip: string | null = null // server refs.main as of the last sync point
  let undoLogLastSentHead: string | null = null
  let undoLogDeltasSinceSnapshot = 0
  let undoLogReady = false // adoption/migration finished for the current file
  // OB3.4: a fork cut synced positions — the abandoned tail becomes a listed branch once the
  // next append moves main past it; the flag tells the append handler to refresh the list then.
  let undoLogForkPending = false
  // BM1.3 (BM-D2): the SAVED state annotated with the model's point ids — the baseline snapshot
  // payload, so a future adoption rebases onto the same id space the deltas reference.
  let undoLogBaseScheduleWithIds: GnauralScheduleData | null = null
  let lastBuiltScheduleData: GnauralScheduleData | null = null
  const UNDO_LOG_SNAPSHOT_EVERY = 50 // VL-D5: an anchor snapshot every K deltas without a save

  function undoLogGcPolicy(): ProjectUndoLogGcPolicy | undefined {
    const s = undoJournalSettings.value
    const policy: { maxCommits?: number; maxAgeMs?: number; maxBytes?: number } = {}
    if (s.maxSteps > 0) policy.maxCommits = s.maxSteps
    if (s.maxAgeDays > 0) policy.maxAgeMs = s.maxAgeDays * 24 * 60 * 60 * 1000
    if (s.maxSizeKb > 0) policy.maxBytes = s.maxSizeKb * 1024
    return Object.keys(policy).length > 0 ? policy : undefined
  }

  /**
   * JF7.2 (owner, 2026-08-02: «Я удалил проект wakeup через диалог в настройках и открыл wakeup
   * снова. Откуда взялись данные для панели "Отменённые ветки (12)"?»): the project — and with it
   * the whole server log — can vanish under a running client. Nothing told us: the file did not
   * change, so the model is not rebuilt and restoreFromProject never re-runs, leaving the branch
   * list, deep rows, tags and the position map describing a log that no longer exists.
   *
   * This drops every piece of state that MIRRORS the server log, keeping the model and its
   * in-memory history: the next edit re-bootstraps the log from a fresh baseline.
   */
  function forgetServerState(): void {
    const key = filePath.value
    if (key !== null) discardPendingUndoLogFor(key)
    forgetLog()
    undoLogForkPending = false
    refreshEditState(false)
  }

  /** Новая модель (другой файл, принятая внешняя версия): журнал ждёт усыновления (adoptOnOpen). */
  function reset(aData: GnauralScheduleData | null): void {
    forgetLog()
    undoLogForkPending = false
    undoLogReady = false
    undoLogBaseScheduleWithIds = null
    lastBuiltScheduleData = aData
  }

  /** Расписание, стоящее за моделью: запасная база, когда размеченной номерами точек нет. */
  function noteDump(aData: GnauralScheduleData): void {
    lastBuiltScheduleData = aData
  }
  /** BM1.3: сохранённое состояние с номерами точек модели — основа, от которой пойдут следующие дельты. */
  function pinBase(aModel: Pick<GTrackModel, 'toScheduleWithIds'> | null): void {
    undoLogBaseScheduleWithIds = aModel === null ? null : aModel.toScheduleWithIds()
  }

  /** Позиции больше ни на что на сервере не указывают: следующая правка укоренит журнал заново. */
  function forgetPositions(): void {
    undoLogPositions = [null]
    undoLogMainTip = null
    undoLogLastSentHead = null
    undoLogDeltasSinceSnapshot = 0
  }
  /** …и всё показанное из журнала сервера — глубокая история, метки, ветки — тоже. */
  function forgetLog(): void {
    forgetPositions()
    deepUndoRows.value = []
    deepUndoHasMore.value = false
    deepUndoLoaded.value = false
    deepUndoHasEarlier.value = false // JF7.1: nothing is left below the window either
    deepUndoNextFrom = null
    undoTags.value = {}
    undoBranches.value = []
    undoBranchesLoaded.value = false
    undoBranchRowsByTip.value = new Map()
  }

  /** Историю сессии подрезали (clearHistory модели) — карта позиций и журнал сервера следуют за ней. */
  function trim(aMode: 'all' | 'before' | 'redo-tail', aCursorPos: number): void {
    // VL4.2: keep the position map aligned with the trimmed window. 'all' also clears the
    // SERVER log (req 7 «целиком») — the next edit re-roots it with a baseline snapshot;
    // 'before' re-bases position 0, 'redo-tail' shrinks inside the sync prefix-truncation.
    if (aMode === 'all') {
      const key = filePath.value
      forgetLog()
      if (key !== null) {
        discardPendingUndoLogFor(key)
        void clearProjectUndoLogFor(key)
      }
    } else if (aMode === 'before') {
      undoLogPositions = [undoLogPositions[Math.min(aCursorPos, undoLogPositions.length - 1)] ?? null]
    }
  }

  /** Queue a snapshot commit of the given state at the model's CURRENT cursor position.
   *  flush: snapshots skip the debounce — they must not sit in a queue the keepalive unload
   *  flush would refuse to carry (VL4.1). */
  function queueUndoLogSnapshot(m: UndoLogModelView, sig: string, schedule: unknown): void {
    const key = filePath.value
    // ET3.2 (ET-D22): журнал пишется и при «очищать при закрытии» — стирает его закрытие вкладки и выход.
    if (key === null || !undoLogReady) return
    const position = m.historyCursor
    const parent = undoLogPositions[position] ?? null
    if (parent === null && undoLogPositions.some((cid) => cid !== null && cid !== undefined)) {
      return // an unsynced hole below this position — cannot chain, skip the anchor
    }
    const cid = `s${Date.now().toString(36)}-${position}`
    const commit: ProjectUndoLogCommitInput = {
      cid,
      parent: parent ?? undoLogMainTip,
      type: 'snapshot',
      atMs: Date.now(),
      payload: { sig, schedule },
    }
    undoLogPositions[position] = cid
    undoLogDeltasSinceSnapshot = 0
    undoLogLastSentHead = cid

    if (position >= m.historySteps.length) {
      // Cursor at the line tip: the snapshot EXTENDS the line — main advances with it (queue).
      queueProjectUndoLogCommitsFor(key, [commit], { gc: undoLogGcPolicy(), flush: true })
      queueProjectUndoLogRefsFor(key, { head: cid })
      return
    }

    // VL5.2 round 2 (owner: «записи журнала должны жить, пока я не почищу их сам»): a save at a
    // MID-history position must NOT hijack main off the line tip — otherwise the redo tail above
    // the cursor becomes an unreachable orphan after a restart. The snapshot hangs off its
    // position as a SIDE commit (advanceMain: false), the head ref marks it, and adoption finds
    // it through the head chain. Pending deltas are drained first so the parent exists.
    void (async () => {
      await flushProjectUndoLogFor(key)
      const result = await appendProjectUndoLogNowFor(key, [commit], { advanceMain: false })
      if (result === null || result.rejectedFrom !== null) {
        console.warn('[undo-log] mid-history save snapshot append failed — adoption after restart may miss the redo tail')
        return
      }
      queueProjectUndoLogRefsFor(key, { head: cid })
    })()
  }

  /** The refreshEditState hook: diff the history against the synced position map, queue the new
   *  deltas (their cids ARE the step ids — server-side idempotency absorbs any re-send), keep
   *  the head ref on the cursor, and drop an anchor snapshot every K deltas (VL-D5). A truncated
   *  redo tail just shortens the map — its commits stay in the log as an orphan branch (VL-D2). */
  function sync(m: UndoLogModelView, prevSteps: readonly GTrackUndoStep[]): void {
    const key = filePath.value
    // ET3.2 (ET-D22): журнал пишется и при «очищать при закрытии» — стирает его закрытие вкладки и выход.
    if (key === null || !undoLogReady) return
    const perfStart = perfNow()

    const steps = m.historySteps
    let prefix = 0
    while (prefix < prevSteps.length && prefix < steps.length && prevSteps[prefix]!.id === steps[prefix]!.id) prefix += 1
    if (undoLogPositions.length > prefix + 1) {
      undoLogForkPending = true // synced commits above the fork are about to become a branch
    }
    undoLogPositions.length = Math.min(undoLogPositions.length, prefix + 1)

    const batch: ProjectUndoLogCommitInput[] = []
    if (steps.length > prefix) {
      if (undoLogPositions[prefix] === null || undoLogPositions[prefix] === undefined) {
        const allEmpty = undoLogPositions.every((cid) => cid === null || cid === undefined)
        if (!allEmpty) {
          console.warn('[undo-diag] undo-log sync skipped: unsynced position below the new step (graft boundary)')
          return
        }
        // F-0013 (владелец, 2026-08-10: «удалить проект … журнал пуст»): пустая карта позиций при
        // НЕПУСТОЙ истории означает, что лог под нами исчез или был сброшен (проект удалён из
        // настроек, сервер отверг цепочку с unknown-parent). Раньше здесь стоял тот же warn и
        // выход — журнал переставал писаться до перезагрузки, молча. Переукореняемся с НУЛЯ:
        // базовый снимок плюс ВСЕ шаги сессии. Коммиты идемпотентны по cid (их cid — id шагов),
        // поэтому повторная отправка безопасна.
        if (prefix !== 0) {
          journalDiag('undo-log: позиции потеряны — переукореняю журнал целиком', { steps: steps.length, prefix })
          prefix = 0
        }
        // Baseline (VL-D5): the first delta of an empty/foreign log chains onto a snapshot of
        // the LOADED file state, which itself chains onto the server main tip (or roots).
        // BM1.3: the id-annotated twin is preferred — the deltas above reference those ids.
        // JF7.1: the sig is computed FROM the payload (snapshotSig readers match it against file
        // content) — m.savedSignature described the SAVED state, which equals the payload only in
        // the fresh-open case; after the below-window prune the payload is position 0's state.
        const baseCid = `s${Date.now().toString(36)}-base`
        let baseSchedule = undoLogBaseScheduleWithIds ?? lastBuiltScheduleData
        // F-0019: последний рубеж перед диском. Корень в ЧУЖОМ пространстве идентификаторов — это
        // мёртвый журнал, и узнаётся это только на следующем запуске, сутки спустя. Причину (тень
        // пересаживает id уже после того, как buildModel снял базу) чинит место выше; здесь стоит
        // сторож на случай любого другого пути, который забудет пере-приколоть базу.
        //
        // Что делаем, когда поймали: укореняем журнал ЖИВЫМ состоянием — снимок описывает позицию
        // «сейчас», шаги этой сессии в лог не попадают (в памяти они остаются, отмена работает).
        // Потерять начало сессии — плохо; отдать журнал целиком, как сейчас, — хуже.
        let rootAtPosition = 0
        const liveWithIds = m.toScheduleWithIds()
        if (!baseSharesPointIdentity(baseSchedule as IdentitySchedule | null, liveWithIds)) {
          journalDiag('*** КОРЕНЬ ЖУРНАЛА В ЧУЖОМ ПРОСТРАНСТВЕ ID — укореняю по живому состоянию ***', {
            steps: steps.length,
            prefix,
            dropped: steps.length - prefix,
          })
          console.warn('[undo-diag] root snapshot rejected: foreign point-id space (F-0019) — rooting the log at the live state')
          baseSchedule = liveWithIds
          rootAtPosition = steps.length
          prefix = steps.length
        }
        batch.push({
          cid: baseCid,
          parent: undoLogMainTip,
          type: 'snapshot',
          atMs: Date.now(),
          payload: {
            sig: baseSchedule === null ? m.savedSignature : scheduleContentSignature(baseSchedule as GnauralScheduleData, aDeps.preparseVoiceIds()),
            schedule: baseSchedule,
          },
        })
        undoLogPositions[rootAtPosition] = baseCid
      }
      for (let i = prefix; i < steps.length; i += 1) {
        const step = steps[i]!
        batch.push(stepToCommitInput(step, undoLogPositions[i]!))
        undoLogPositions[i + 1] = step.id
      }
      undoLogDeltasSinceSnapshot += steps.length - prefix
    }
    if (batch.length > 0) {
      // JF7.5: what the journal is asked to persist for this edit — the client half of the pair the
      // server logs on arrival.
      journalDiag('journal queue', {
        commits: batch.length,
        kinds: batch.map((c) => c.type[0]).join(''),
        first: batch[0]!.cid,
        parent: String(batch[0]!.parent),
        prefix,
        steps: steps.length,
      })
      // JPI7.1: head едет ВМЕСТЕ с пакетом. Отдельной очередью со своим дебаунсом он терялся —
      // измерено: клиент посчитал head=<новая вершина>, коммит записался, а PUT со ссылкой до
      // сервера не дошёл вовсе, и после перезапуска курсор оказывался на шаг позади.
      queueProjectUndoLogCommitsFor(key, batch, {
        gc: undoLogGcPolicy(),
        ...(undoLogPositions[m.historyCursor] === undefined || undoLogPositions[m.historyCursor] === null
          ? {}
          : { head: undoLogPositions[m.historyCursor]! }),
      })
      const withBatch = undoLogPositions[m.historyCursor] ?? null
      if (withBatch !== null) undoLogLastSentHead = withBatch
    }

    if (undoLogDeltasSinceSnapshot >= UNDO_LOG_SNAPSHOT_EVERY) {
      queueUndoLogSnapshot(m, m.currentSignature, m.toScheduleWithIds()) // BM1.3: anchors carry ids
    }

    // JPI7.1: head — это позиция КУРСОРА в серверном журнале, и именно из неё после перезапуска
    // берётся, сколько шагов считать применёнными. Если positions[cursor] пуст, ссылка НЕ
    // обновляется вовсе и на сервере остаётся прежняя — то есть курсор после рестарта окажется не
    // там, где был. Логируем и обновление, и пропуск: у владельца head застрял на базовом снимке
    // при main, ушедшем на 27 коммитов вперёд.
    const head = undoLogPositions[m.historyCursor] ?? null
    if (head !== null && head !== undoLogLastSentHead) {
      undoLogLastSentHead = head
      queueProjectUndoLogRefsFor(key, { head })
      journalDiag('refs head', { head, cursor: m.historyCursor, steps: m.historySteps.length })
    } else if (head === null) {
      journalDiag('refs head SKIPPED — позиция курсора не синхронизирована', {
        cursor: m.historyCursor,
        steps: m.historySteps.length,
        positions: undoLogPositions.length,
        lastSent: String(undoLogLastSentHead),
      })
    }
    perfLogVerbose('syncUndoLog', perfStart, { queued: batch.length })
  }

  // --- deep history + checkout + tags (VL5.1) -------------------------------------------------
  // The panel's in-memory window covers the adopted steps; everything OLDER lives only in the
  // log. Deep rows page down the parent chain from position 0; «Применить» on one reconstructs
  // that state (snapshot anchor + redo of the deltas above it) and applies it as ONE normal
  // 'checkout' edit — the rollback itself lands in the history and is undoable.
  const deepUndoRows = shallowRef<readonly GTrackDeepUndoRow[]>([])
  const deepUndoHasMore = ref(false)
  const deepUndoLoaded = ref(false)
  const deepUndoLoading = ref(false)
  // undo-journal-earlier-history-gate EH-D1 (owner 2026-07-24, «зачем "Ранняя история…", если клик
  // её прячет»): whether the log holds any commit OLDER than the adopted window — i.e. whether the
  // «Ранняя история…» pager has anything to fetch. Set from the oldest fetched commit's parent at
  // adoption (parent === null = the window starts at the log root / a GC graft root, nothing older);
  // false until then. undoLogPositions[0] cannot answer this: adoption overwrites it with position
  // 0's own snapshot cid, so it is non-null even for a root-anchored window (EH-D1).
  const deepUndoHasEarlier = ref(false)
  let deepUndoNextFrom: string | null = null
  const undoTags = shallowRef<Readonly<Record<string, string>>>({})
  const DEEP_UNDO_PAGE = 50

  function deepRowOfCommit(commit: ProjectUndoLogCommit): GTrackDeepUndoRow {
    if (commit.type === 'delta') {
      const step = commitToStep(commit)
      if (step !== null) {
        return { cid: commit.cid, type: 'delta', kind: step.kind, label: step.label, atMs: commit.atMs, step }
      }
    }
    return {
      cid: commit.cid,
      type: commit.type === 'snapshot' ? 'snapshot' : 'meta',
      kind: commit.type,
      label: '',
      atMs: commit.atMs,
      step: null,
    }
  }

  // undo-orphan-branches (OB-D1/OB-D5): the abandoned branches — flat tip summaries plus lazily
  // fetched per-branch chains (the ordinary chain GET from=tip&limit=commits, OB-D5). Selection
  // and «Применить» reuse the deep-row checkout path unchanged (OB-D2).
  const undoBranches = shallowRef<readonly ProjectUndoLogBranch[]>([])
  const undoBranchesLoaded = ref(false)
  const undoBranchesLoading = ref(false)
  const undoBranchRowsByTip = shallowRef<ReadonlyMap<string, readonly GTrackDeepUndoRow[]>>(new Map())

  async function loadUndoBranches(): Promise<void> {
    const key = filePath.value
    if (key === null || !undoLogReady || undoBranchesLoading.value) return
    const perfStart = perfNow()
    undoBranchesLoading.value = true
    try {
      const branches = await readProjectUndoLogBranchesFor(key)
      if (key !== filePath.value) return
      // JF7.2 (owner: «в журнале несколько пустых веток»): a branch made only of anchor snapshots
      // has nothing to show — snapshots are storage machinery and never become rows (JF1.4 round
      // 5), so listing such a tip offers an expander that opens empty. The server already counts
      // them, so the filter costs nothing and the «Отменённые ветки (N)» badge becomes honest.
      undoBranches.value = (branches ?? []).filter((b) => b.commits - b.snapshots > 0)
      undoBranchesLoaded.value = true
      undoBranchRowsByTip.value = new Map()
      perfLog('loadUndoBranches', perfStart, { branches: undoBranches.value.length })
    } finally {
      undoBranchesLoading.value = false
    }
  }

  async function loadUndoBranchSteps(tip: string): Promise<void> {
    const key = filePath.value
    const branch = undoBranches.value.find((aBranch) => aBranch.tip === tip)
    if (key === null || branch === undefined || undoBranchRowsByTip.value.has(tip)) return
    const chain = await readProjectUndoLogChainFor(key, { from: tip, limit: branch.commits })
    if (chain === null || key !== filePath.value) return
    const next = new Map(undoBranchRowsByTip.value)
    // JF1.4 round 5 (owner: «какой в них смысл для пользователя?»): anchor snapshots are storage
    // machinery — a snapshot sits at the SAME position as its neighbouring delta, so checking out
    // either gives the identical state. They stay in the log (checkout/adoption read them) but are
    // not events and are not shown.
    next.set(tip, chain.commits.filter((c) => c.type !== 'snapshot').map(deepRowOfCommit))
    undoBranchRowsByTip.value = next
  }

  /** OB-D3: delete the tip's exclusive suffix; 'tagged' surfaces the 409-protection distinctly. */
  async function deleteUndoBranch(tip: string): Promise<'ok' | 'tagged' | 'failed'> {
    const key = filePath.value
    if (key === null) return 'failed'
    const result = await deleteProjectUndoLogBranchFor(key, tip)
    if (result === null) return 'failed'
    if ('error' in result) return result.error.includes('tagged') ? 'tagged' : 'failed'
    undoBranchesLoaded.value = false
    await loadUndoBranches()
    return 'ok'
  }

  /** Fetch the next page of pre-window history (newest-first pages appended at the end). */
  async function loadDeepUndoHistory(): Promise<void> {
    const key = filePath.value
    if (key === null || !undoLogReady || deepUndoLoading.value) return
    const firstLoad = !deepUndoLoaded.value
    const from = firstLoad ? undoLogPositions[0] : deepUndoNextFrom
    if (from === null || from === undefined) {
      deepUndoLoaded.value = true
      deepUndoHasMore.value = false
      return
    }
    deepUndoLoading.value = true
    try {
      const chain = await readProjectUndoLogChainFor(key, { from, limit: DEEP_UNDO_PAGE + 1 })
      if (chain === null || key !== filePath.value) return
      // The first page starts AT position 0's own commit — drop it, the «initial» row covers it.
      const commits = firstLoad ? chain.commits.slice(1) : chain.commits
      const last = commits[commits.length - 1] ?? (firstLoad ? chain.commits[0] : undefined)
      deepUndoNextFrom = last === undefined ? null : last.parent
      // JF1.4 round 5: snapshots are hidden from the view (same state as the neighbouring delta),
      // but the pagination above walks the UNfiltered chain — a snapshot-heavy page must not stall.
      deepUndoRows.value = [...deepUndoRows.value, ...commits.filter((c) => c.type !== 'snapshot').map(deepRowOfCommit)]
      deepUndoHasMore.value = deepUndoNextFrom !== null
      deepUndoLoaded.value = true
    } finally {
      deepUndoLoading.value = false
    }
  }

  /** BM2.2: rebuild the schedule state AT a log commit (snapshot anchor + redo of the deltas
   *  above it) — the shared reconstruction behind checkout (VL5.1) and merge (BM-D5). */
  async function reconstructLogStateAt(key: string, cid: string): Promise<GTrackModel | 'no-snapshot' | 'failed'> {
    const chain = await readProjectUndoLogChainFor(key, { from: cid, untilType: 'snapshot', limit: 300 })
    if (chain === null || key !== filePath.value) return 'failed'
    const anchor = chain.commits[chain.commits.length - 1]
    const anchorSig = anchor === undefined ? null : snapshotSig(anchor)
    if (anchor === undefined || anchorSig === null) return 'no-snapshot'

    let temp: GTrackModel
    try {
      const payload = anchor.payload as { schedule?: unknown }
      // BM1.3: old periodic snapshots stored the editable (points) shape — normalize both forms.
      const schedule = normalizeScheduleData(payload.schedule)
      if (schedule === null) return 'failed'
      temp = new GTrackModel(schedule, [], createGTrackHistory())
      temp.deltaIdMismatchReporter = reportDeltaIdMismatch // ET2.2: реконструкция по жесту — флаг этого слоя
    } catch {
      return 'failed'
    }
    if (temp.currentSignature !== anchorSig) return 'failed' // foreign snapshot payload

    const deltas = [...chain.commits].reverse().filter((c) => c.type === 'delta')
    const steps: GTrackUndoStep[] = []
    for (const c of deltas) {
      const step = commitToStep(c)
      if (step === null) return 'failed'
      steps.push(step)
    }
    if (steps.length > 0) {
      if (!temp.adoptUndoJournal({ version: 3, currentSig: temp.currentSignature, cursor: 0, steps })) return 'failed'
      while (temp.canRedo) {
        if (!temp.redo()) return 'failed'
      }
    }
    return temp
  }

  /** Id-free content projection — live and reconstructed states may differ only in point ids. */
  function pointsContent(points: readonly GTrackPoint[]): string {
    return JSON.stringify(points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR, ...VOICE_POINT_PARAMS.map((param) => p[param.key] ?? null)]))
  }

  /** Reconstruct the state of `cid` (snapshot anchor + redo) and apply it as a checkout edit. */
  async function checkoutUndoCommit(cid: string): Promise<'ok' | 'no-snapshot' | 'mismatch' | 'failed'> {
    settleLiveEdit()
    const key = filePath.value
    const live = model.value
    if (key === null || live === null || !undoLogReady || live.inTransaction) return 'failed'

    const temp = await reconstructLogStateAt(key, cid)
    if (key !== filePath.value || live !== model.value) return 'failed'
    if (temp === 'no-snapshot' || temp === 'failed') return temp

    // Voice-composition gate (UC-D6: voices are never added/removed by edits) + preparse locks.
    const targetVoices = new Map(temp.schedule.voices.map((v) => [v.id, v]))
    if (live.schedule.voices.length !== targetVoices.size) return 'mismatch'
    const changed: Array<{ id: number; points: GTrackPoint[]; own: VoiceOwnValues }> = []
    for (const liveVoice of live.schedule.voices) {
      const targetVoice = targetVoices.get(liveVoice.id)
      if (targetVoice === undefined) return 'mismatch'
      if (pointsContent(liveVoice.points) !== pointsContent(targetVoice.points) || !sameVoiceOwnValues(liveVoice, targetVoice)) {
        if (!live.isVoiceEditable(liveVoice.id)) return 'mismatch'
        changed.push({ id: liveVoice.id, points: [...targetVoice.points], own: voiceOwnValues(targetVoice) })
      }
    }
    if (changed.length === 0) return 'ok'

    // F-0003: a checkout REPLACES whole voices with a state rebuilt from the server log (snapshot +
    // redo of the deltas above it). If that reconstruction ever yields a voice holding two states at
    // once, this is the line that installs it into the live model — so record the sizes going in.
    journalDiag('checkout apply', {
      cid,
      voices: changed.length,
      sizes: changed.map((c) => `${c.id}:${c.points.length}`).join(','),
      liveSizes: live.schedule.voices.map((v) => `${v.id}:${v.points.length}`).join(','),
    })
    live.edit(() => {
      for (const c of changed) {
        live.replaceVoicePoints(c.id, c.points)
        live.setVoiceOwnValues(c.id, c.own)
      }
    }, 'checkout')
    syncSchedule()
    refreshEditState() // the normal diff queues the checkout delta into the log
    journalTripwire(live.schedule, `checkoutUndoCommit(${cid})`)
    return 'ok'
  }

  /** BM2.2 (BM-D5/M5): reconstruct base (fork parent) + theirs (branch tip) and compute the pure
   *  three-way plan. The caller shows the conflict dialog when plan.conflicts is non-empty. */
  async function planUndoBranchMergeFor(tip: string): Promise<PlannedBranchMerge | 'no-base' | 'failed'> {
    settleLiveEdit()
    const key = filePath.value
    const live = model.value
    if (key === null || live === null || !undoLogReady || live.inTransaction) return 'failed'
    const branch = undoBranches.value.find((b) => b.tip === tip)
    if (branch === undefined) return 'failed'
    if (canMergeBranch(branch) === 'no-base') return 'no-base'

    const baseState = await reconstructLogStateAt(key, branch.forkParent!)
    if (key !== filePath.value || live !== model.value) return 'failed'
    if (baseState === 'no-snapshot') return 'no-base' // M5: no anchor below the fork
    if (baseState === 'failed') return 'failed'
    const theirsState = await reconstructLogStateAt(key, tip)
    if (key !== filePath.value || live !== model.value) return 'failed'
    if (theirsState === 'no-snapshot') return 'no-base'
    if (theirsState === 'failed') return 'failed'

    return {
      tip,
      plan: planBranchMerge(baseState.schedule, live.schedule, theirsState.schedule),
      oursSig: live.currentSignature,
    }
  }

  /** BM2.2 (M3): apply the resolved merge as ONE kind='merge' transaction — undoable by Ctrl-Z,
   *  the branch itself stays untouched (append-only log). */
  function applyUndoBranchMergeFor(
    planned: PlannedBranchMerge,
    choices: ReadonlyMap<string, MergeChoice>,
  ): { applied: number } | 'stale' | 'nothing' | 'failed' {
    settleLiveEdit()
    const live = model.value
    if (live === null || live.inTransaction) return 'failed'
    if (!sameScheduleContent(live.currentSignature, planned.oursSig)) return 'stale' // VCH-D2: a recolour is not a move
    const resolved = resolveBranchMerge(live.schedule, planned.plan, choices)
    if (resolved.length === 0) return 'nothing'
    // F-0003: the merge is the one path that legitimately combines TWO states of a voice. It sorts
    // its output, so it cannot produce the unsorted concatenation on its own — but a point set that
    // arrives here already doubled would be installed verbatim, so log the sizes on both sides.
    journalDiag('branch merge apply', {
      tip: planned.tip,
      voices: resolved.length,
      sizes: resolved.map((v) => `${v.voiceId}:${v.points.length}`).join(','),
      liveSizes: live.schedule.voices.map((v) => `${v.id}:${v.points.length}`).join(','),
    })
    try {
      live.edit(() => {
        for (const v of resolved) live.replaceVoicePoints(v.voiceId, v.points)
      }, 'merge')
    } catch (error) {
      console.warn('[undo-log] branch merge failed:', error instanceof Error ? error.message : error)
      return 'failed'
    }
    syncSchedule()
    refreshEditState() // the normal diff queues the merge commit into the log
    journalTripwire(live.schedule, `applyUndoBranchMergeFor(${planned.tip})`)
    return { applied: resolved.length }
  }

  /** VL-D9: tags are named refs; a tagged commit (and its chain) survives GC. */
  function setUndoTag(name: string, cid: string): void {
    const key = filePath.value
    const trimmed = name.trim()
    if (key === null || trimmed === '' || trimmed.length > 64) return
    undoTags.value = { ...undoTags.value, [trimmed]: cid }
    queueProjectUndoLogRefsFor(key, { tags: { [trimmed]: cid } })
  }

  function deleteUndoTag(name: string): void {
    const key = filePath.value
    if (key === null) return
    const next: Record<string, string> = { ...undoTags.value }
    delete next[name]
    undoTags.value = next
    queueProjectUndoLogRefsFor(key, { tags: { [name]: null } })
  }

  /** The server-chain cid of a history position (0 = initial); null while unsynced. */
  function undoLogCidAt(position: number): string | null {
    return undoLogPositions[position] ?? null
  }
  /** QF2: позиция истории, названная пометкой секции; -1 — такой в окне нет. */
  function positionOf(aJournalAt: string, aSteps: readonly GTrackUndoStep[]): number {
    return journalPositionOf(aJournalAt, undoLogPositions, aSteps)
  }

  // A cut batch (409) means the chain diverged under us (another tab): drop the queue and
  // re-anchor on the server main tip — the next baseline/save snapshot re-roots cleanly.
  // F-0013 (владелец, 2026-08-10): проект удалили под нами («Удалить проект» в настройках, чистка
  // папки снаружи). Его id мёртв, наши позиции указывают на коммиты, которых больше нет. Забываем
  // позиции и ПЕРЕОТПРАВЛЯЕМ журнал сессии целиком: prevSteps=[] заставляет sync начать с
  // нуля — базовый снимок и все шаги. Без этого сессия дописывалась бы в никуда и после
  // перезапуска панель была бы пуста (ровно то, что владелец увидел).
  // ET2.2: событие чужого файла (другой вкладки, ушедшего файла) этого слоя не касается.
  const ownsEventPath = (aPath: string | null): boolean => isSameProjectPath(aPath, filePath.value)
  const offProjectGone = onProjectGone((_aProjectId, aPath) => {
    if (!ownsEventPath(aPath)) return
    journalDiag('undo-log: проект исчез — переукореняю журнал сессии', {})
    forgetPositions()
    const m = model.value
    if (m !== null && undoLogReady) sync(m, [])
  })

  const offUndoLogAppendResult = onUndoLogAppendResult((_projectId, aPath, result) => {
    if (!ownsEventPath(aPath)) return
    if (result.rejectedFrom === null) {
      // OB3.4 (req 5): the fork's abandoned tail is a branch only once main moved past it — the
      // first CONFIRMED append after a fork invalidates the list, and the panel (bottom section
      // open or the inline toggle on) refetches it live.
      if (undoLogForkPending) {
        undoLogForkPending = false
        undoBranchesLoaded.value = false
        // BM1.5 (req 6): refresh immediately — the presence icon must turn on even with the
        // branches UI closed.
        void loadUndoBranches()
      }
      return
    }
    console.warn(`[undo-log] append rejected at ${result.rejectedFrom} for ${String(filePath.value)} (chain diverged?) — pending discarded, main tip re-synced`)
    const key = filePath.value
    if (key !== null) discardPendingUndoLogFor(key)
    undoLogMainTip = result.refs.main
    // F-0013: сервер отверг цепочку и говорит, что лога БОЛЬШЕ НЕТ (main пуст) — значит наши
    // позиции указывают на коммиты, которых не существует. Забываем их: следующая правка
    // переукоренит журнал целиком (см. sync). Без этого клиент до перезагрузки молча
    // упирался бы в те же мёртвые cid, и сессия осталась бы без журнала на диске.
    if (result.refs.main === null) {
      journalDiag('undo-log: сервер сообщил о пустом логе — позиции забыты, журнал переукоренится', {})
      forgetPositions()
    }
  })
  if (getCurrentScope() !== undefined) {
    onScopeDispose(() => {
      offProjectGone()
      offUndoLogAppendResult()
    })
  }

  // UG4.1b + VL-D6: a settings change refreshes the doomed marking immediately and hands the
  // new GC policy to the server (an empty append runs GC only when the policy is violated);
  // clearOnClose ON wipes the server log, OFF re-roots on the next edit.
  watch(undoJournalSettings, (next) => {
    refreshPersisted()
    const key = filePath.value
    if (key === null) return
    // ET3.2 (ET-D22): включение «очищать при закрытии» журнал сейчас не стирает — сотрут его закрытие
    // вкладки или выход; до тех пор он пишется, как без настройки.
    if (!next.clearOnClose && undoLogReady) {
      queueProjectUndoLogCommitsFor(key, [], { gc: undoLogGcPolicy(), flush: true })
    }
  })

  /**
   * JF7.11 (owner, 2026-08-03: «Разве изменения из XML не читаются, как журналируемые действия?»).
   * They are now. The file opened with content the chain never produced — someone edited the XML
   * outside the program — so the difference between the state the log left off at and the file is
   * recorded as ONE step «Правка вне программы», silently (owner's choice: the same silence with
   * which an outside edit is picked up while the editor is open). The history continues, the file is
   * NOT rewritten (it already holds this state), and the step can be undone like any other.
   *
   * Returns the steps already on the server (hand them to the sync as `prevSteps`, so only the new
   * one is appended), or null when the change cannot be expressed as a step — then the caller keeps
   * the old behaviour and detaches.
   */
  type ExternalChangeModelView = Pick<
    GTrackModel,
    'schedule' | 'currentSignature' | 'rebasePointIdsDetailed' | 'adoptUndoJournal' | 'toScheduleWithIds'
  >

  /**
   * F-0024 (владелец 2026-08-20, после воспроизведения): вид шага — ПАРАМЕТР, потому что «файл не на
   * цепочке» бывает двух происхождений, и различает их тень. Чужие байты — «Правка вне программы»
   * (JF7.11). Наши собственные — журнал отстал от файла, и звать это правкой снаружи значит врать
   * владельцу про причину. См. развилку ниже по коду.
   */
  function adoptExternalChange(
    m: ExternalChangeModelView,
    undoChain: ProjectUndoLogChainResponse,
    kind: 'external' | 'unlogged-write' = 'external',
  ): readonly GTrackUndoStep[] | null {
    // F-0021: вместе с точками отдаём и свойства расписания файла — иначе внешняя подмена, тронувшая
    // `<loops>` (копия из бэкапа), не проходит ворота и уносит журнал целиком.
    const fileMeta: Partial<GTrackScheduleMeta> = {}
    for (const key of SCHEDULE_META_FIELDS) {
      (fileMeta as Record<string, unknown>)[key] = m.schedule[key]
    }
    const ext = planExternalChangeAdoption(
      undoChain.commits, m.schedule.voices, m.currentSignature, undoChain.refs.head, kind, fileMeta,
    )
    if (ext === null) return null
    // The state carries the LOG's ids and the FILE's content (gate-verified equal), so this rebase
    // passes its content gate and puts the model into the log's id space — JF7.8's lesson.
    if (!rebaseTook(m.rebasePointIdsDetailed(ext.stateWithIds), 'OPEN: external change')) return null
    if (!m.adoptUndoJournal(ext.journal)) return null
    undoLogPositions = ext.positionCids
    undoLogBaseScheduleWithIds = m.toScheduleWithIds()
    deepUndoHasEarlier.value = undoLogHasEarlierHistory(undoChain.commits, undoChain.hasMore)
    journalDiag('OPEN: external change journaled', {
      kind,
      steps: ext.journal.steps.length,
      cursor: ext.journal.cursor,
      changedVoices: ext.externalStep.voices.length,
      head: String(undoChain.refs.head),
    })
    refreshEditState(false)
    return ext.syncedSteps
  }

  // --- открытие файла (VL4.2, SM3.1, JF7.x) ----------------------------------------------------

  /** Что читается с сервера до усыновления: цепочка журнала и тень расписания. */
  function readForOpen(key: string): [Promise<ProjectUndoLogChainResponse | null>, ReturnType<typeof readProjectShadowFor>] {
    return [
      // VL5.2 fix: adopt from MAIN, not head — main moves atomically with every append, while
      // head is a debounced ref that can lag (races its own append; a save snapshot is a CHILD
      // of the last delta, so a stale head's ancestor walk missed it → «журнал пуст»).
      // undo-log-perf investigation (2026-07-22, owner report — ForestMeditation lost its journal
      // on reopen): a hardcoded limit:300 silently capped this to the newest 300 commits.
      // planUndoLogAdoption needs whichever snapshot's sig matches the freshly-loaded (possibly
      // never re-saved) file — for a from-scratch project that is the bootstrap ROOT snapshot,
      // commit #1, parent null. Past 300 commits that root falls outside the window and no match
      // is found (confirmed live: 531 commits on disk, all intact). First tried untilType:
      // 'snapshot' instead — wrong fix: that stops at the NEAREST snapshot walking back from main
      // (here, 4 commits from the tip), not the one that actually matches; since the file is
      // never re-saved, the only candidate is the root at the FAR end, so the fetch must walk the
      // whole chain, not stop at the first snapshot it meets. No limit: the log is already
      // GC-bounded by the owner's own undo-journal settings (VL-D6), so this is bounded by
      // whatever they've configured, not an arbitrary guess.
      readProjectUndoLogChainFor(key, { from: 'main' }),
      // shadow-model SM3.1: тень расписания — единственный источник, про который ТОЧНО известно,
      // что он описывает лежащий сейчас на диске файл: сервер сверяет хеш байтов.
      readProjectShadowFor(key),
    ]
  }

  /**
   * Положить журнал с сервера на только что построенную модель. `aAdopted` — журнал на месте (или его нет),
   * можно разбирать секции проекта: зовётся СИНХРОННО, до ответов на запросы, отправленные здесь. Не зовётся
   * вовсе, если модель сменилась, пока дочитывали.
   */
  async function adoptOnOpen(
    m: LiveGTrackModel,
    key: string,
    undoChain: ProjectUndoLogChainResponse | null,
    shadow: Awaited<ReturnType<typeof readProjectShadowFor>>,
    aCurrent: () => boolean,
    aAdopted: () => void,
  ): Promise<void> {
    // VL4.2 (VL-D5): adopt the history window from the commit log — the chain from head down to
    // the snapshot whose signature matches the freshly-loaded file; deltas above the anchor are
    // the previous session's unsaved tail and become REDO. A mismatch is no longer a loss: the
    // log stays intact on the server. An EMPTY log simply starts a fresh history — the v3
    // migration path is gone (undo-legacy-removal).
    // shadow-model SM3.1 (SM-D1): ПЕРЕД тем как журнал начнёт применять свои дельты, сажаем модель
    // в то пространство идентификаторов, в котором эти дельты и записывались.
    //
    // Почему это лучше прежнего пути. Файл идентификаторов не хранит, поэтому каждое открытие
    // чеканит их заново, а прежние привязывались обратно ПОЗИЦИОННО — от снимка журнала, про
    // который лишь предполагалось, что он описывает файл. Тень же помечена хешем БАЙТОВ файла, и
    // сервер этот хеш сверяет: matchesSource=true означает «идентификаторы принадлежат ровно тому
    // содержимому, что лежит на диске». Не совпало — тень молча не применяется, и всё работает как
    // раньше: это добавочный, а не заменяющий рубеж, пока SM4.1 не закроет миграцию.
    //
    // ТОЛЬКО при пустой истории. restoreFromProject зовётся на КАЖДОЙ перезагрузке расписания, в том
    // числе на нашей собственной после сохранения — а там модель уже несёт шаги, записанные в
    // прежних идентификаторах. Пересадка id под ними делает эти шаги неприменимыми, и отмена молча
    // отказывает (JPI2.1 честно откажется портить массив). Поймано замком T-03: во втором прогоне
    // потерялась целая отмена. Настоящее открытие приходит сюда с пустой историей — журнал
    // принимается сразу после.
    if (shadow !== null && shadow.matchesSource && shadow.shadow !== null) {
      if (m.historySteps.length === 0) {
        const shadowRebase = m.rebasePointIdsDetailed(shadow.shadow.schedule as GnauralScheduleData)
        const rebased = rebaseTook(shadowRebase, 'OPEN: shadow ids')
        // F-0019 (владелец 2026-08-11, wakeup.gnaural: тостер «Журнал не смог применить этот шаг» и
        // пустой журнал после перезапуска). Пересадка идентификаторов ОБЯЗАНА пере-приколоть базовый
        // снимок журнала: buildModel снял его мгновением раньше — со свежечеканенными id, — и если
        // лог пуст, именно этот снимок станет КОРНЕМ. Дельты же пишутся уже в теневом пространстве,
        // и на следующем открытии корень не знает ни одного их id: замерено в логе владельца —
        // пересечение корень∩дельта = 0, тень∩дельта = 16 из 16.
        if (rebased) {
          undoLogBaseScheduleWithIds = m.toScheduleWithIds()
          // И зеркало Vue: пересадка создаёт НОВЫЕ объекты точек, а `voices` — копия, снятая до неё.
          // Без этой строки всё, что читает зеркало (график, цель формы точки с её сверкой личности
          // PTI-D1), до первой правки живёт в мёртвом пространстве идентификаторов.
          syncSchedule()
        }
        journalDiag('OPEN: shadow ids', {
          rebased,
          points: `${shadowRebase.rebasedPoints}/${shadowRebase.totalPoints}`,
          savedAt: shadow.shadow.savedAtMs,
          hash: shadow.shadow.sourceHash.slice(0, 12),
        })
      } else {
        journalDiag('OPEN: shadow ids SKIPPED — модель уже несёт историю', { steps: m.historySteps.length })
      }
    }
    if (undoChain === null) {
      console.warn('[undo-diag] undo-log chain fetch failed; history sync stays off for this file until reopen')
      aAdopted()
      return
    }
    undoLogMainTip = undoChain.refs.main
    undoLogLastSentHead = undoChain.refs.head
    undoTags.value = { ...undoChain.refs.tags } // VL-D9: the named refs feed the panel badges
    let synced: readonly GTrackUndoStep[] = []
    // JF7.10: the file's own signature, taken BEFORE anything touches the model — the one thing
    // that answers «показывает ли редактор файл или что-то из журнала» without interpretation.
    const fileSig = m.currentSignature
    // editor-tabs ET3.2 (ET-D22): «очищать при закрытии» стирает журнал при закрытии вкладки и выходе,
    // а НЕ при открытии — открытием теперь бывает и переключение вкладки («Выгружать»), и восстановление
    // после перезапуска. На открытии стирается только журнал, помеченный аварийным выходом прошлого
    // сеанса (journal-wipe-on-open.ts).
    if (undoJournalSettings.value.clearOnClose && takeJournalWipeOnOpen(key)) {
      if (undoChain.commits.length > 0) void clearProjectUndoLogFor(key)
    } else if (undoChain.commits.length > 0) {
      // F-0019: обе прикидки идут по ВРЕМЕННЫМ моделям — отказ внутри них не жест пользователя.
      let plan = withReplayProbe(() => planUndoLogAdoption(undoChain.commits, m.currentSignature))
      let rebaseRefused = false
      let externalSynced: readonly GTrackUndoStep[] | null = null
      if (plan === null && undoChain.refs.head !== null && undoChain.refs.head !== undoChain.refs.main) {
        // VL5.2 round 2: the anchor may be a SIDE snapshot of a mid-history save — it lives
        // off the main line and is reachable only through the head ref.
        const headChain = await readProjectUndoLogChainFor(key, { from: 'head', limit: 50 })
        if (!aCurrent() || m !== model.value) return
        if (headChain !== null && headChain.commits.length > 0) {
          plan = withReplayProbe(() => planUndoLogAdoption(undoChain.commits, m.currentSignature, headChain.commits))
        }
      }
      // F-0022 (владелец, 2026-08-12): «Подвинул точку. Закрыл программу. Перезаписал gnaural файл
      // из архива… Перемещения есть в журнале, но они серые… хронологически undo должно отменить
      // замену файла, а потом перемещение точки».
      //
      // Копия из архива СОВПАЛА с записанным состоянием (у него — с базовым снимком), и журнал
      // прочитал это как «курсор стоит здесь»: правки уехали в повтор. Для нашей собственной
      // перемотки это верно — так курсор и переживает перезапуск, — но здесь байты НЕ наши, и
      // тогда совпадение случайно: подмена файла произошла ПОСЛЕ правок, а не вместо них.
      //
      // Различает их тень: matchesSource=false — сервер сверил хеш, на диске не наша последняя
      // запись. Тогда подмена записывается шагом поверх head, и отмена идёт по хронологии. Тени
      // нет вовсе (свежая машина, миграция) — судить не по чему, оставляем прежнее поведение.
      if (
        plan !== null && undoChain.refs.head !== null &&
        shadow !== null && shadow.shadow !== null && !shadow.matchesSource
      ) {
        const headPosition = plan.positionCids.indexOf(undoChain.refs.head)
        if (headPosition >= 0 && headPosition !== plan.journal.cursor) {
          const asExternal = withReplayProbe(() => adoptExternalChange(m, undoChain))
          if (asExternal !== null) {
            journalDiag('OPEN: файл совпал с ЗАПИСАННЫМ состоянием, но байты не наши — подмена записана шагом', {
              matchedCursor: plan.journal.cursor,
              headPosition,
              steps: asExternal.length + 1,
            })
            externalSynced = asExternal
            plan = null
          }
        }
      }
      if (plan !== null) {
        // BM1.3 (BM-D2) + JF7.8: align the model's fresh point ids with the log's id space BEFORE
        // the point-form deltas apply. A .gnaural file stores NO point ids, so every open mints new
        // ones (segmentsToPoints) while the log's deltas address points BY id.
        // The reference is the state at the plan's CURSOR — not the anchor snapshot. Since replay
        // adoption (JF7.3) the file normally sits several deltas ABOVE the anchor, so rebasing
        // against the anchor failed its content gate and silently left the ids foreign. Then every
        // undo removed NOTHING (no id matched) and spliced the recorded points back in, growing the
        // voice and scrambling its order — the owner's «в нём полная каша, точки перепутаны
        // местами» (2026-08-02). A journal that cannot address the model is worse than no journal:
        // refuse it instead of letting it corrupt the track.
        const state = plan.stateWithIds
        const stateHasIds = state !== null && state.voices.some((v) => v.entries.some((e) => e.pointId !== undefined))
        const stateRebase = stateHasIds ? m.rebasePointIdsDetailed(state!) : null
        if (stateRebase !== null && rebaseTook(stateRebase, 'OPEN: journal anchor')) {
          undoLogBaseScheduleWithIds = m.toScheduleWithIds()
        } else if (!stateHasIds) {
          // A legacy id-less anchor: its whole-voice deltas still apply. Force an id-carrying
          // snapshot on the next edit so future restarts re-anchor cleanly.
          undoLogDeltasSinceSnapshot = UNDO_LOG_SNAPSHOT_EVERY
        } else {
          journalDiag('OPEN: journal REFUSED — point ids do not rebase onto the file state', {
            anchor: plan.anchorCid,
            cursor: plan.journal.cursor,
            steps: plan.journal.steps.length,
            points: `${stateRebase?.rebasedPoints ?? 0}/${stateRebase?.totalPoints ?? 0}`,
          })
          plan = null
          rebaseRefused = true
        }
      }
      if (plan !== null && m.adoptUndoJournal(plan.journal)) {
        undoLogPositions = plan.positionCids
        synced = plan.journal.steps
        // undo-journal-earlier-history-gate EH-D1: the «Ранняя история…» pager shows ONLY when
        // the log really holds DISPLAYABLE history older than the adopted window — the owner's
        // rule is «no button that discovers it has nothing to show». Three anchor-relative tests
        // failed that rule before JF7.8 settled it: the anchor says nothing about what the panel
        // displays, because the adopted window carries EVERY fetched delta, below the anchor
        // included. See undoLogHasEarlierHistory — only a CUT fetch leaves something to page in.
        deepUndoHasEarlier.value = undoLogHasEarlierHistory(undoChain.commits, undoChain.hasMore)
        journalDiag('OPEN: journal ADOPTED', {
          steps: plan.journal.steps.length,
          cursor: plan.journal.cursor,
          anchor: plan.anchorCid,
          commits: undoChain.commits.length,
          head: String(undoChain.refs.head),
        })
        // BM1.4 (владелец, приёмка фазы 1): reopen at the LEFT-OFF position, not at the anchor.
        // JF7.10 (owner, 2026-08-03): the walk to the head ref is GONE — THE FILE WINS.
        //
        // BM1.4 replayed the window to `refs.head` on open, so an exit at an undone middle came
        // back exactly there. That predates write-through: since JF1.1 an undo WRITES the file
        // too (the trail shows «auto-write fires … cursor=7» → «file written»), so the file
        // already holds the left-off state and adoption lands the cursor on it by itself — the
        // walk is a no-op in every normal reopen. The one case where it did move the model is the
        // case where it must not: the file changed since we wrote it, adoption matched some other
        // position, and the walk then silently replaced the FILE's content with the journal's —
        // «в редакторе молча отобразятся старые параметры из журнала, а не новые из файла».
        //
        // What the walk used to heal — a crash inside the 250 ms debounce, where the file is one
        // step behind the log — heals better without it: the un-written tail stays REDOABLE, shown
        // in the journal, one «вперёд» away, instead of being silently re-applied over a file the
        // owner may have edited on purpose.
        refreshEditState(false)
        // F-0006 (SHR-D1, owner 2026-08-07: «чинить»): the quick-close corner of the JF7.10 trade
        // gets its walk back — GATED. The journal commit is one fast POST (plus its pagehide
        // flush) while the file write is a four-stage round (~600 ms) that dies with the window,
        // so «переместил точку и быстро закрыл» lands here with the file one gesture behind the
        // log and the tail dimmed. JF7.10 refused the walk because the file might be the owner's
        // deliberate outside edit — but the shadow (SM3.1, born AFTER that decision) settles
        // provenance: matchesSource means the server hash-verified that the bytes on disk are OUR
        // OWN last write, so «файл — истина» and «журнал — истина» agree and replaying the
        // un-written tail to refs.head merely finishes what the auto-write started. A touched
        // file (hash mismatch) keeps today's behaviour — JF7.10's motivating case stays intact.
        // The walk reuses m.redo() with its JPI2.1 applicability guard (a refusal stops cleanly,
        // nothing half-applied); refreshEditState(false) then recomputes dirty against the FILE
        // and schedules the healing write (QA-I03). No re-append: only the cursor moves, and the
        // server's head already names the target.
        const headCid = undoChain.refs.head
        if (shadow !== null && shadow.matchesSource && shadow.shadow !== null && headCid !== null && !m.inTransaction) {
          const target = plan.positionCids.indexOf(headCid)
          const from = m.historyCursor
          if (target > from) {
            // F-0019: догон хвоста — тоже НЕ жест пользователя (программа только что открылась).
            // Отказ здесь честно ложится в след, но окном пользователя не дёргает.
            withReplayProbe(() => {
              while (m.historyCursor < target && m.redo()) { /* JPI2.1 guard may stop the walk early */ }
            })
            journalDiag('OPEN: un-written tail replayed to head — the shadow proves the file is our own last write (F-0006)', {
              from,
              target,
              cursor: m.historyCursor,
              head: String(headCid),
            })
            syncSchedule()
            refreshEditState(false)
          }
        }
        // F-0022: `??=`, а не `=` — приём внешней правки мог уже отработать выше (совпадение с
        // записанным состоянием при чужих байтах). Второй вызов пересадил бы модель повторно.
      } else if (
        plan === null && !rebaseRefused &&
        (externalSynced ??= withReplayProbe(() => adoptExternalChange(m, undoChain, unloggedWriteKind(shadow)))) !== null
      ) {
        // JF7.11: the file is not on the chain, but the difference IS an edit — made outside the
        // program. It became one journal step; the history continues instead of detaching.
        //
        // F-0024 (владелец 2026-08-20: «делаем (а)»): ЧЬЯ это правка — решает тень, а не догадка.
        // Ночной прогон 2026-08-12 показал картину, где журнал перестал принимать записи, а
        // write-through продолжал писать файл; следующее открытие честно видело расхождение и
        // называло его «Правкой вне программы» — хотя байты в файле наши собственные, и владелец
        // читал в панели ложную причину («правил кто-то снаружи») вместо истинной («журнал
        // отстал»). Тень отвечает на этот вопрос точно: сервер сверяет sha256 файла с хешем,
        // снятым СРАЗУ ПОСЛЕ нашей же записи (schedule-shadow.ts), а пишется она после каждой
        // записи файла. Соседние ветки этим уже пользуются — F-0022 выше (чужие байты при
        // совпавшем состоянии) и догон хвоста F-0006 ниже, — а эта единственная не спрашивала.
        //
        // Премиса измерена, а не предположена (JLR-D4, колонка 6 стенда T-52): за 25 жестов
        // прогонов 2026-08-19 тень описывала файл в 100% случаев, включая жест, чей POST повис в
        // зомби-сокете на 20 с. Ворота и содержимое шага не меняются — меняется только ярлык,
        // поэтому цена ошибки здесь минимальна: шаг остаётся отменяемым, файл не переписывается.
        synced = externalSynced
      } else if (plan === null && !rebaseRefused) {
        // undo-log-perf investigation (2026-07-22): the limit:300 fix needs live confirmation it
        // actually found the right anchor this time — print what got fetched and how close each
        // candidate snapshot's sig came, instead of guessing from a second silent refusal.
        const sig = m.currentSignature
        const snapshots = undoChain.commits.filter((c) => c.type === 'snapshot')
        const detail = snapshots
          .map((c) => {
            const s = snapshotSig(c) ?? ''
            let i = 0
            while (i < s.length && i < sig.length && s[i] === sig[i]) i += 1
            return `${c.cid}(seq=${c.seq},len=${s.length},diffAt=${i})`
          })
          .join(', ')
        journalDiag('OPEN: journal REFUSED — no chain state matches the file (journal shows empty)', {
          replay: lastReplayReport === '' ? 'no usable base snapshot' : lastReplayReport,
          commits: undoChain.commits.length,
          hasMore: undoChain.hasMore,
          main: String(undoChain.refs.main),
          head: String(undoChain.refs.head),
          sigLen: sig.length,
          snapshots: detail === '' ? 'none' : detail,
        })
      }
    }
    undoLogReady = true
    // JF7.10 (owner, 2026-08-03): the decisive line. showsFile=false means the editor is NOT
    // displaying the file it just loaded — whatever moved it, cursor/steps/dirty name it.
    journalDiag('OPEN: after restore', {
      cursor: m.historyCursor,
      steps: m.historySteps.length,
      dirty: m.isDirty,
      showsFile: sameScheduleContent(m.currentSignature, fileSig), // VCH-D2: content, not colour
      sizes: m.schedule.voices.map((v) => `${v.id}:${v.points.length}`).join(','),
    })
    // F-0003: a corrupted file re-opens into a corrupted model, and then every later gesture looks
    // guilty. Arm the tripwire per open and check the restored state FIRST, so the trail says
    // plainly whether the damage arrived with the file or was done in this session.
    resetJournalTripwire()
    journalTripwire(m.schedule, 'OPEN: after restore')
    // shadow-model SM4.1 (миграция): у проектов, заведённых до теней, её нет — строим на первом же
    // открытии. Момент выбран не случайно: здесь журнал уже выровнял идентификаторы модели под своё
    // пространство, то есть в тень уйдут ровно те, которые адресуют дельты. Условия жёсткие:
    //   dirty=false — модель должна описывать файл, иначе тень будет помечена хешем чужого
    //                 содержимого и на следующем открытии молча не применится;
    //   showsFile   — по той же причине: журнал мог увести состояние от файла.
    // Ошибка записи ничего не ломает: без тени работает прежний путь (SM-D7).
    if (
      m === model.value && key === filePath.value
      && !m.isDirty && sameScheduleContent(m.currentSignature, fileSig)
      && (shadow === null || !shadow.matchesSource)
    ) {
      journalDiag('OPEN: shadow migrate', { had: shadow?.shadow !== null && shadow?.shadow !== undefined })
      void writeProjectShadowFor(key, m.toScheduleWithIds())
    }
    // BM1.5 (req 6): the toolbar icon indicates branch PRESENCE — load the summaries eagerly
    // (panel open or not), so branches show the moment the journal opens.
    void loadUndoBranches()
    // Edits made before this restore resolved (fast fingers) sync now via the normal diff.
    if (m === model.value && m.historySteps.length > synced.length) sync(m, synced)
    aAdopted()
  }

  return {
    refreshPersisted,
    sync,
    reset,
    noteDump,
    pinBase,
    trim,
    forgetServerState,
    positionOf,
    readForOpen,
    adoptOnOpen,
    persistedUndoStepIds,
    deepUndoRows,
    deepUndoHasMore,
    deepUndoLoaded,
    deepUndoLoading,
    deepUndoHasEarlier,
    loadDeepUndoHistory,
    checkoutUndoCommit,
    undoTags,
    setUndoTag,
    deleteUndoTag,
    undoLogCidAt,
    undoBranches,
    undoBranchesLoaded,
    undoBranchesLoading,
    undoBranchRowsByTip,
    loadUndoBranches,
    loadUndoBranchSteps,
    deleteUndoBranch,
    planUndoBranchMergeFor,
    applyUndoBranchMergeFor,
  }
}

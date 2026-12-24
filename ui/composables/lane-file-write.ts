// GAF3.3 (gnauralcore-audit-fixes, GAF-D7) — ЗАПИСЬ СЛОЯ ДОРОЖЕК В ФАЙЛ: дебаунс и повтор отказавшей записи,
// конфликт с внешней правкой, своя запись с потерянным ответом, дописывание перед выходом и операцией.
//
// Состояние — экземпляра: у каждой вкладки свой файл, свои таймеры и свой конфликт. Модель модуль ЧИТАЕТ и
// никогда не заменяет: перестраивает её слой (buildModel), он же решает, что из истории сохранить. Перед решением
// слой спрашивает здесь — takePostSaveMark (перезагрузка нашей записи?), parkReload, holdExternalChange — и говорит
// startOver, когда модель меняется целиком.
import { getCurrentScope, onScopeDispose, ref, shallowRef, type Ref, type UnwrapRef } from 'vue'

import type { GnauralScheduleData } from '../protocol'

import { startPatientTimer } from '../../../HostKitCore/ui/app/patient-timer'
import { audioApi } from '../audio-api'
import { useAudioStore } from '../stores/audio'
import type { GTrackModel } from './gtrack-model'
import { extractVoiceBlockLine, findPreparseVoiceIds, patchGnauralXml } from './gtrack-xml'
import { journalDiag } from './journal-diag'
import { isSameProjectPath } from './project-name-rules'
import { UNDO_PUT_DEBOUNCE_MS, flushPendingProjectWritesAwaited, writeProjectShadowFor } from './use-project'
// QF1 (F-0070, QF-D1): правило повтора отказавшей записи документа и плашки о ней — чистое, отдельно.
import {
  EXIT_BUSY_RETRY_BUDGET_MS,
  UnwrittenEditsError,
  describeWriteFailure,
  emitWriteRetryEvent,
  writeRetryDelayMs,
  writeRetryNoticeDue,
  type WriteFailure,
  type WriteFailureCause,
  type WriteRetryClock,
  type WriteRetryNotice,
} from './write-retry'

/** Сколько выход и операция над файлом ждут уже идущую запись, прежде чем признать её зависшей. */
const SAVING_WAIT_MS = 2_000

/** QF1 (F-0070): запросы записи документа не зовут тост IW2.4 — их отказ говорит плашка серии повторов. */
const WRITE_REQUEST_OPTIONS = { reportFailure: false } as const

/** JF1.2 (JF-D9): a detected external change to the current file, awaiting the owner's arbitration. */
export interface GTrackFileConflict {
  readonly path: string
  /** The external schedule held back by buildModel; null when detected at save time (mtime moved). */
  readonly pendingData: GnauralScheduleData | null
}

/**
 * Состояние модели в миг, когда запись ушла: им перестройка проверяет, не ушла ли модель вперёд, пока запись
 * летела. Половин три, и нужна каждая.
 */
export interface PostSaveMark {
  readonly path: string
  /** JF7.4: последний шаг истории. */
  readonly stepId: string | null
  /** F-0004 (USR-D1): курсор — отмена и возврат двигают его, НЕ трогая список шагов. */
  readonly cursor: number
  /** LER-D1 (F-0134): подпись содержимого — открытая транзакция (живая правка поля, тяга) и любой другой путь
   *  меняют модель без шага и без курсора. */
  readonly signature: string
}

type LiveGTrackModel = UnwrapRef<GTrackModel>

export interface LaneFileWriteDeps {
  readonly filePath: Readonly<Ref<string | null>>
  /** Последнее расписание, выданное стором. */
  readonly schedule: Readonly<Ref<GnauralScheduleData | null>>
  readonly model: Readonly<Ref<LiveGTrackModel | null>>
  /** Модель отличается от файла. */
  readonly dirty: Readonly<Ref<boolean>>
  /** Идёт тяга точки. */
  readonly dragging: () => boolean
  /** Закрыть живую правку поля шагом журнала. */
  readonly settleLiveEdit: () => void
  /** Перестроить модель на этом расписании (buildModel слоя). */
  readonly rebuild: (aData: GnauralScheduleData) => void
  /** Часы дебаунса и повтора: в продакшене — настоящие, замок задаёт паузы явно. */
  readonly clock: WriteRetryClock
  /** QF1: только общий синглтон говорит с глобальной плашкой; экземпляры замков молчат. */
  readonly publishNotices: boolean
}

export function createLaneFileWrite(aDeps: LaneFileWriteDeps) {
  const { filePath, schedule, model, dirty, clock: retryClock, publishNotices } = aDeps

  // JF1.2 (JF-D9): arbitration for an EXTERNAL change to the current file. Two detectors feed one
  // state: buildModel holds a same-path reload that would drop unwritten edits, and saveEdits
  // refuses to overwrite a file whose mtime moved outside our own writes. While a conflict is
  // pending the auto-write stays suspended; the dialog (TracksPanel) calls resolveFileConflict.
  const fileConflict = shallowRef<GTrackFileConflict | null>(null)
  let lastKnownFileMtime: number | null = null
  let adoptExternalReload = false
  // NP7.13 (владелец: «Файл изменён снаружи … Хотя никто не трогал этот файл»). Оба детектора выше
  // узнавали о НАШЕЙ записи только из ОТВЕТА на неё: saveEdits сдвигал базу mtime из ответа, а
  // buildModel считал перезагрузку своей по флагу post-save, который взводится тоже после ответа.
  // Запись, дошедшая до диска с потерянным ответом (обрыв после rename; повтор POST получает 409,
  // потому что первый экземпляр уже сдвинул mtime), и уведомление сервера, обогнавшее ответ, обе
  // выглядели внешней правкой. Теперь «своя» — это то, что ЛЕЖИТ НА ДИСКЕ: запись помнит своё
  // содержимое, пока её судьба не выяснена, и сверяется с диском, когда ответ не пришёл или пришёл
  // позже перезагрузки. Внешняя правка — всё ещё то, чего мы не писали: её ловят те же два детектора.
  interface OwnWrite extends PostSaveMark {
    /** Ровно то, что ушло в POST: сверка с диском — побайтная, без допусков. */
    readonly content: string
    /** true — судьбу записи ещё выясняет сам saveEdits; false — ответ потерян и диск молчал:
     *  выяснять будет следующий контакт (перезагрузка или запись). */
    inFlight: boolean
  }
  let ownWrite: OwnWrite | null = null
  /** Взведён нашей записью перед её перезагрузкой; снимает ближайшая перестройка (takePostSaveMark). */
  let postSaveMark: PostSaveMark | null = null

  // voice-block-restore VBR-D3 (F-0137): текст файла, который клиент знает как ТЕКУЩИЙ, — источник блока, который
  // удаление голоса кладёт в свой шаг (fileBlock), чтобы отмена вернула в файл прежний блок, а не новый из модели.
  // Удаление — один синхронный жест без сети, поэтому текст держится заранее. Что его даёт:
  //  * документ, который запись (saveEdits) прочитала перед патчем, — это и есть диск в эту минуту; легла запись —
  //    ровно отправленный текст;
  //  * свежее чтение после КАЖДОЙ перестройки/выдачи расписания, кроме перезагрузки своей записи (её текст уже
  //    записан выше): открытие, смена файла, внешняя правка, повторная выдача стора. Внешняя правка, меняющая только
  //    незнакомые модели теги, приходит как повторная выдача с той же подписью («dump equals the model BASE») —
  //    без перечтения здесь остался бы устаревший блок, а устаревший блок хуже никакого: возвращает чужое.
  // Поколение: любая более поздняя запись или чтение вытесняет летящее чтение. Пока чтение летит (и когда диск не
  // ответил), текста нет — удаление идёт шагом без поля и говорит об этом строкой следа, а не догадкой.
  // Документ до летящей записи и после неё годятся оба: блок этого голоса в них различается только тем, что проход 1
  // перепишет при возврате (записи, entrycount, description, mono).
  let knownDocument: { readonly path: string; readonly content: string } | null = null
  let knownDocumentGen = 0
  function establishKnownDocument(aPath: string, aContent: string): void {
    knownDocumentGen += 1
    knownDocument = { path: aPath, content: aContent }
  }
  function refreshKnownDocument(aPath: string | null): void {
    const gen = ++knownDocumentGen
    knownDocument = null
    if (aPath === null || !aPath.toLowerCase().endsWith('.gnaural')) return
    void audioApi
      .fetchEditorDocument(aPath)
      .then((doc) => {
        if (gen !== knownDocumentGen || filePath.value !== aPath || typeof doc.content !== 'string') return
        knownDocument = { path: aPath, content: doc.content }
      })
      .catch(() => {
        /* текста нет — удаление скажет об этом строкой следа (VBR-D3) */
      })
  }
  /** VBR-D3: блок голоса в известном тексте файла — или null и строка следа с причиной. */
  function knownFileBlockOf(aVoiceId: number): string | null {
    const path = filePath.value
    const doc = knownDocument
    const reason = doc === null
      ? 'текст файла неизвестен (чтение не пришло или не удалось)'
      : doc.path !== path
        ? 'известный текст — другого файла'
        : null
    const block = reason === null ? extractVoiceBlockLine(doc!.content, aVoiceId) : null
    if (block === null) {
      journalDiag('voice-remove: шаг без fileBlock — отмена запишет блок из модели (VBR-D3)', {
        voice: aVoiceId,
        reason: reason ?? 'голоса нет в известном тексте файла (ещё не записан)',
      })
    }
    return block
  }
  /** Перезагрузка того же файла, пришедшая, пока своя запись не выяснена, — ждёт её исхода. */
  let parkedReload: GnauralScheduleData | null = null
  function resolveFileConflict(choice: 'reload' | 'keepMine'): void {
    const conflict = fileConflict.value
    if (conflict === null) return
    fileConflict.value = null
    lastKnownFileMtime = null // both outcomes adopt a fresh baseline at the next contact
    ownWrite = null // NP7.13: арбитраж решил судьбу файла — прежняя запись больше не «своя»
    parkedReload = null
    if (choice === 'reload') {
      adoptExternalReload = true
      if (conflict.pendingData !== null) {
        aDeps.rebuild(conflict.pendingData)
      } else {
        void useAudioStore().loadGnauralSchedule(conflict.path, true, 'conflict-reload')
      }
      return
    }
    // keepMine: the next write deliberately overwrites the external version. The patch runs over
    // the freshly fetched document, so external changes OUTSIDE the model's voices still survive.
    scheduleAutoWrite()
  }

  // JF1.1 (JF-D2): the write-through scheduler. Runs the SAME saveEdits path as the manual button
  // (fetch document → patch → optimistic-mtime save → post-save reload through the buildModel
  // guards) on the undo-log tick.
  // QF1 (F-0070): таймер один на дебаунс и на повтор отказавшей записи — второго цикла не бывает по
  // построению. Часы приходят параметром (замок задаёт паузы явно), в продакшене — настоящие.
  let autoWriteTimer: unknown = null
  /** true — в таймере стоит ПОВТОР отказавшей записи, а не дебаунс правки. */
  let autoWriteRetryArmed = false
  /** QF1: выход/операция дописывают сами (writePendingNow); автозапись тем временем ждёт их. */
  let flushInProgress = false
  let scheduleAfterFlush = false
  function cancelAutoWriteTimer(): void {
    if (autoWriteTimer !== null) retryClock.clearTimeout(autoWriteTimer)
    autoWriteTimer = null
    autoWriteRetryArmed = false
  }
  function scheduleAutoWrite(): void {
    // QF1: пока ждём повтора «занят», новая правка своего таймера не заводит и паузу не сокращает:
    // держатель лечится только временем, долбить файл на каждый жест незачем, а повтор и так запишет
    // ТЕКУЩЕЕ состояние модели. Прочий отказ (сервер отверг содержимое, сервер вернулся) от правки
    // зависеть МОЖЕТ — там правка пробует сразу, обычным дебаунсом; серия при этом та же.
    if (autoWriteRetryArmed && writeRetrySeries?.failure.kind === 'busy') return
    // QF1: выход/операция дописывают сами (writePendingNow) — запомнить и завести после них.
    if (flushInProgress) {
      scheduleAfterFlush = true
      return
    }
    cancelAutoWriteTimer()
    autoWriteTimer = retryClock.setTimeout(() => {
      autoWriteTimer = null
      void runAutoWrite()
    }, UNDO_PUT_DEBOUNCE_MS)
  }

  // QF1 (F-0070, QF-D1): серия отказов записи текущего файла. Правило (паузы, порог плашки, какие
  // отказы «занят») — в write-retry.ts; здесь только состояние. Отказ записи на Windows бывает
  // мгновенным (кто-то читает документ в миг rename) и затяжным (программа держит его открытым), и до
  // этой правки он ждал СЛЕДУЮЩЕЙ правки — без неё файл не догонял редактор вовсе (18 с в находке).
  interface WriteRetrySeries {
    readonly path: string
    /** Время первого отказа серии — от него меряется порог плашки. */
    readonly since: number
    readonly failures: number
    /** Последний отказ серии — его вид решает паузу и подпись. */
    readonly failure: WriteFailure
  }
  let writeRetrySeries: WriteRetrySeries | null = null
  /** Плашка: null — молчим (записано, или занятость ещё не дольше порога). Одна на всю серию. */
  const writeRetryNotice = shallowRef<WriteRetryNotice | null>(null)
  /** Последняя серия, брошенная без записи (для замка и следа; показчик получает событие). */
  const writeRetryAbandoned = shallowRef<{ readonly path: string; readonly cause: WriteFailureCause } | null>(null)
  function setWriteRetryNotice(aNotice: WriteRetryNotice | null): void {
    // ET2.4: плашка ведётся по файлу — и снятие называет файл, чью плашку снимает (прежняя плашка слоя).
    const path = aNotice?.path ?? writeRetryNotice.value?.path
    writeRetryNotice.value = aNotice
    if (publishNotices) emitWriteRetryEvent(path === undefined ? { type: 'notice', notice: aNotice } : { type: 'notice', notice: aNotice, path })
  }

  /** Запись не удалась: завести повтор с растущей паузой и, если пора, показать плашку. */
  function noteWriteFailure(aPath: string, aError: unknown): void {
    const failure = describeWriteFailure(aError)
    const { kind } = failure
    const now = retryClock.now()
    const series: WriteRetrySeries = writeRetrySeries !== null && writeRetrySeries.path === aPath
      ? { path: aPath, since: writeRetrySeries.since, failures: writeRetrySeries.failures + 1, failure }
      : { path: aPath, since: now, failures: 1, failure }
    writeRetrySeries = series
    const delayMs = writeRetryDelayMs(kind, series.failures)
    const shown = writeRetryNotice.value
    const noticeDue = shown !== null || writeRetryNoticeDue(kind, now - series.since)
    // Обновляется только при смене смысла: одинаковый повтор не трогает плашку вовсе.
    if (noticeDue && (shown === null || shown.kind !== kind || shown.cause !== failure.cause || shown.path !== aPath || shown.code !== failure.code)) {
      setWriteRetryNotice({ kind, cause: failure.cause, path: aPath, code: failure.code })
    }
    journalDiag('file write FAILED — повтор', {
      kind,
      cause: failure.cause,
      failures: series.failures,
      sinceMs: now - series.since,
      retryInMs: delayMs,
      notice: writeRetryNotice.value !== null,
      error: failure.message,
    })
    cancelAutoWriteTimer()
    autoWriteRetryArmed = true
    autoWriteTimer = retryClock.setTimeout(() => {
      autoWriteTimer = null
      autoWriteRetryArmed = false
      if (!writeRetryStillOwned()) {
        endWriteRetrySeries('owner gone', true)
        return
      }
      void runAutoWrite()
    }, delayMs)
  }

  /**
   * QF1: повтор пишет только файл, который этот слой ещё ведёт И который приложение ещё держит открытым.
   * Первая отказавшая попытка — ответ на правку; повтор же идёт сам, через секунды, и обязан убедиться,
   * что его хозяин жив: область слоя не остановлена, путь тот же, а стор аудио АКТИВНОЙ пинии
   * держит этот файл в какой-нибудь вкладке. ET2.4 (ET-D2): прежде условием было «файл ПОКАЗАН»
   * (`displayFilePath`) — пока вкладка одна, это одно и то же; когда вкладок несколько, повтор файла
   * открытой, но не активной вкладки обязан жить, пока вкладка открыта (закрыта — серия кончается как
   * «owner gone», с событием «правки не записаны»). В приложении пиния одна. Во всём прогоне `bun test`
   * модули общие: экземпляр, брошенный прошлым файлом (общий синглтон держит свою давно не активную
   * пинию), без этой проверки повторял бы запись в стаб `fetch` СЛЕДУЮЩЕГО файла — поймано на
   * `new-project-defaults.test.ts` первым же полным прогоном.
   */
  function writeRetryStillOwned(): boolean {
    const series = writeRetrySeries
    if (series === null) return true
    if (disposed || filePath.value !== series.path) return false
    try {
      return useAudioStore().editorTabs.some((aTab) => isSameProjectPath(aTab.path, series.path))
    } catch {
      return false // активной пинии нет — держать файл открытым некому
    }
  }
  let disposed = false

  /**
   * Серия кончилась: записано, писать больше нечего, файл сменили или поднят конфликт.
   * `aAbandoned` — кончилась БЕЗ записи, а правки в файл так и не легли (сменили файл, слой ушёл):
   * плашка при этом не имеет права просто исчезнуть — «после успеха плашка уходит», и молчаливое
   * исчезновение прочиталось бы как «записано». Вместо неё — разовое сообщение (показчик плашки).
   */
  function endWriteRetrySeries(aWhy: string, aAbandoned = false): void {
    const series = writeRetrySeries
    if (series === null && writeRetryNotice.value === null && !autoWriteRetryArmed) return
    journalDiag('file write: серия отказов закрыта', { why: aWhy, failures: series?.failures ?? 0, abandoned: aAbandoned })
    writeRetrySeries = null
    if (writeRetryNotice.value !== null) setWriteRetryNotice(null)
    if (autoWriteRetryArmed) cancelAutoWriteTimer()
    if (aAbandoned && series !== null) {
      writeRetryAbandoned.value = { path: series.path, cause: series.failure.cause }
      if (publishNotices) emitWriteRetryEvent({ type: 'abandoned', path: series.path, cause: series.failure.cause })
    }
  }

  /**
   * LWW-D3 (F-0136): «середина жеста» — открытая транзакция модели (живая правка поля PCV-D18, групповая
   * правка) или тяга точки. ОДНО условие на обе точки записи: автозапись до старта (runAutoWrite) и
   * сама запись после ожидания документа (saveEdits), — чтобы правило не разошлось при следующей правке.
   */
  function gestureOpen(aModel: LiveGTrackModel): boolean {
    return aModel.inTransaction || aDeps.dragging()
  }

  async function runAutoWrite(): Promise<void> {
    const m = model.value
    if (m === null || filePath.value === null || !dirty.value) {
      // Писать нечего (отменили до сохранённого, сменили файл): занятый файл больше никому не нужен.
      endWriteRetrySeries('nothing to write')
      return
    }
    if (fileConflict.value !== null) {
      // JF1.2: suspended until the owner arbitrates. QF1: и серия повторов кончилась — дальше решает
      // диалог, а «повторяю…» под ним было бы неправдой.
      endWriteRetrySeries('conflict')
      return
    }
    // Mid-gesture states never reach the file: a save inside an open transaction or a point drag
    // would persist a half-state, and the post-save reload could race the drag's model reference.
    if (saving.value || gestureOpen(m)) {
      journalDiag('auto-write postponed', { saving: saving.value, inTxn: m.inTransaction, dragging: aDeps.dragging() })
      scheduleAutoWrite()
      return
    }
    try {
      journalDiag('auto-write fires', { steps: m.historySteps.length, cursor: m.historyCursor, retry: writeRetrySeries?.failures ?? 0 })
      // LWW-D1: 'deferred' — жест открылся, пока запись ждала документ; ждём его конца тем же таймером.
      const outcome = await saveEdits()
      if (outcome === 'skip' || outcome === 'deferred') scheduleAutoWrite()
    } catch (error) {
      // QF1 (F-0070): повтор уже заведён самим saveEdits (noteWriteFailure) — для любого вызывающего,
      // не только для автозаписи. Здесь только след и консоль.
      console.error('[gtrack] auto-write failed; retry scheduled', error)
      // NP7.13: до этой строки отказ записи уходил ТОЛЬКО в консоль, а у WebView2 консоли не видно:
      // в следе владельца за «auto-write fires» не шло ничего, и почему — сказать было нельзя.
      journalDiag('auto-write FAILED', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  // PW5.6: persist unsaved gtrack curve edits back to the .gnaural. Throws on a server error; on success reloads the
  // schedule (rebuilds the model at the saved baseline). useAudioStore is read at CALL time so the
  // pure composable stays creatable without an active Pinia (the unit tests do exactly that).
  const saving = ref(false)
  async function saveEdits(): Promise<'saved' | 'unchanged' | 'nochange' | 'skip' | 'deferred' | 'conflict'> {
    aDeps.settleLiveEdit() // PCV-D18: the file never gets the middle of a typed edit (the auto-write waits for it)
    const m = model.value
    const fp = filePath.value
    // 2026-08-13: у КАЖДОГО выхода без записи теперь своя строка следа. Дважды подряд разбор упирался
    // в одно и то же место: «auto-write fires» есть, «file written» нет, и почему — не сказать. Ветвей
    // четыре, и они означают разное (нечего писать / переключили файл / файл тронули снаружи), а
    // молчали одинаково. Строка стоит ноль, пока след включён, и отвечает на вопрос сразу.
    if (m === null || fp === null || saving.value) {
      journalDiag('file NOT written: нечем или занято', { hasModel: m !== null, hasPath: fp !== null, saving: saving.value })
      return 'skip'
    }
    if (!dirty.value) {
      journalDiag('file NOT written: модель не считает себя грязной', { cursor: m.historyCursor, steps: m.historySteps.length })
      endWriteRetrySeries('nothing to write')
      return 'nochange'
    }
    saving.value = true
    // QF1: легла ли запись. Отказ ПОСЛЕ этого (перезагрузка post-save) — не отказ записи, его не повторяем.
    let landed = false
    try {
      // QF1: об отказе записи говорит плашка серии повторов — тост IW2.4 здесь был бы вторым сообщением.
      const doc = await audioApi.fetchEditorDocument(fp, undefined, WRITE_REQUEST_OPTIONS)
      // JF1.1: the auto-write fires 250 ms after the last edit, so the file can be SWITCHED while
      // the fetch is in flight — patching the new model into the old document would cross files.
      if (model.value !== m || filePath.value !== fp) {
        journalDiag('file NOT written: файл переключили, пока летел запрос', { was: fp, now: String(filePath.value) })
        return 'skip'
      }
      establishKnownDocument(fp, doc.content) // VBR-D3: это и есть диск в эту минуту (в том числе при конфликте ниже)
      // JF1.2 (JF-D9): the mtime moved outside our own writes — the file was changed externally.
      // Overwriting it silently is the one forbidden outcome; hold the write, raise the dialog.
      if (lastKnownFileMtime !== null && doc.modifiedAtMs !== lastKnownFileMtime) {
        // NP7.13: …или его сдвинула НАША прошлая запись, чей ответ потерян. Своя она ровно тогда, когда
        // на диске лежит байт в байт то, что мы отправили; всё остальное — по-прежнему внешняя правка.
        const unanswered = ownWrite
        if (unanswered !== null && unanswered.path === fp && doc.content === unanswered.content) {
          journalDiag('own write FOUND on disk — its answer was lost; baseline moved', {
            was: lastKnownFileMtime,
            now: doc.modifiedAtMs,
            atStep: String(unanswered.stepId),
          })
          ownWrite = null
        } else {
          journalDiag('file NOT written: mtime разошёлся — поднят диалог конфликта', {
            expected: lastKnownFileMtime,
            actual: doc.modifiedAtMs,
            cursor: m.historyCursor,
          })
          ownWrite = null
          parkedReload = null // «перечитать» диалога берёт свежий файл сам
          fileConflict.value = { path: fp, pendingData: null }
          // QF1: настоящая внешняя правка — по-прежнему конфликт, и повтор здесь не решает ничего:
          // дальше решает владелец в диалоге, а «повторяю…» на плашке было бы неправдой.
          endWriteRetrySeries('conflict')
          return 'conflict'
        }
      }
      // NP7.13: документ, на котором строится эта запись, И ЕСТЬ известное состояние файла. До этой
      // строки база бралась только из ответа, и первая запись после открытия с потерянным ответом
      // оставляла её пустой: следующая запись затирала чужую правку, не сверяясь ни с чем.
      lastKnownFileMtime = doc.modifiedAtMs
      // LWW-D1 (F-0136, владелец 2026-12-06: «Файл никогда не получает недонабранное значение»): за время
      // ожидания документа открылся жест — живая правка поля, групповая правка, тяга. settleLiveEdit выше
      // закрыл лишь правку, начатую ДО записи; эту запись не закрывает (LWW-D2: недонабранное стало бы
      // шагом журнала) и в файл не несёт — ни набираемое, ни состояние «до правки». Запись откладывается
      // до конца жеста: конец правки делает модель грязной и заводит автозапись (refreshEditState).
      // Стоит ПОСЛЕ сдвига базы mtime: документ прочитан и есть диск в эту минуту (в том числе когда
      // выше нашлась своя запись с потерянным ответом — иначе следующая запись сочла бы её чужой).
      if (gestureOpen(m)) {
        journalDiag('file NOT written: открылась правка, пока ждали документ — запись отложена до её конца', {
          inTxn: m.inTransaction,
          liveKey: String(m.liveEditKey),
          dragging: aDeps.dragging(),
        })
        return 'deferred'
      }
      const patched = patchGnauralXml(doc.content, m.schedule, {
        preserveVoiceIds: findPreparseVoiceIds(doc.content),
        // VBR-D4 (F-0137): голос, вернувшийся отменой удаления, идёт в файл прежним блоком.
        restoredVoiceBlocks: m.restoredVoiceBlocks,
      })
      // JF7.4: the state the FILE will hold, named by the history step that produced it. Captured
      // here, before the request goes out — an edit made while it is in flight moves the model past
      // this id, and the reload must then keep the model instead of rebuilding on a stale document.
      const patchedAtStepId = m.historySteps[m.historySteps.length - 1]?.id ?? null
      const patchedAtCursor = m.historyCursor // F-0004: вторая половина теста «модель не двигалась»
      const patchedAtSignature = m.currentSignature // LER-D1 (F-0134): и третья — содержимое
      const written: OwnWrite = { path: fp, content: patched, stepId: patchedAtStepId, cursor: patchedAtCursor, signature: patchedAtSignature, inFlight: true }
      ownWrite = written
      let res: { readonly changed: boolean; readonly modifiedAtMs: number }
      try {
        res = await audioApi.saveEditorDocument({ path: fp, content: patched, expectedModifiedAtMs: doc.modifiedAtMs }, undefined, WRITE_REQUEST_OPTIONS)
      } catch (error) {
        // NP7.13: ответа нет — но запись могла ЛЕЧЬ (обрыв после rename, повтор POST получил 409 от
        // своего же первого экземпляра). Правду знает только диск.
        const onDisk = await ownWriteOnDisk(written)
        journalDiag('file write: ответа нет — сверка с диском', {
          error: error instanceof Error ? error.message : String(error),
          onDisk: onDisk === null ? 'unknown' : onDisk === false ? 'other content' : 'OUR content',
          atStep: String(patchedAtStepId),
        })
        if (onDisk === null) {
          // Диск не ответил тоже: судьбу выяснит следующий контакт — перезагрузка (её припаркуют и
          // сверят) или запись (её проверка mtime узнает своё содержимое).
          written.inFlight = false
          refreshKnownDocument(fp) // VBR-D3: что на диске — неизвестно
          throw error
        }
        if (onDisk === false) {
          // Не легла (или её уже перезаписали): запись больше не «своя». Припаркованная перезагрузка
          // идёт штатными сторожами — если там чужая правка, её поймает HELD. База mtime осталась на
          // документе, с которого запись строилась, — следующая запись сверится с ним.
          if (ownWrite === written) ownWrite = null
          refreshKnownDocument(fp) // VBR-D3: на диске не наше — перечитать
          if (parkedReload !== null) {
            parkedReload = null
            await useAudioStore().loadGnauralSchedule(fp, true, 'after-unanswered-write')
          }
          throw error
        }
        res = { changed: true, modifiedAtMs: onDisk }
      }
      journalDiag('file written', { changed: res.changed, atStep: String(patchedAtStepId), mtime: res.modifiedAtMs, wasMtime: doc.modifiedAtMs })
      lastKnownFileMtime = res.modifiedAtMs // our own write moves the baseline (JF1.2)
      if (filePath.value === fp) establishKnownDocument(fp, patched) // VBR-D3: на диске теперь ровно это
      // QF1: база mtime выше сдвинута ровно так же, как у первой попытки, — повтор идёт ЭТИМ ЖЕ путём.
      landed = true
      endWriteRetrySeries('written')
      // NP7.13: перезагрузка пришла РАНЬШЕ ответа и ждёт. Вероятнее всего, это наша запись; но поверх
      // неё могла лечь чужая, и старый порядок (уведомление до ответа) такую ловил диалогом HELD —
      // ослаблять это нельзя. Поэтому флаги post-save взводятся, только если диск всё ещё держит НАШЕ.
      if (parkedReload !== null) {
        const onDisk = await ownWriteOnDisk(written)
        parkedReload = null
        if (onDisk === false) {
          journalDiag('file written, но поверх легла ЧУЖАЯ запись — перезагрузка пойдёт как внешняя', { atStep: String(patchedAtStepId) })
          if (ownWrite === written) ownWrite = null
          refreshKnownDocument(fp) // VBR-D3: поверх нашей легла чужая — перечитать
          if (model.value === m && filePath.value === fp) await useAudioStore().loadGnauralSchedule(fp, true, 'after-own-write-overwritten')
          return res.changed ? 'saved' : 'unchanged'
        }
        if (onDisk !== null) lastKnownFileMtime = onDisk
      }
      if (ownWrite === written) ownWrite = null
      // shadow-model SM2.1: тень пишется СРАЗУ ПОСЛЕ файла и до перезагрузки. Порядок здесь —
      // содержание, а не стиль: сервер штампует тень хешем файла В МОМЕНТ ЗАПИСИ, поэтому запись
      // раньше сохранения дала бы хеш прошлого содержимого, а тень на следующем открытии сошла бы
      // за устаревшую. Ошибка записи тени не срывает сохранение: без тени всё работает как раньше,
      // просто идентификаторы перечеканятся (SM-D1).
      void writeProjectShadowFor(fp, m.toScheduleWithIds())
      if (model.value !== m || filePath.value !== fp) return 'skip' // switched mid-save: the new file loads itself
      const audio = useAudioStore()
      // UG2.1: the reload below is our own save round-trip — arm buildModel to carry the undo
      // history over (post-save rebase) instead of dropping it.
      postSaveMark = written
      await audio.loadGnauralSchedule(fp, true, 'post-save')
      return res.changed ? 'saved' : 'unchanged'
    } catch (error) {
      // QF1 (F-0070, QF-D1): отказ записи заводит повтор ЗДЕСЬ, а не у автозаписи: ручной флаш,
      // охранник смены голоса и выход идут сюда же, и правка, не легшая из-за них, тоже обязана
      // догнать файл сама. Повтор пишет то, что будет в модели к ТОМУ моменту, — saveEdits всегда
      // строит запись из текущей модели. Сменили файл или модель за время запроса — повторять нечего.
      // Поднятый по ходу конфликт (409 + припаркованная внешняя перезагрузка → HELD) серию не заводит:
      // дальше решает диалог (замечание критика 2).
      if (!landed && model.value === m && filePath.value === fp && fileConflict.value === null) noteWriteFailure(fp, error)
      throw error
    } finally {
      saving.value = false
    }
  }

  /**
   * NP7.13: лежит ли на диске ровно то, что унесла запись `aWrite`. Число — mtime файла (да, наша),
   * `false` — там другое содержимое (не легла или уже перезаписана), `null` — диск не ответил.
   * Сверка побайтная: запись помнит отправленный текст, и «похоже» здесь не бывает.
   */
  async function ownWriteOnDisk(aWrite: OwnWrite): Promise<number | false | null> {
    try {
      const doc = await audioApi.fetchEditorDocument(aWrite.path, undefined, WRITE_REQUEST_OPTIONS)
      return doc.content === aWrite.content ? doc.modifiedAtMs : false
    } catch {
      return null
    }
  }

  /**
   * NP7.13: перезагрузка припаркована, а записи, которая её держит, уже никто не выясняет — ответ
   * потерян, и в тот раз не ответил и диск. Сверяемся сейчас: наша — база mtime сдвигается, флаги
   * post-save взводятся за неё, и припаркованное идёт в buildModel как перезагрузка своей записи;
   * чужая — идёт штатными сторожами (HELD поймает внешнюю правку). Под `saving`: автозапись тем
   * временем ждёт, иначе две сверки одного файла разошлись бы в выводах.
   */
  async function settleUnansweredWrite(): Promise<void> {
    const write = ownWrite
    if (write === null || write.inFlight || saving.value) return
    saving.value = true
    try {
      const onDisk = await ownWriteOnDisk(write)
      journalDiag('parked reload: сверка своей записи с диском', {
        onDisk: onDisk === null ? 'unknown' : onDisk === false ? 'other content' : 'OUR content',
        atStep: String(write.stepId),
      })
      if (ownWrite !== write || onDisk === null) return // перечитали/сменили файл — или диск молчит снова
      ownWrite = null
      if (onDisk !== false) lastKnownFileMtime = onDisk
      const data = parkedReload
      parkedReload = null
      // Припаркованное — последнее, что приносил стор: каждая новая перезагрузка паркуется поверх.
      // Иначе (файл сменили) оно устарело, и флаги взводить не за что.
      if (data === null || data !== schedule.value) return
      if (onDisk !== false) postSaveMark = write
      aDeps.rebuild(data)
    } finally {
      saving.value = false
    }
  }

  // --- перестройка модели (buildModel слоя) спрашивает здесь, чья это перезагрузка -----------------------

  /** Отметка «это перезагрузка нашей записи» — ровно на одну перестройку, чьей бы та ни была. */
  function takePostSaveMark(): PostSaveMark | null {
    const mark = postSaveMark
    postSaveMark = null
    return mark
  }

  /**
   * NP7.13: наша запись в этот файл ещё не выяснена (ответ в пути или потерян), а перезагрузка
   * уже здесь — это почти наверняка уведомление о НАШЕЙ записи, обогнавшее ответ. Решать по ней
   * «своя/чужая» сейчас нечем: флаг post-save взводит только ответ, а дамп с моделью, ушедшей
   * вперёд, не совпадает ни с базой, ни с текущим — и уходил в HELD (ложный диалог), а без правок
   * в полёте — в полную перестройку с потерей истории. Перезагрузка паркуется до исхода записи:
   * дошёл ответ — её заменит перезагрузка post-save; ответа нет — решает сверка с диском.
   */
  function parkReload(aPath: string, aData: GnauralScheduleData): boolean {
    const m = model.value
    if (m === null || adoptExternalReload || ownWrite === null || ownWrite.path !== aPath) return false
    parkedReload = aData
    journalDiag('buildModel: PARKED — своя запись в этот файл ещё не выяснена', {
      inFlight: ownWrite.inFlight,
      steps: m.historySteps.length,
      cursor: m.historyCursor,
    })
    if (!ownWrite.inFlight) void settleUnansweredWrite()
    return true
  }

  /**
   * JF1.2 (JF-D9): a same-path reload with EXTERNAL content while the model holds unwritten
   * edits — rebuilding would drop them, and the pending auto-write would then overwrite the
   * external version. Hold the reload (keep the model, stash the data) until the owner
   * arbitrates; «перечитать» re-enters through adoptExternalReload.
   *
   * LER-D3 (F-0134): an OPEN transaction is an unwritten edit too — a live field edit (or a drag)
   * commits, and only then recomputes dirty, at its end; until then `isDirty` describes the state
   * before it. Rebuilding here dropped the typed value, and the form went on with its target's index
   * on the new model — a foreign point (the F-0134 mechanism by the other replacement site).
   */
  function holdExternalChange(aPath: string, aData: GnauralScheduleData): boolean {
    const m = model.value
    if (m === null || adoptExternalReload || !(m.isDirty || m.inTransaction)) return false
    fileConflict.value = { path: aPath, pendingData: aData }
    journalDiag('buildModel: HELD — external change vs unwritten edits (conflict raised)', { steps: m.historySteps.length, inTxn: m.inTransaction })
    endWriteRetrySeries('conflict') // QF1: дальше решает диалог, повторять нечего
    return true
  }

  /** Модель перестраивается (другой файл или принятая внешняя версия): всё, что знали о записи прежней, — забыть. */
  function startOver(aEditsLost: boolean): void {
    adoptExternalReload = false
    fileConflict.value = null // a rebuild supersedes any pending arbitration (file switch / clean adopt)
    lastKnownFileMtime = null
    // NP7.13: прежняя запись больше не «своя» для новой модели, и припаркованное относится к прошлой.
    ownWrite = null
    parkedReload = null
    // QF1: новая модель — серия отказов прежней кончилась.
    endWriteRetrySeries('rebuild', aEditsLost)
  }

  /**
   * F-0014 (владелец, 2026-08-10): «если в момент закрытия программы не закончилась запись журнала
   * на диск, то надо дождаться окончания записи и только потом выйти из программы».
   *
   * Довести до диска ВСЁ, что осталось незаписанным: сам файл (write-through идёт своим дебаунсом
   * в 250 мс — при мгновенном закрытии правка теряется вместе с журналом, измерено) и очередь
   * журнала. Ждать выход обязан обоих: запись файла тянет за собой теневую запись и журнальный
   * коммит, поэтому порядок здесь — файл, потом флаш очередей.
   */
  async function flushPendingWritesBeforeExit(): Promise<void> {
    await writePendingNow('exit')
    await flushPendingProjectWritesAwaited()
  }

  /**
   * QF1 (F-0070, замечание критика 5): то же доведение до диска перед ОПЕРАЦИЕЙ над файлом
   * («Сохранить как», «Переименовать»), но отказ не глотается. Копия читает ДИСК: незаписанная правка
   * в неё не попала бы, а редактор затем открыл бы копию — правки не осталось бы ни в копии, ни в
   * исходнике (только в журнале), и молча. Поэтому — `UnwrittenEditsError` с причиной, и операция
   * отказывает с понятной подписью (stores/project-name.ts).
   */
  async function flushPendingWritesBeforeOperation(): Promise<void> {
    const failure = await writePendingNow('operation')
    await flushPendingProjectWritesAwaited()
    if (failure !== null) throw new UnwrittenEditsError(failure.cause, failure.message)
  }

  /**
   * Дописать незаписанное СЕЙЧАС (выход, операция над файлом). null — файл догнал модель или писать
   * нечего; иначе — отказ последней попытки. «Занят» повторяется в пределах первых трёх пауз правила
   * (EXIT_BUSY_RETRY_BUDGET_MS, см. write-retry.ts — в бюджете выхода AppCore 7 с); прочее — нет: сеть
   * уже отработала свои попытки в resilient-request. Если не вышло, серия повторов продолжается
   * обычным порядком (её таймер оставлен заведённым последним отказом).
   */
  async function writePendingNow(aFor: 'exit' | 'operation'): Promise<WriteFailure | null> {
    // QF1: и дебаунс, и ждущий повтор отказавшей записи — дописываем сами, сейчас (F-0070: именно
    // выход и донёс правку до диска, когда повтора не было).
    cancelAutoWriteTimer()
    // Ждём уже идущее сохранение, потом дописываем то, что не успело начаться.
    // Срок — терпеливый (LAD2.5): запись, которой не хватает процессора, — не зависшая.
    let patience = true
    const stopWaiting = startPatientTimer(() => { patience = false }, SAVING_WAIT_MS)
    while (patience && saving.value) {
      await new Promise((aResolve) => setTimeout(aResolve, 50))
    }
    stopWaiting()
    if (!dirty.value) return null
    if (saving.value || fileConflict.value !== null) {
      // Запись идёт дольше ожидания или файл в арбитраже: правки в файле нет, и сказать это обязаны.
      return { kind: 'failed', cause: fileConflict.value !== null ? 'conflict' : 'internal', code: null, message: 'write still pending' }
    }
    journalDiag(aFor === 'exit' ? 'exit: незаписанная правка — дописываю файл перед выходом' : 'operation: незаписанная правка — дописываю файл перед операцией', {})
    // Пока дописываем здесь, автозапись не заводит параллельной попытки: правка, пришедшая в паузу,
    // будет записана следующей же попыткой этого цикла или, если он кончился, — дебаунсом после него.
    flushInProgress = true
    try {
      return await writePendingLoop(aFor)
    } finally {
      flushInProgress = false
      if (scheduleAfterFlush) {
        scheduleAfterFlush = false
        if (dirty.value && fileConflict.value === null) scheduleAutoWrite()
      }
    }
  }
  async function writePendingLoop(aFor: 'exit' | 'operation'): Promise<WriteFailure | null> {
    const startedAt = retryClock.now()
    for (let attempt = 1; ; attempt += 1) {
      let failure: WriteFailure | null = null
      try {
        const outcome = await saveEdits()
        if (outcome === 'conflict') failure = { kind: 'failed', cause: 'conflict', code: null, message: 'conflict' }
        else if (outcome === 'skip' && dirty.value) failure = { kind: 'failed', cause: 'internal', code: null, message: 'write skipped' }
        // LWW-D2 (F-0136): правка поля открылась, пока запись ждала документ, — запись её не закрывает
        // (это закрыло бы набор на середине), и операция над файлом отказывает с причиной, а не идёт
        // дальше на устаревшем файле. Выход: правку закроет штатный путь закрытия, отказ лишь в след.
        else if (outcome === 'deferred' && dirty.value) failure = { kind: 'failed', cause: 'internal', code: null, message: 'write deferred: a field edit is open' }
      } catch (error) {
        failure = describeWriteFailure(error)
      }
      if (failure === null) return null
      const pause = writeRetryDelayMs('busy', attempt)
      if (failure.kind !== 'busy' || retryClock.now() - startedAt + pause > EXIT_BUSY_RETRY_BUDGET_MS) return failure
      journalDiag('flush: файл занят — короткий повтор', { for: aFor, attempt, pauseMs: pause })
      // Пауза — на часах слоя (замок задаёт её явно); повтор серии, заведённый отказом, снимается:
      // дописываем здесь, одним циклом.
      cancelAutoWriteTimer()
      await new Promise<void>((aResolve) => { retryClock.setTimeout(aResolve, pause) })
      if (!dirty.value) return null
    }
  }

  // JF1.1: best-effort flush on unload — the async four-stage chain usually dies with the window,
  // and that is safe by design, with the safety split by provenance (F-0006/SHR-D1): the journal
  // commit (a fast POST with its own pagehide flush) survives, and the next open REPLAYS the
  // un-written tail to head when the shadow proves the file is our own last write — the healing
  // auto-write then rewrites the file. A file touched outside stays the truth instead (JF7.10).
  // So no keepalive contortions for a possibly multi-hundred-KB document body.
  // ET2.2: the listener belongs to THIS layer — one per tab — and leaves with it.
  if (typeof window !== 'undefined') {
    const onPageHide = (): void => {
      if (dirty.value && !saving.value) void saveEdits()
    }
    window.addEventListener('pagehide', onPageHide)
    if (getCurrentScope() !== undefined) onScopeDispose(() => window.removeEventListener('pagehide', onPageHide))
  }

  // ET2.2: слой уходит вместе со своей вкладкой (её заменили или закрыли). Ждущий повтор хозяина больше не
  // найдёт — серия кончается здесь же и так же, как кончил бы её сам повтор («owner gone»): плашка «повторяю…»
  // не висит за ушедшим слоем, и брошенная правка не исчезает молча. Таймеры дебаунса и повтора уходят с ней.
  if (getCurrentScope() !== undefined) {
    onScopeDispose(() => {
      endWriteRetrySeries('owner gone', true)
      disposed = true
      cancelAutoWriteTimer()
    })
  }

  return {
    saving,
    saveEdits,
    fileConflict,
    resolveFileConflict,
    writeRetryNotice,
    writeRetryAbandoned,
    scheduleAutoWrite,
    refreshKnownDocument,
    knownFileBlockOf,
    takePostSaveMark,
    parkReload,
    holdExternalChange,
    startOver,
    flushPendingWritesBeforeExit,
    flushPendingWritesBeforeOperation,
  }
}

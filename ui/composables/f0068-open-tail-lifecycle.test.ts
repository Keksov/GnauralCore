// ЗАМОК QF2 (F-0068, решение владельца QF-D7) — СЕКЦИИ ДОРОЖЕК И МИКСА ПОСЛЕ ДОГОНА ХВОСТА ЖУРНАЛА.
//
// ЧТО СТЕРЕЖЁТСЯ. При открытии догон хвоста (F-0006) ставит модель на голову журнала, если файл —
// наша последняя запись, а журнал ушёл дальше. Секции `gtrackLanes` и `mixExcluded` пишутся своим
// дебаунсом (500 мс) и могут отстать от журнала (250 мс): процесс упал между двумя отправками. Тогда
// после открытия голос, добавленный последним, жил без дорожки, а удалённый оставлял пустую дорожку и
// свой id в исключениях из микса (случай B — измерено на HEAD ccdfb0e, красное). Обратный случай A —
// секции доехали (выход с незаписанным файлом, F-0070) и несут правки вида, сделанные ПОСЛЕ шага:
// переиграть шаг поверх них значит эти правки стереть (замерено на предписанной сначала правке —
// исключение из микса и приглушение нового голоса пропадали). Различает A и B пометка позиции
// журнала в самой секции (lifecycle-section-stamp.ts): переигрываются только шаги ПОСЛЕ пометки.
//
// ОСНАСТКА. Два сеанса одного файла на НАСТОЯЩИХ модулях: композабл, модель, очередь журнала,
// очередь секций, voiceState. Подменён один шов — fetch, за которым маленький сервер проекта:
// секции, журнал с родителями и ссылками (как version-log-store: append по известному родителю,
// main двигает append, head — PUT ссылок, цепочка — от ссылки по родителям, новые первыми) и тень.
// Файл не пишется ни разу: часы автозаписи заморожены — «окно закрылось раньше, чем дописался
// файл». Тень при этом совпадает с файлом по построению (его байты не менялись после её записи).
// «Крах» — сервер перестаёт принимать всё, что шлёт умерший сеанс, а его отложенные записи
// сбрасываются в никуда до начала второго сеанса.
//
// Дисциплина общего прогона: pinia — только если активной нет; свой экземпляр композабла; стаб
// хранит и подтверждает лишь СВОЙ проект (QA-I66); экземпляры останавливаются, записи досылаются
// до ухода стаба.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import type { GTrackVoiceSpec } from './gtrack-model'
import { readLanesSection, readMixSection } from './lifecycle-section-stamp'
import { flushPendingProjectWrites, flushPendingProjectWritesAwaited } from './use-project'
import { useGtrackLanes } from './use-gtrack-lanes'
import { applyVoiceStateLifecycle, writeVoiceStatePatches } from './use-voice-state'
import type { WriteRetryClock } from './write-retry'

const FILE = 'C:/probe/f0068-open-tail-lifecycle.gnaural'
const PROJECT_ID = 'f0068-project'
const FILE_HASH = 'f0068hash'
const LANES = 'gtrackLanes'
const MIX = 'mixExcluded'
const VOICE_STATE = 'voiceState'

/** Три тональных голоса 0, 1, 2. Частоты нарочно свои (5xx): чужая модель не совпадёт случайно. */
const scheduleFixture = (): unknown => ({
  title: 'f0068',
  author: 'f0068',
  description: 'open replays the unwritten journal tail',
  totalTimeSec: 30,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 3,
  voices: [0, 1, 2].map((aVoiceId) => ({
    id: aVoiceId,
    type: 'binaural',
    typeIndex: 0,
    description: `voice ${aVoiceId}`,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 30,
    entryCount: 3,
    entries: [0, 1].map((aIndex) => ({
      startSec: aIndex * 15,
      endSec: (aIndex + 1) * 15,
      durationSec: 15,
      baseFreqStart: 500 + aVoiceId * 10 + aIndex,
      baseFreqEnd: 500 + aVoiceId * 10 + aIndex + 1,
      beatFreqHalfStart: 5,
      beatFreqHalfEnd: 5,
      volLStart: 1,
      volLEnd: 1,
      volRStart: 1,
      volREnd: 1,
    })),
  })),
})

const DOC_XML = `<?xml version="1.0"?>
<gnaural>
    <voicecount>3</voicecount>
    <totaltime>30</totaltime>
    <loops>1</loops>
${[0, 1, 2].map((aVoiceId) => `    <voice>
        <id>${aVoiceId}</id>
        <type>0</type>
        <description>voice ${aVoiceId}</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>3</entrycount>
        <entries>
            <entry duration="15" basefreq="${500 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="15" basefreq="${501 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="${502 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>`).join('\n')}
</gnaural>
`

const NEW_VOICE: GTrackVoiceSpec = {
  type: 'binaural',
  typeIndex: 0,
  description: 'добавленный голос',
  mono: false,
  color: null,
  audioFilePath: '',
  points: [
    { timeSec: 0, baseFreq: 300, beatFreqHalf: 4, volL: 1, volR: 1 },
    { timeSec: 30, baseFreq: 320, beatFreqHalf: 4, volL: 1, volR: 1 },
  ],
}

/** Раскладка проекта, открытого раньше, — в ФОРМЕ ДО QF-D7 (массив без пометки): по дорожке на голос. */
const LEGACY_LANES = [0, 1, 2].map((aVoiceId) => ({ id: aVoiceId + 1, voiceIds: [aVoiceId], modes: ['base'] }))

// ── Сервер проекта ─────────────────────────────────────────────────────────────────────────────

interface ServerCommit {
  readonly cid: string
  readonly parent: string | null
  readonly type: string
  readonly atMs: number
  readonly payload: unknown
  readonly seq: number
}

const server = {
  sections: new Map<string, unknown>(),
  commits: new Map<string, ServerCommit>(),
  refs: { main: null as string | null, head: null as string | null, tags: {} as Record<string, string> },
  shadow: null as { readonly schedule: unknown; readonly savedAtMs: number; readonly sourceHash: string } | null,
  /** «Процесс упал»: всё, что шлёт мёртвый сеанс, до сервера не доходит. */
  down: false,
  /** GAF1.1: секция, чтение которой отвечает «занят». */
  heldRead: null as string | null,
  seq: 0,
  /** Сколько записей каждой секции дошло — предпосылки ждут прихода записи, а не её содержимого. */
  writes: new Map<string, number>(),
}

const sectionWrites = (aName: string): number => server.writes.get(aName) ?? 0

function resetServer(aSections: Record<string, unknown>): void {
  server.sections = new Map(Object.entries(aSections))
  server.commits = new Map()
  server.refs = { main: null, head: null, tags: {} }
  server.shadow = null
  server.down = false
  server.heldRead = null
  server.writes = new Map()
}

function appendCommits(aCommits: readonly Omit<ServerCommit, 'seq'>[], aAdvanceMain: boolean): void {
  let last: string | null = null
  for (const commit of aCommits) {
    if (server.commits.has(commit.cid)) continue
    const parentKnown = commit.parent === null ? server.commits.size === 0 : server.commits.has(commit.parent)
    if (!parentKnown) break
    server.seq += 1
    server.commits.set(commit.cid, { ...commit, seq: server.seq })
    last = commit.cid
  }
  if (aAdvanceMain && last !== null) server.refs.main = last
}

function chainFrom(aFrom: string | null, aLimit: number | null): { commits: ServerCommit[]; hasMore: boolean } {
  const out: ServerCommit[] = []
  let cid = aFrom === 'main' ? server.refs.main : aFrom === 'head' ? server.refs.head : aFrom
  while (cid !== null) {
    const commit = server.commits.get(cid)
    if (commit === undefined) break
    if (aLimit !== null && out.length >= aLimit) return { commits: out, hasMore: true }
    out.push(commit)
    cid = commit.parent
  }
  return { commits: out, hasMore: false }
}

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

const projectInfo = (): unknown => ({
  id: PROJECT_ID,
  dir: 'C:/probe/projects/f0068',
  source: { path: FILE, name: 'f0068-open-tail-lifecycle.gnaural', bytes: 900, mtimeMs: 1000, hash: FILE_HASH },
  sourceStatus: 'ok',
  createdAt: '2026-10-05',
  updatedAt: '2026-10-05',
  sections: [...server.sections.keys()],
  undoJournalBytes: null,
  projectBytes: 0,
})

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

beforeAll(() => {
  if (getActivePinia() === undefined) setActivePinia(createPinia())
  console.info = () => { /* синглтоны говорливы; проверки читают состояние */ }
  console.warn = () => { /* деградация транспортов — не предмет замка */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string; body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    const method = aInit?.method ?? 'GET'
    const body = (): Record<string, unknown> => JSON.parse(String(aInit?.body ?? '{}')) as Record<string, unknown>
    const query = (aName: string): string | null => new URL(url, 'http://x').searchParams.get(aName)
    if (url.includes('/api/audio/editor?')) return json({ filePath: FILE, content: DOC_XML, modifiedAtMs: 1000 })
    if (url.includes('/api/audio/schedule')) return json(scheduleFixture())
    if (url.includes('/api/projects/open')) return json(projectInfo())
    if (url.includes('/api/projects/shadow')) {
      if (method === 'POST') {
        const b = body()
        if (b.id === PROJECT_ID && !server.down) {
          server.shadow = { schedule: b.schedule, savedAtMs: Date.now(), sourceHash: FILE_HASH }
        }
        return json({ id: String(b.id), sourceHash: FILE_HASH })
      }
      const own = query('id') === PROJECT_ID
      // Файл не писался ни разу, значит хеш на диске — тот, которым штампована тень.
      return json({
        id: query('id'),
        shadow: own ? server.shadow : null,
        currentHash: FILE_HASH,
        currentBytes: 900,
        matchesSource: own && server.shadow !== null,
      })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      const batch = body() as { id?: string; commits?: Omit<ServerCommit, 'seq'>[]; advanceMain?: boolean }
      const commits = batch.commits ?? []
      if (batch.id === PROJECT_ID && !server.down) appendCommits(commits, batch.advanceMain === true)
      // QA-I66: подтверждаем ровно принятую пачку — иначе очередь пересылает её до конца прогона.
      return json({
        id: String(batch.id ?? PROJECT_ID),
        appended: commits.length,
        skipped: 0,
        rejectedFrom: null,
        refs: { ...server.refs },
      })
    }
    if (url.includes('/api/projects/undo-log/refs')) {
      const b = body() as { id?: string; head?: string | null; main?: string | null }
      if (b.id === PROJECT_ID && !server.down) {
        if (b.head !== undefined) server.refs.head = b.head
        if (b.main !== undefined) server.refs.main = b.main
      }
      return json({ id: String(b.id), refs: { ...server.refs } })
    }
    if (url.includes('/api/projects/undo-log/branches')) return json({ id: query('id'), branches: [] })
    if (url.includes('/api/projects/undo-log?')) {
      if (query('id') !== PROJECT_ID) {
        return json({ id: query('id'), commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
      }
      const limit = query('limit')
      const chain = chainFrom(query('from') ?? 'main', limit === null ? null : Number(limit))
      return json({ id: PROJECT_ID, commits: chain.commits, refs: { ...server.refs }, hasMore: chain.hasMore })
    }
    if (url.includes('/api/projects/section')) {
      if (method === 'POST') {
        const b = body() as { id?: string; name?: string; value?: unknown }
        if (b.id === PROJECT_ID && typeof b.name === 'string' && !server.down) {
          if (b.value === null || b.value === undefined) server.sections.delete(b.name)
          else server.sections.set(b.name, b.value)
          server.writes.set(b.name, (server.writes.get(b.name) ?? 0) + 1)
        }
        return json(projectInfo())
      }
      const name = query('name') ?? ''
      const own = query('id') === PROJECT_ID
      if (own && name === server.heldRead) {
        return new Response(JSON.stringify({ error: 'project file is held by another process (EBUSY)' }), { status: 503 })
      }
      return json({ id: query('id'), name, value: own ? (server.sections.get(name) ?? null) : null })
    }
    return json({})
  }) as typeof fetch
})

const scopes: EffectScope[] = []

afterEach(async () => {
  server.down = false
  await flushPendingProjectWritesAwaited(2000)
  for (const scope of scopes.splice(0)) scope.stop()
})

afterAll(async () => {
  await flushPendingProjectWritesAwaited(2000)
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

// Срок КОРОЧЕ собственного срока теста: падение должно назвать, чего не дождались.
const until = async (aCond: () => boolean, aWhat: string, aMs = 3000): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aCond()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${aMs} мс: ${aWhat}`)
    await new Promise((aResolve) => setTimeout(aResolve, 10))
  }
}

/** Часы автозаписи, которые не идут: файл не пишется ни разу (окно закрылось раньше записи). */
const frozenClock: WriteRetryClock = {
  now: () => Date.now(),
  setTimeout: () => null,
  clearTimeout: () => undefined,
}

const openSession = async () => {
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  scopes.push(scope)
  const g = scope.run(() => useGtrackLanes(scheduleRef, pathRef, { writeRetryClock: frozenClock }))!
  pathRef.value = FILE
  scheduleRef.value = scheduleFixture() as GnauralScheduleData
  await nextTick()
  return { g, scope }
}

type Gtracks = Awaited<ReturnType<typeof openSession>>['g']

/** Раскладка как «id дорожки:[голоса]», в порядке списка. */
const layoutOf = (aLanes: readonly { id: number; voiceIds: readonly number[] }[]): string =>
  aLanes.map((l) => `${l.id}:[${l.voiceIds.join(',')}]`).join(' ')
const layout = (g: Gtracks): string => layoutOf(g.lanes.value)
/** Секции на сервере — тем же чтением, что у продакшена (обе формы). */
const storedLanes = () => readLanesSection(server.sections.get(LANES))
const storedLayout = (): string => {
  const lanes = storedLanes().lanes
  return lanes === null ? 'нет секции' : layoutOf(lanes as { id: number; voiceIds: number[] }[])
}
const storedMix = () => readMixSection(server.sections.get(MIX))
const sectionMix = (): string => {
  const excluded = storedMix().excluded
  return excluded === null ? 'нет секции' : `[${[...(excluded as number[])].sort((a, b) => a - b).join(',')}]`
}
const voiceIds = (g: Gtracks): number[] => g.voices.value.map((v) => v.id)
const lastStepId = (g: Gtracks): string => {
  const m = g.model.value!
  return m.historySteps[m.historyCursor - 1]!.id
}

/** Сеанс 1 открыт: его открытие кончается записью тени (миграция SM4.1) в том же проходе, что и секции. */
const openLive = async () => {
  const live = await openSession()
  await until(() => server.shadow !== null, 'сеанс 1 открылся (тень записана)')
  return live
}

/** Шаг лёг в журнал на сервере, и head указывает на него. */
const stepLanded = async (aStepId: string): Promise<void> => {
  await until(() => server.commits.has(aStepId) && server.refs.head === aStepId, `шаг ${aStepId} лёг в журнал, head на нём`)
}

/**
 * Предыстория случая B: журнал уже укоренён правкой точки, и секции записаны ПОСЛЕ неё — значит,
 * помечены настоящей позицией журнала (секция, написанная до первой правки, помечена null: позиции
 * у журнала ещё нет). Возвращает id этой правки — пометку, на которой секции и застрянут.
 *
 * Ждём ПРИХОДА записи (счётчик), а не пометки: на коде до QF-D7 пометки нет вовсе, и замок обязан
 * дойти до своего предмета — расхождения после открытия, — а не упасть на предпосылке. Что пометка
 * равна позиции показанного состояния, стережёт отдельный тест ниже.
 */
const prehistory = async (g: Gtracks, aExclude: readonly number[]): Promise<string> => {
  const lanesWrites = sectionWrites(LANES)
  const mixWrites = sectionWrites(MIX)
  const target = g.getVoice(0)!.points[1]!
  expect(g.applyPointEdit({ voiceId: 0, pointIndex: 1 }, {
    timeSec: target.timeSec,
    baseFreq: target.baseFreq + 7,
    beatFreqHalf: target.beatFreqHalf,
    volL: target.volL,
    volR: target.volR,
  })).toBe(true)
  const editId = lastStepId(g)
  await stepLanded(editId)
  g.setLaneMode(1, 'base') // правка вида: дорожки переписываются с пометкой
  for (const id of aExclude) g.setVoiceInMix(id, false)
  await until(() => sectionWrites(LANES) > lanesWrites, 'дорожки записаны после правки точки')
  if (aExclude.length > 0) await until(() => sectionWrites(MIX) > mixWrites, 'микс записан после правки точки')
  return editId
}

/** Крах: сеанс умирает, всё, что он не успел отправить, на сервер не попадает. */
const crash = (aScope: EffectScope): void => {
  server.down = true
  flushPendingProjectWrites() // отложенные записи уходят «в никуда» — очередь чиста к сеансу 2
  aScope.stop()
  scopes.splice(scopes.indexOf(aScope), 1)
}

/** Штатное закрытие (выход ждёт секции и журнал, F-0014); файл так и не записан. */
const closeWithUnwrittenFile = async (aScope: EffectScope): Promise<void> => {
  await flushPendingProjectWritesAwaited(2000)
  aScope.stop()
  scopes.splice(scopes.indexOf(aScope), 1)
}

const reopen = async (aExpectVoices: number[]) => {
  server.down = false
  const second = await openSession()
  await until(() => second.g.undoSteps.value.length > 0, 'сеанс 2 принял журнал')
  // ПРЕДПОСЫЛКА находки: догон хвоста СЛУЧИЛСЯ — модель на голове журнала, а не на файле.
  expect(voiceIds(second.g)).toEqual(aExpectVoices)
  await applyVoiceStateLifecycle(FILE, undefined, 'redo') // барьер очереди voiceState
  await flushPendingProjectWritesAwaited(2000)
  return second.g
}

describe('F-0068 (B): секции отстали от журнала — догоняются следом шагов после своей пометки', () => {
  test('добавленный голос получает свою дорожку; его приглушение (voiceState) не переигрывается', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [], [VOICE_STATE]: {} })
    const live = await openLive()
    await prehistory(live.g, [])
    expect(live.g.addVoice(NEW_VOICE, { modes: ['base'], soloMode: 'off' })).toBe(3)
    const liveLayout = layout(live.g)
    // voiceState пишется НЕМЕДЛЕННО — приглушение нового голоса доезжает раньше журнала. Переигрывание
    // добавления по voiceState вычистило бы его (NP5.5: новый голос не наследует ничего).
    await writeVoiceStatePatches(FILE, [{ voiceId: 3, muted: true }], null)
    await stepLanded(lastStepId(live.g))
    // ПРЕДПОСЫЛКА (B): журнал знает шаг, секция — нет (дебаунс секции ещё не истёк).
    expect(storedLayout()).toBe('1:[0] 2:[1] 3:[2]')
    crash(live.scope)

    const g = await reopen([0, 1, 2, 3])
    expect(layout(g)).toBe(liveLayout) // на HEAD: «1:[0] 2:[1] 3:[2]» — голос 3 без дорожки
    // Секция догнана и помечена показанной позицией: следующее открытие уже ничего не переигрывает.
    await until(() => storedLayout() === liveLayout, 'догнанная раскладка легла в секцию')
    expect(storedLanes().journalAt).toBe(server.refs.head)
    expect(server.sections.get(VOICE_STATE)).toEqual({ 3: { muted: true } })
  }, 15000)

  test('удалённый исключённый голос уносит дорожку и исключение из микса', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [] })
    const live = await openLive()
    await prehistory(live.g, [2])
    expect(sectionMix()).toBe('[2]')
    expect(live.g.removeVoice(2)).toBe(true)
    const liveLayout = layout(live.g)
    await stepLanded(lastStepId(live.g))
    expect(storedLayout()).toBe('1:[0] 2:[1] 3:[2]')
    expect(sectionMix()).toBe('[2]')
    crash(live.scope)

    const g = await reopen([0, 1])
    expect(layout(g)).toBe(liveLayout) // на HEAD: «1:[0] 2:[1] 3:[]» — пустая дорожка удалённого
    await until(() => sectionMix() === '[]', 'исключение удалённого голоса ушло из секции') // на HEAD: «[2]» навсегда
  }, 15000)

  // ОБРАТНЫЙ ПУТЬ (сценарий S3 критика): пометка секции ВПЕРЕДИ показанной позиции. Живой путь
  // владельца — добавил голос и сразу Ctrl+Z / откат в панели журнала: head уехал назад, а секция с
  // отменой — на дебаунсе, и процесс упал. Догоняет её ход `undo` того же шага.
  test('откат добавления до записи секции: дорожка ушедшего голоса не остаётся пустой', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [] })
    const live = await openLive()
    const editId = await prehistory(live.g, [])
    expect(live.g.addVoice(NEW_VOICE, { modes: ['base'], soloMode: 'off' })).toBe(3)
    const addId = lastStepId(live.g)
    await stepLanded(addId)
    await until(() => storedLanes().journalAt === addId, 'секция помечена добавлением')
    expect(live.g.rollbackToCursor(1)).toBe(true)
    const liveLayout = layout(live.g)
    await until(() => server.refs.head === editId, 'head вернулся на правку точки')
    // ПРЕДПОСЫЛКА: секция ВПЕРЕДИ head — с дорожкой голоса, которого после отката нет.
    expect(storedLayout()).toBe('1:[0] 2:[1] 3:[2] 4:[3]')
    expect(storedLanes().journalAt).toBe(addId)
    crash(live.scope)

    const g = await reopen([0, 1, 2])
    expect(layout(g)).toBe(liveLayout) // без обратного пути: «… 4:[]» — пустая дорожка ушедшего голоса
    await until(() => storedLanes().journalAt === editId, 'догнанная секция помечена показанной позицией')
    expect(storedLayout()).toBe(liveLayout)
  }, 15000)

  // Замечание 2 критика (S7): след догоняет только раскладку, взятую из помеченной секции. Пустая
  // секция («все дорожки убраны») — прежнее поведение: умолчание на экране, секция не переписана.
  test('пустая секция: умолчание на экране, след не переигрывается, умолчание в проект не сеется', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [] })
    const live = await openLive()
    await prehistory(live.g, [])
    for (const id of live.g.lanes.value.map((l) => l.id)) live.g.removeLane(id)
    await until(() => storedLanes().lanes?.length === 0, 'пустая секция легла')
    const emptyStamp = storedLanes().journalAt
    expect(live.g.addVoice(NEW_VOICE, { modes: ['base'], soloMode: 'off' })).toBe(3)
    await stepLanded(lastStepId(live.g))
    crash(live.scope)

    const g = await reopen([0, 1, 2, 3])
    // Умолчание — по голосам ФАЙЛА (первая краска до догона), как и до QF-D7.
    expect(layout(g)).toBe('1:[0] 2:[1] 3:[2]')
    await flushPendingProjectWritesAwaited(2000)
    expect(server.sections.get(LANES)).toEqual({ lanes: [], journalAt: emptyStamp })
  }, 15000)
})

describe('F-0068 (A): секции доехали — правки вида после шага не переигрываются поверх', () => {
  test('исключение из микса и приглушение нового голоса переживают открытие', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [], [VOICE_STATE]: {} })
    const live = await openLive()
    expect(live.g.addVoice(NEW_VOICE, { modes: ['base'], soloMode: 'off' })).toBe(3)
    const liveLayout = layout(live.g)
    await stepLanded(lastStepId(live.g))
    // Правки вида — не шаги журнала: исключить новый голос из микса, приглушить его.
    live.g.setVoiceInMix(3, false)
    await writeVoiceStatePatches(FILE, [{ voiceId: 3, muted: true }], null)
    await closeWithUnwrittenFile(live.scope)
    expect(storedLayout()).toBe(liveLayout)
    expect(sectionMix()).toBe('[3]')

    const g = await reopen([0, 1, 2, 3])
    expect(layout(g)).toBe(liveLayout)
    expect(g.isVoiceInMix(3)).toBe(false)
    expect(sectionMix()).toBe('[3]')
    expect(server.sections.get(VOICE_STATE)).toEqual({ 3: { muted: true } })
  }, 15000)

  // GAF1.1 (F-0167, GAF-D4): секция не прочиталась, и шаг журнала сделан, ПОКА она ждала. Прочиталась —
  // пометка велит переиграть этот шаг, но исключение нового голоса поставлено после него.
  test('голос добавлен и исключён, пока секция микса не читалась: записанное и правка целы', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [] })
    const live = await openLive()
    await prehistory(live.g, [1])
    await closeWithUnwrittenFile(live.scope)
    expect(sectionMix()).toBe('[1]')

    server.heldRead = MIX
    const second = await openSession()
    await until(() => second.g.undoSteps.value.length > 0, 'сеанс 2 принял журнал')
    expect(second.g.isVoiceInMix(1)).toBe(true) // предпосылка: записанное исключение ещё не прочитано
    expect(second.g.addVoice(NEW_VOICE, { modes: ['base'], soloMode: 'off' })).toBe(3)
    second.g.setVoiceInMix(3, false)
    await stepLanded(lastStepId(second.g))
    expect(sectionMix()).toBe('[1]')

    server.heldRead = null
    await until(() => !second.g.isVoiceInMix(1), 'секция прочиталась сама')
    expect(second.g.isVoiceInMix(3)).toBe(false)
    await flushPendingProjectWritesAwaited(2000)
    expect(sectionMix()).toBe('[1,3]')
  }, 15000)
})

describe('F-0068 (QF-D7): пометка — позиция ПОКАЗАННОГО состояния', () => {
  // Секция пишется, когда МЕНЯЕТСЯ: шаг, не тронувший её, пометку не двигает (и переигрывать его
  // нечего — след его в этой секции пуст). Поэтому жест — удаление ИСКЛЮЧЁННОГО голоса: каждый ход
  // по нему меняет обе секции.
  test('жест, отмена, повтор и откат журнала пишут секции с той же позицией, на которой стоит head', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [2] })
    const live = await openLive()
    const g = live.g
    const sameAsHead = async (aWhat: string): Promise<void> => {
      await until(
        () => server.refs.head !== null && storedLanes().journalAt === server.refs.head && storedMix().journalAt === server.refs.head,
        aWhat + ': секции помечены позицией head',
      )
      const head = server.refs.head
      expect(head).not.toBeNull()
      // Имя хода — в самом сравнении: в отчёте о падении видно, на каком ходу разошлось.
      expect({ move: aWhat, lanes: storedLanes().journalAt, mix: storedMix().journalAt })
        .toEqual({ move: aWhat, lanes: head, mix: head })
    }
    expect(g.removeVoice(2)).toBe(true)
    await sameAsHead('удаление')
    g.undoEdit()
    await sameAsHead('отмена')
    g.redoEdit()
    await sameAsHead('повтор')
    expect(g.rollbackToCursor(0)).toBe(true)
    await sameAsHead('откат журнала')
  }, 15000)
})

describe('F-0068 (QF-D7): безопасный откат к прежнему поведению', () => {
  test('секции старой формы (массив без пометки) читаются как прежде; первая запись — уже новая форма', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [1] })
    const live = await openLive()
    const g = live.g
    expect(layout(g)).toBe('1:[0] 2:[1] 3:[2]')
    expect(g.isVoiceInMix(1)).toBe(false)
    expect(Array.isArray(server.sections.get(LANES))).toBe(true) // открытие форму не переписывает

    expect(g.removeVoice(1)).toBe(true)
    const stepId = lastStepId(g)
    await until(() => storedLanes().journalAt === stepId && storedMix().journalAt === stepId, 'первая запись после жеста')
    expect(server.sections.get(LANES)).toEqual({ lanes: expect.any(Array), journalAt: stepId })
    expect(server.sections.get(MIX)).toEqual({ excluded: [], journalAt: stepId })
  }, 15000)

  test('пометки нет в журнале (сборка мусора, журнал очищен) — секция берётся как есть, ничего не переигрывается', async () => {
    resetServer({ [LANES]: LEGACY_LANES, [MIX]: [] })
    const live = await openLive()
    await prehistory(live.g, [])
    expect(live.g.addVoice(NEW_VOICE, { modes: ['base'], soloMode: 'off' })).toBe(3)
    await stepLanded(lastStepId(live.g))
    crash(live.scope)
    // Та же картина B, но пометка называет коммит, которого в журнале нет.
    const lanes = storedLanes().lanes
    server.sections.set(LANES, { lanes, journalAt: 'gc-collected-cid' })
    const before = storedLayout()

    const g = await reopen([0, 1, 2, 3])
    // Прежнее поведение: секция разобрана по голосам головы, след шага НЕ переигран и секция не переписана.
    expect(layout(g)).toBe(before)
    expect(storedLanes().journalAt).toBe('gc-collected-cid')
  }, 15000)
})

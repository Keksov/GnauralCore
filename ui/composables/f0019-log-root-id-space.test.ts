// F-0019 (владелец, 2026-08-11, приёмка A2 на wakeup.gnaural): «После повторного запуска программы,
// внизу всплывает тостер с сообщением "Журнал не смог применить этот шаг: он записан для другого
// состояния трека. Состояние не изменено — трек цел." и журнал пуст».
//
// Измерено по его же логу и по файлам проекта, а не выведено рассуждением:
//   корень журнала (снимок) — точки qmsp3qsb7-*, 36 штук;
//   первая дельта поверх него — точки qmsp3mpvy-*, 16 штук;
//   тень (schedule-shadow.json) — qmsp3mpvy-*, те же 16 из 16.
//   пересечение корень∩дельта = 0.
// То есть корень записан в пространстве идентификаторов, которое умерло за миг до первой правки:
// buildModel снимает базу со свежечеканенными id, а сразу за ним тень пересаживает модель в СВОИ id.
// Пока лог не пуст, база берётся из плана усыновления и всё сходится; при пустом логе именно эта
// база становится КОРНЕМ — и журнал мёртв, но узнаётся это только на следующем запуске.
//
// Замок держит оба рубежа: причину (пересадка обязана пере-приколоть базу) и сторожа перед диском
// (корень в чужом пространстве id не уезжает на сервер).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { scheduleContentSignature } from './gtrack-model'
import { useGtrackLanes } from './use-gtrack-lanes'
import { baseSharesPointIdentity } from './undo-log-sync'

const FILE = 'C:/probe/f0019-wakeup.gnaural'
const PROJECT_ID = 'f0019-project'
/** Пространство идентификаторов ТЕНИ — то, в котором окажется модель и, значит, все дельты. */
const SHADOW_PREFIX = 'shadow-'

const ENTRY_COUNT = 4

const scheduleFixture = (): unknown => ({
  title: 'wakeup-like',
  author: 'probe',
  description: 'f0019',
  totalTimeSec: 40,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 1,
  voices: [
    {
      id: 0,
      type: 'binaural',
      typeIndex: 0,
      description: 'BinauralBeat Tone Voice',
      hidden: false,
      muted: false,
      mono: false,
      color: null,
      audioFilePath: '',
      totalDurationSec: 40,
      entryCount: ENTRY_COUNT,
      entries: [0, 1, 2, 3].map((aIndex) => ({
        startSec: aIndex * 10,
        endSec: (aIndex + 1) * 10,
        durationSec: 10,
        baseFreqStart: 200 + aIndex * 10,
        baseFreqEnd: 200 + (aIndex + 1) * 10,
        beatFreqHalfStart: 5,
        beatFreqHalfEnd: 5,
        volLStart: 1,
        volLEnd: 1,
        volRStart: 1,
        volREnd: 1,
      })),
    },
  ],
})

/** Тень: то же содержимое, но с СОБСТВЕННЫМИ идентификаторами точек (как после SM3.1). */
const shadowSchedule = (): unknown => {
  const data = scheduleFixture() as { voices: { entries: Record<string, unknown>[] }[] }
  data.voices[0]!.entries = data.voices[0]!.entries.map((aEntry, aIndex) => ({
    ...aEntry,
    pointId: `${SHADOW_PREFIX}${aIndex}`,
    pointSerial: aIndex + 1,
    // BM-D2: у последней записи есть и хвостовой id — точек на одну больше, чем сегментов.
    ...(aIndex === ENTRY_COUNT - 1
      ? { endPointId: `${SHADOW_PREFIX}${ENTRY_COUNT}`, endPointSerial: ENTRY_COUNT + 1 }
      : {}),
  }))
  return data
}

const DOC_XML = `<?xml version="1.0"?>
<gnaural>
    <voicecount>1</voicecount>
    <totaltime>40</totaltime>
    <loops>1</loops>
    <voice>
        <id>0</id>
        <type>0</type>
        <description>BinauralBeat Tone Voice</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>5</entrycount>
        <entries>
            <entry duration="10" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="210" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="220" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="230" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="240" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
</gnaural>
`

/** Отравленный лог владельца в миниатюре: корень в одном пространстве id, дельта — в другом. */
let poisonedChain = false
const poisonedCommits = (): unknown[] => {
  const schedule = scheduleFixture() as GnauralScheduleData & { voices: { entries: Record<string, unknown>[] }[] }
  schedule.voices[0]!.entries = schedule.voices[0]!.entries.map((aEntry, aIndex) => ({
    ...aEntry,
    pointId: `dead-${aIndex}`,
    ...(aIndex === ENTRY_COUNT - 1 ? { endPointId: `dead-${ENTRY_COUNT}` } : {}),
  }))
  const point = (aOver: Record<string, unknown> = {}): unknown =>
    ({ timeSec: 10, baseFreq: 210, beatFreqHalf: 5, volL: 1, volR: 1, id: 'other-1', ...aOver })
  return [
    {
      seq: 2,
      cid: 'd-poison',
      parent: 's-poison',
      type: 'delta',
      atMs: 2,
      payload: {
        kind: 'point-edit',
        label: 'BinauralBeat Tone Voice',
        voices: [{
          voiceId: 0,
          description: 'BinauralBeat Tone Voice',
          // Идентификатор из ЧУЖОГО пространства — воспроизведение обязано отказаться.
          points: [{ id: 'other-1', before: point(), beforeIndex: 1, after: point({ baseFreq: 217 }), afterIndex: 1 }],
        }],
      },
    },
    {
      seq: 1,
      cid: 's-poison',
      parent: null,
      type: 'snapshot',
      atMs: 1,
      payload: { sig: scheduleContentSignature(schedule, []), schedule },
    },
  ]
}

interface AppendedBatch {
  readonly id?: string
  readonly commits: { type: string; payload: unknown; cid: string; parent: string | null }[]
}
const appended: AppendedBatch[] = []

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

beforeAll(() => {
  console.info = () => { /* синглтоны рассказывают о себе; проверки читают состояние, не текст */ }
  console.warn = () => { /* сторож честно кричит в консоль — здесь это шум */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor?')) {
      return json({ filePath: FILE, content: DOC_XML, modifiedAtMs: 1000 })
    }
    if (url.includes('/api/audio/schedule')) return json(scheduleFixture())
    if (url.includes('/api/projects/open')) {
      return json({
        id: PROJECT_ID,
        dir: 'C:/probe/projects/f0019',
        source: { path: FILE, name: 'f0019.gnaural', bytes: 4686, mtimeMs: 1000, hash: 'b378bcf578ff' },
        sourceStatus: 'ok',
        createdAt: '2026-08-11',
        updatedAt: '2026-08-11',
        sections: [],
        undoJournalBytes: null,
        projectBytes: 0,
      })
    }
    if (url.includes('/api/projects/shadow')) {
      // Тень СОВПАДАЕТ с источником — значит модель обязана переехать в её идентификаторы.
      return json({
        id: PROJECT_ID,
        matchesSource: true,
        currentHash: 'b378bcf578ff',
        currentBytes: 4686,
        shadow: { schedule: shadowSchedule(), savedAtMs: 2000, sourceHash: 'b378bcf578ff' },
      })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      const batch = JSON.parse(String(aInit?.body ?? '{}')) as AppendedBatch
      // СОБИРАЕМ ТОЛЬКО СВОЙ ПРОЕКТ: через тот же глобальный fetch в наборе идут очереди чужих
      // файлов, и оракул ниже (`find(type === 'snapshot')`) обязан смотреть на свой трафик.
      if (batch.id === PROJECT_ID) appended.push(batch)
      // ПОДТВЕРЖДАЕМ РОВНО СТОЛЬКО, СКОЛЬКО ПРИНЯЛИ. `appended: 0` не снимает пачку с очереди
      // (dropAcknowledgedUndoLogCommits режет по appended+skipped), и очередь — `pendingUndoLog` в
      // use-project — модуль на весь прогон bun: неподтверждённая пачка пересылалась по таймеру до
      // конца прогона и приезжала в стабы СЛЕДУЮЩИХ файлов. Так корневой снимок этого замка
      // (basefreq 210…240) оказывался в `appended` замка QA-I08 и красил его.
      return json({
        id: PROJECT_ID,
        appended: (batch.commits ?? []).length,
        skipped: 0,
        rejectedFrom: null,
        refs: { main: null, head: null, tags: {} },
      })
    }
    if (url.includes('/api/projects/undo-log')) {
      // ПУСТОЙ лог — условие, при котором базовый снимок становится корнем; отравленный — условие,
      // при котором усыновление отказывает и до F-0019 всплывал тостер.
      return json(poisonedChain
        ? { id: PROJECT_ID, commits: poisonedCommits(), refs: { main: 'd-poison', head: 'd-poison', tags: {} }, hasMore: false }
        : { id: PROJECT_ID, commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
    }
    if (url.includes('/api/projects/section')) return json({ id: PROJECT_ID, section: null })
    if (url.includes('/api/ui-diag')) {
      if (process.env.F0019_TRAIL === '1') originalInfo(`[trail] ${String(aInit?.body ?? '').slice(0, 400)}`)
      return json({})
    }
    return json({})
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

describe('F-0019: корень журнала пишется в том же пространстве id, что и дельты', () => {
  test('после пересадки идентификаторов тенью корень и первая дельта знают одни и те же точки', async () => {
    // СВОЙ экземпляр композабла, а не общий синглтон: тот привязан к стору первого загрузившегося
    // тестового файла, и в полном прогоне открытие ЭТОГО файла до него просто не доходит (замок
    // тогда молча проверял чужую модель — поймано на первом же полном прогоне).
    setActivePinia(createPinia())
    const scheduleRef = ref<GnauralScheduleData | null>(null)
    const pathRef = ref<string | null>(null)
    const scope = effectScope(true)
    const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
    pathRef.value = FILE
    scheduleRef.value = scheduleFixture() as GnauralScheduleData
    await nextTick()
    // Открытие проекта (тень + цепочка) идёт асинхронно — дождаться, иначе проверим не тот момент.
    await new Promise((aResolve) => setTimeout(aResolve, 400))

    const voiceId = gtracks.model.value!.schedule.voices[0]!.id
    const laneId = gtracks.lanes.value.find((l) => l.voiceIds.includes(voiceId))?.id ?? gtracks.lanes.value[0]!.id
    const pointIds = (): string[] => gtracks.getVoice(voiceId)!.points.map((p) => p.id)
    // Предпосылка сценария: тень действительно пересадила модель в свои идентификаторы.
    expect(pointIds().some((aId) => aId.startsWith(SHADOW_PREFIX))).toBe(true)

    appended.length = 0
    // Жест владельца — правка СУЩЕСТВУЮЩЕЙ точки (у него это был драг): её id уже есть в состоянии,
    // поэтому корень обязан его знать. Вставка для этой проверки не годится — у новой точки id новый
    // по определению, и пересечение с корнем пусто законно.
    const target = gtracks.getVoice(voiceId)!.points[1]!
    expect(gtracks.applyPointEdit({ voiceId, pointIndex: 1 }, {
      timeSec: target.timeSec,
      baseFreq: target.baseFreq + 7,
      beatFreqHalf: target.beatFreqHalf,
      volL: target.volL,
      volR: target.volR,
    })).toBe(true)
    void laneId
    await new Promise((aResolve) => setTimeout(aResolve, 600)) // дебаунс очереди коммитов

    const commits = appended.flatMap((aBatch) => aBatch.commits ?? [])
    const snapshot = commits.find((aCommit) => aCommit.type === 'snapshot')
    const delta = commits.find((aCommit) => aCommit.type === 'delta')
    expect(snapshot).toBeDefined() // пустой лог укореняется снимком
    // Шаг обязан лежать в логе И чалиться прямо за корень. Если сторож перед диском поймал чужое
    // пространство id, он укоренит журнал живым состоянием и дельту не отправит — журнал будет жив,
    // но шаг потерян. Здесь этого быть не должно: причина починена выше по течению.
    expect(delta).toBeDefined()
    expect(delta!.parent).toBe(snapshot!.cid)

    const snapIds = ((snapshot!.payload as { schedule?: { voices?: { entries?: { pointId?: string }[] }[] } }).schedule?.voices ?? [])
      .flatMap((aVoice) => (aVoice.entries ?? []).map((aEntry) => aEntry.pointId).filter((aId): aId is string => aId !== undefined))
    const deltaIds = ((delta!.payload as { voices?: { points?: { id: string }[] }[] }).voices ?? [])
      .flatMap((aVoice) => (aVoice.points ?? []).map((aPoint) => aPoint.id))
    expect(snapIds.length).toBeGreaterThan(0)
    expect(deltaIds.length).toBeGreaterThan(0)

    // СУТЬ: у корня и у дельты общее пространство идентификаторов. У владельца пересечение было 0 —
    // и журнал на следующем запуске оказывался пустым.
    expect(deltaIds.some((aId) => snapIds.includes(aId))).toBe(true)
    expect(snapIds.every((aId) => aId.startsWith(SHADOW_PREFIX))).toBe(true)
  })
})

describe('F-0019: тостер об отказе — только на жест пользователя', () => {
  test('фоновая прикидка усыновления пользователя не дёргает', async () => {
    setActivePinia(createPinia())
    const scheduleRef = ref<GnauralScheduleData | null>(null)
    const pathRef = ref<string | null>(null)
    const scope = effectScope(true)
    const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
    // Лог с ЧУЖИМИ дельтами — ровно тот, что лежит у владельца: усыновление обязано отказать.
    poisonedChain = true
    pathRef.value = FILE
    scheduleRef.value = scheduleFixture() as GnauralScheduleData
    await nextTick()
    await new Promise((aResolve) => setTimeout(aResolve, 400))
    poisonedChain = false

    // Чем кончится усыновление — не предмет проверки (журнал может отказать целиком, а может
    // записать расхождение как внешнюю правку, JF7.11). Предмет — ТИШИНА: «Состояние не изменено —
    // трек цел» написано про ОТМЕНУ, а пользователь ничего не нажимал, он только запустил программу.
    expect(gtracks.journalReplayRefused.value).toBeNull()
    scope.stop()
  })
})

describe('F-0019: правило сторожа читается в обе стороны', () => {
  const withIds = (aIds: (string | undefined)[]): { voices: { id: number; entries: { pointId?: string }[] }[] } =>
    ({ voices: [{ id: 0, entries: aIds.map((aId) => ({ pointId: aId })) }] })

  test('общее пространство — да; чужое — нет', () => {
    expect(baseSharesPointIdentity(withIds(['a', 'b']), withIds(['b', 'c']))).toBe(true)
    expect(baseSharesPointIdentity(withIds(['a', 'b']), withIds(['x', 'y']))).toBe(false)
    // Одного общего id достаточно: правки сохраняют идентичность, вставки её лишь дополняют.
    expect(baseSharesPointIdentity(withIds(['a', 'b']), withIds(['b', 'x', 'y', 'z']))).toBe(true)
  })

  test('там, где сверять нечего, правило молчит, а не запрещает', () => {
    expect(baseSharesPointIdentity(null, withIds(['a']))).toBe(true)
    expect(baseSharesPointIdentity(withIds(['a']), null)).toBe(true)
    expect(baseSharesPointIdentity(withIds([undefined]), withIds(['a']))).toBe(true) // легаси-снимок без id
    expect(baseSharesPointIdentity(withIds(['a']), withIds([undefined]))).toBe(true) // не с чем сверять
  })
})

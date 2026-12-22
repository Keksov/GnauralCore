// ЗАМОК pcm-viz PCV3.3 (PCV-D21): клиент уровней слоёв партитуры.
//
//   * пустой набор не запрашивается (сервер понял бы его как весь микс);
//   * тот же ключ перезагрузки — сеть один раз, даже пока ответ в пути;
//   * новый ключ (правка голоса набора) — перезапрос, а прежние уровни остаются на виду до ответа;
//   * опоздавший ответ прежнего ключа не перекрывает новый;
//   * старый сервер (404 «API route not found») — признак и РОВНО одна весть; дальше запросов нет;
//   * score-levels-wait SLW-D3 (F-0144): ответ «ещё считается» — тот же ключ спрашивается снова, пока ответ нужен:
//     новый ключ правки или «больше не нужен» от вызывающего прекращают переспрос, незаконченная «загрузка» уходит,
//     и следующий запрос того же ключа снова идёт в сеть; прежние уровни на виду всё ожидание;
//   * SLW-D4: ответ прежней формы (сервер без `pending`) — как прежде, с первого ответа;
//   * score-levels-wait SLW1.5: ход работы набора (`work`) с каждым ответом, застой — из хода, строка внизу партитуры
//     (`scoreLevelsLayerNotice`: при прежних кривых — только застой и «остановлено»); отказ `render-stopped` — запись
//     `stopped` без переспроса, повторный показ спрашивает её один раз, `cleared` её ключа (или «Перерисовать всё» по
//     файлу) — новый запрос, если слой нужен; запросы не чаще P от начала до начала (SLW-D6).
import { describe, expect, test } from 'bun:test'

import { AudioApiError } from '../audio-api'
import { API_ROUTE_NOT_FOUND_MESSAGE } from '../project-api'
import { RENDER_STOPPED_CODE, type AudioSoloLevels, type AudioSoloLevelsPending, type AudioSoloLevelsResponse, type WorkProgress } from '../protocol'
import ru from '../i18n/ru.json'
import { scoreLevelsLayerNotice, scoreLevelsNoticeText, workPercent } from './score-levels-notice'
import { createSoloLevelsStore, soloLevelsSetKey } from './solo-levels-store'

const levelsOf = (aValue: number, aRevision: string): AudioSoloLevels => {
  const rms = new Float32Array([aValue, aValue])
  return {
    ok: true, filePath: 'C:/p/a.gnaural', solo: [1], revision: aRevision, sampleRate: 44100, frameCount: 4410,
    durationSec: 0.1, bucketFrames: 2205, bucketCount: 2, rmsB64: Buffer.from(rms.buffer).toString('base64'),
  }
}
const pendingOf = (aSolo: readonly number[] = [1]): AudioSoloLevelsPending => ({ ok: true, pending: true, filePath: 'C:/p/a.gnaural', solo: aSolo })
const tick = async (): Promise<void> => { for (let i = 0; i < 5; i += 1) await Promise.resolve() }
const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

/** Подставной сервер: каждый запрос ждёт, пока тест его не отпустит. */
const makeServer = (aPollMs = 0) => {
  const pending: { solo: readonly number[]; resolve: (aLevels: AudioSoloLevelsResponse) => void; reject: (aError: unknown) => void }[] = []
  let missing = 0
  const store = createSoloLevelsStore({
    fetch: (_aPath, aSolo) => new Promise((resolve, reject) => pending.push({ solo: aSolo, resolve, reject })),
    pollMs: aPollMs,
    onRouteMissing: () => { missing += 1 },
  })
  return { store, pending, missing: () => missing }
}

describe('PCV-D21: стор уровней', () => {
  test('ключ набора — путь и отсортированные id без повторов', () => {
    expect(soloLevelsSetKey('C:/p/a.gnaural', [3, 1, 3])).toBe('C:/p/a.gnaural|1,3')
  })

  test('пустой набор — ничего не запрашивается', () => {
    const s = makeServer()
    expect(s.store.request('C:/p/a.gnaural', [], 1)).toBeUndefined()
    expect(s.pending).toHaveLength(0)
  })

  test('тот же ключ — один запрос (и пока ответ в пути); ответ — готовая запись с расшифрованными уровнями', async () => {
    const s = makeServer()
    s.store.request('C:/p/a.gnaural', [1], 7)
    s.store.request('C:/p/a.gnaural', [1], 7)
    expect(s.pending).toHaveLength(1)
    expect(s.store.entry('C:/p/a.gnaural', [1])?.state).toBe('loading')
    s.pending[0]!.resolve(levelsOf(0.5, 'r1'))
    await tick()
    const entry = s.store.entry('C:/p/a.gnaural', [1])
    expect(entry?.state).toBe('ready')
    if (entry?.state !== 'ready') return
    expect([...entry.rms]).toEqual([0.5, 0.5])
    s.store.request('C:/p/a.gnaural', [1], 7)
    expect(s.pending).toHaveLength(1)
  })

  test('новый ключ — перезапрос, прежние уровни на виду до ответа; опоздавший прежний ответ не перекрывает новый', async () => {
    const s = makeServer()
    s.store.request('C:/p/a.gnaural', [1], 1)
    s.pending[0]!.resolve(levelsOf(0.1, 'r1'))
    await tick()
    s.store.request('C:/p/a.gnaural', [1], 2)
    expect(s.pending).toHaveLength(2)
    const during = s.store.entry('C:/p/a.gnaural', [1])
    expect(during?.state === 'ready' ? during.reloadKey : null).toBe(1) // старое на виду, не «загрузка»
    s.store.request('C:/p/a.gnaural', [1], 3)
    expect(s.pending).toHaveLength(3)
    s.pending[2]!.resolve(levelsOf(0.3, 'r3'))
    await tick()
    s.pending[1]!.resolve(levelsOf(0.2, 'r2')) // опоздал
    await tick()
    const after = s.store.entry('C:/p/a.gnaural', [1])
    expect(after?.state === 'ready' ? [after.reloadKey, after.levels.revision] : null).toEqual([3, 'r3'])
  })

  test('старый сервер — признак, одна весть, дальше запросов нет', async () => {
    const s = makeServer()
    s.store.request('C:/p/a.gnaural', [1], 1)
    s.store.request('C:/p/a.gnaural', [2], 1)
    for (const p of s.pending) p.reject(new AudioApiError(404, API_ROUTE_NOT_FOUND_MESSAGE))
    await tick()
    expect(s.store.routeMissing).toBe(true)
    expect(s.missing()).toBe(1)
    expect(s.store.request('C:/p/a.gnaural', [3], 1)).toBeUndefined()
    expect(s.pending).toHaveLength(2)
  })
})

describe('SLW-D3 (F-0144): «ещё считается» — переспрос, пока ответ нужен', () => {
  test('«ещё считается», «ещё считается», уровни — запись готова, запросов три; всё ожидание запись «загрузка»', async () => {
    const s = makeServer()
    s.store.request('C:/p/a.gnaural', [1], 4)
    s.pending[0]!.resolve(pendingOf())
    await tick()
    expect(s.pending).toHaveLength(2) // переспрошено сразу, тем же ключом
    expect(s.store.entry('C:/p/a.gnaural', [1])?.state).toBe('loading')
    // Повторный request того же ключа во время ожидания сети не трогает.
    s.store.request('C:/p/a.gnaural', [1], 4)
    expect(s.pending).toHaveLength(2)
    s.pending[1]!.resolve(pendingOf())
    await tick()
    expect(s.pending).toHaveLength(3)
    s.pending[2]!.resolve(levelsOf(0.4, 'r4'))
    await tick()
    const entry = s.store.entry('C:/p/a.gnaural', [1])
    expect(entry?.state === 'ready' ? [entry.reloadKey, entry.levels.revision, [...entry.rms]] : null)
      .toEqual([4, 'r4', [Math.fround(0.4), Math.fround(0.4)]])
    expect(s.pending).toHaveLength(3)
    expect(s.pending.every((aRequest) => aRequest.solo.join(',') === '1')).toBe(true)
  })

  test('прежние уровни на виду всё ожидание нового ключа', async () => {
    const s = makeServer()
    s.store.request('C:/p/a.gnaural', [1], 1)
    s.pending[0]!.resolve(levelsOf(0.1, 'r1'))
    await tick()
    s.store.request('C:/p/a.gnaural', [1], 2)
    s.pending[1]!.resolve(pendingOf())
    await tick()
    expect(s.pending).toHaveLength(3)
    const during = s.store.entry('C:/p/a.gnaural', [1])
    expect(during?.state === 'ready' ? [during.reloadKey, during.levels.revision] : null).toEqual([1, 'r1'])
    s.pending[2]!.resolve(levelsOf(0.2, 'r2'))
    await tick()
    const after = s.store.entry('C:/p/a.gnaural', [1])
    expect(after?.state === 'ready' ? [after.reloadKey, after.levels.revision] : null).toEqual([2, 'r2'])
  })

  test('новый ключ посреди ожидания: переспрос прежнего прекращён, новый ключ живёт своим запросом', async () => {
    const s = makeServer()
    s.store.request('C:/p/a.gnaural', [1], 1)
    s.store.request('C:/p/a.gnaural', [1], 2) // правка, пока первый запрос в пути
    expect(s.pending).toHaveLength(2)
    s.pending[0]!.resolve(pendingOf()) // ответ прежнего ключа — «ещё считается»
    await tick()
    expect(s.pending).toHaveLength(2) // прежний ключ не переспрошен
    s.pending[1]!.resolve(levelsOf(0.2, 'r2'))
    await tick()
    const entry = s.store.entry('C:/p/a.gnaural', [1])
    expect(entry?.state === 'ready' ? entry.reloadKey : null).toBe(2)
    expect(s.pending).toHaveLength(2)
  })

  test('вызывающему слой больше не нужен (партитура скрыта, файл сменился): переспрос прекращён, «загрузка» убрана, следующий запрос снова идёт в сеть', async () => {
    const s = makeServer()
    let wanted = true
    const asked: number[] = []
    s.store.request('C:/p/a.gnaural', [1], 5, () => { asked.push(s.pending.length); return wanted })
    s.pending[0]!.resolve(pendingOf())
    await tick()
    expect(s.pending).toHaveLength(2)
    wanted = false
    s.pending[1]!.resolve(pendingOf())
    await tick()
    expect(asked).toEqual([1, 2]) // спрошен перед каждым переспросом
    expect(s.pending).toHaveLength(2) // переспроса нет
    expect(s.store.entry('C:/p/a.gnaural', [1])).toBeUndefined()
    // Партитуру снова показали — тот же ключ идёт в сеть, а не застревает в «загрузке» без запроса.
    s.store.request('C:/p/a.gnaural', [1], 5, () => true)
    expect(s.pending).toHaveLength(3)
    s.pending[2]!.resolve(levelsOf(0.5, 'r5'))
    await tick()
    expect(s.store.entry('C:/p/a.gnaural', [1])?.state).toBe('ready')
  })

  test('слой больше не нужен, а прежние уровни есть — они остаются на виду', async () => {
    const s = makeServer()
    s.store.request('C:/p/a.gnaural', [1], 1)
    s.pending[0]!.resolve(levelsOf(0.1, 'r1'))
    await tick()
    s.store.request('C:/p/a.gnaural', [1], 2, () => false)
    s.pending[1]!.resolve(pendingOf())
    await tick()
    expect(s.pending).toHaveLength(2)
    const entry = s.store.entry('C:/p/a.gnaural', [1])
    expect(entry?.state === 'ready' ? [entry.reloadKey, entry.levels.revision] : null).toEqual([1, 'r1'])
    s.store.request('C:/p/a.gnaural', [1], 2)
    expect(s.pending).toHaveLength(3) // новый ключ снова спрашивается
  })

  test('SLW-D4: ответ прежней формы (сервер без «ещё считается») — уровни с первого ответа, запрос один', async () => {
    const s = makeServer()
    s.store.request('C:/p/a.gnaural', [1], 1, () => true)
    const oldServer = levelsOf(0.3, 'r1')
    expect('pending' in oldServer).toBe(false)
    s.pending[0]!.resolve(oldServer)
    await tick()
    expect(s.store.entry('C:/p/a.gnaural', [1])?.state).toBe('ready')
    expect(s.pending).toHaveLength(1)
  })
})

// ---- score-levels-wait SLW1.5 (SLW-D5, D6, D8, D13, D15) ------------------------------------------------------------
const progressOf = (aOver: Partial<WorkProgress> = {}): WorkProgress =>
  ({ phase: 'rendering', done: 0, total: 1000, serial: 0, attempt: 1, stall: null, ...aOver })
const pendingWith = (aProgress: WorkProgress): AudioSoloLevelsPending => ({ ...pendingOf(), progress: aProgress })
const stoppedError = (aKey: string): AudioApiError =>
  new AudioApiError(409, 'render stopped by the user (a.gnaural)', { code: RENDER_STOPPED_CODE, key: aKey })
const P = 'C:/p/a.gnaural'

describe('SLW-D5/D8: ход работы набора', () => {
  test('ход обновляется с каждым ответом; застой (повтор №N, предмет) — из хода, переспрос продолжается', async () => {
    const s = makeServer()
    s.store.request(P, [1], 1, () => true)
    expect(s.store.work(P, [1])).toEqual({ state: 'pending', reloadKey: 1, progress: null })
    s.pending[0]!.resolve(pendingWith(progressOf({ done: 250, serial: 3 })))
    await tick()
    expect(s.store.work(P, [1])).toEqual({ state: 'pending', reloadKey: 1, progress: progressOf({ done: 250, serial: 3 }) })
    expect(scoreLevelsLayerNotice('pcm', s.store.entry(P, [1]), s.store.work(P, [1])))
      .toEqual({ layer: 'pcm', kind: 'progress', phase: 'rendering', percent: 25, retry: null, what: null })
    const stalled = progressOf({ done: 0, serial: 0, attempt: 2, stall: { attempt: 1, stage: 'synth', what: 'voice #2 id=2 rain' } })
    s.pending[1]!.resolve(pendingWith(stalled))
    await tick()
    expect(s.pending).toHaveLength(3) // переспрос продолжается и при застое: повтор идёт на сервере
    expect(scoreLevelsLayerNotice('pcm', s.store.entry(P, [1]), s.store.work(P, [1])))
      .toEqual({ layer: 'pcm', kind: 'stall', phase: 'rendering', percent: 0, retry: 1, what: 'voice #2 id=2 rain' })
    s.pending[2]!.resolve(pendingWith(progressOf({ phase: 'reading', done: 8, total: 10, serial: 8, attempt: 2 })))
    await tick()
    expect(scoreLevelsLayerNotice('pcm', s.store.entry(P, [1]), s.store.work(P, [1]))).toMatchObject({ kind: 'progress', phase: 'reading', percent: 80 })
    s.pending[3]!.resolve(levelsOf(0.5, 'r1'))
    await tick()
    expect(s.store.entry(P, [1])?.state).toBe('ready')
    expect(s.store.work(P, [1])).toBeUndefined()
    expect(scoreLevelsLayerNotice('pcm', s.store.entry(P, [1]), s.store.work(P, [1]))).toBeNull()
  })

  test('LAD-D10: рендер стоит без процессора — «ждёт процессор» вместо доли; пошёл — снова доля; при прежних кривых молча', async () => {
    const text = (aEntry: ReturnType<ReturnType<typeof makeServer>['store']['entry']>, aProgress: WorkProgress): string | null => {
      const notice = scoreLevelsLayerNotice('pcm', aEntry, { state: 'pending', reloadKey: 1, progress: aProgress })
      return notice === null ? null : scoreLevelsNoticeText(notice, (aKey, aParams) =>
        Object.entries(aParams ?? {}).reduce((aText, [name, value]) => aText.replace(`{${name}}`, String(value)),
          (ru.audio as Record<string, unknown>)[aKey.replace('audio.', '')] as string))
    }
    const s = makeServer()
    s.store.request(P, [1], 1, () => true)
    s.pending[0]!.resolve(pendingWith(progressOf({ done: 430, waitsForCpu: true })))
    await tick()
    const starved = s.store.work(P, [1])
    if (starved?.state !== 'pending' || starved.progress === null) throw new Error('ожидался ход')
    expect(text(undefined, starved.progress)).toBe('клипы — ждёт процессор')
    s.pending[1]!.resolve(pendingWith(progressOf({ done: 440 })))
    await tick()
    const moving = s.store.work(P, [1])
    if (moving?.state !== 'pending' || moving.progress === null) throw new Error('ожидался ход')
    expect(text(undefined, moving.progress)).toBe('клипы — рендер 44\u00a0%')
    s.pending[2]!.resolve(levelsOf(0.5, 'r1'))
    await tick()
    expect(text(s.store.entry(P, [1]), progressOf({ waitsForCpu: true }))).toBeNull()
  })

  test('SLW-D4: «ещё считается» без хода (сервер SLW1.1/1.2) — строка без фазы, без процента и без застоя', async () => {
    const s = makeServer()
    s.store.request(P, [1], 1, () => true)
    s.pending[0]!.resolve(pendingOf())
    await tick()
    expect(scoreLevelsLayerNotice('others', s.store.entry(P, [1]), s.store.work(P, [1])))
      .toEqual({ layer: 'others', kind: 'progress', phase: null, percent: null, retry: null, what: null })
  })

  test('ход без «всего» — без процента; доля — целыми процентами вниз', () => {
    expect(workPercent(progressOf({ done: 999, total: 1000 }))).toBe(99)
    expect(workPercent(progressOf({ done: 5, total: null }))).toBeNull()
    expect(workPercent(progressOf({ done: null, total: 100 }))).toBeNull()
    expect(workPercent(null)).toBeNull()
  })

  test('пересчёт при прежних кривых — строки нет; застой и «остановлено» — есть, кривые остаются', async () => {
    const s = makeServer()
    s.store.request(P, [1], 1)
    s.pending[0]!.resolve(levelsOf(0.1, 'r1'))
    await tick()
    s.store.request(P, [1], 2, () => true)
    s.pending[1]!.resolve(pendingWith(progressOf({ done: 400 })))
    await tick()
    expect(scoreLevelsLayerNotice('pcm', s.store.entry(P, [1]), s.store.work(P, [1]))).toBeNull()
    s.pending[2]!.resolve(pendingWith(progressOf({ attempt: 2, stall: { attempt: 1, stage: 'load', what: 'clip rain.flac' } })))
    await tick()
    expect(scoreLevelsLayerNotice('pcm', s.store.entry(P, [1]), s.store.work(P, [1]))).toMatchObject({ kind: 'stall', retry: 1, what: 'clip rain.flac' })
    s.pending[3]!.reject(stoppedError('K2'))
    await tick()
    expect(scoreLevelsLayerNotice('pcm', s.store.entry(P, [1]), s.store.work(P, [1]))).toMatchObject({ kind: 'stopped' })
    const entry = s.store.entry(P, [1])
    expect(entry?.state === 'ready' ? [entry.reloadKey, entry.levels.revision] : null).toEqual([1, 'r1'])
    expect(s.pending).toHaveLength(4)
  })
})

describe('SLW-D13/D15: «остановлено» и cleared', () => {
  test('отказ render-stopped — запись stopped с ключом, переспроса нет; повторный показ спрашивает ОДИН раз', async () => {
    const s = makeServer()
    s.store.request(P, [1], 1, () => true)
    s.pending[0]!.reject(stoppedError('K1'))
    await tick()
    expect(s.store.entry(P, [1])).toEqual({ state: 'stopped', reloadKey: 1, key: 'K1' })
    expect(s.store.work(P, [1])).toEqual({ state: 'stopped', reloadKey: 1, key: 'K1' })
    expect(s.store.routeMissing).toBe(false)
    await sleep(20)
    expect(s.pending).toHaveLength(1)
    // Партитура скрыта → видна: тот же ключ — один запрос, сервер снова отказывает.
    s.store.request(P, [1], 1, () => true)
    expect(s.pending).toHaveLength(2)
    expect(s.store.entry(P, [1])?.state).toBe('loading')
    s.store.request(P, [1], 1, () => true) // пока в пути — сети нет
    expect(s.pending).toHaveLength(2)
    s.pending[1]!.reject(stoppedError('K1'))
    await tick()
    expect(s.store.entry(P, [1])?.state).toBe('stopped')
    await sleep(20)
    expect(s.pending).toHaveLength(2)
  })

  test('cleared с ключом отметки — новый запрос; чужой ключ — ничего; уровни пришли — stopped ушло', async () => {
    const s = makeServer()
    s.store.request(P, [1], 1, () => true)
    s.pending[0]!.reject(stoppedError('K1'))
    await tick()
    s.store.handleRenderCleared({ filePath: P, keys: ['K9'], redraw: false })
    expect(s.pending).toHaveLength(1)
    s.store.handleRenderCleared({ filePath: P, keys: ['K1'], redraw: false })
    expect(s.pending).toHaveLength(2)
    expect(s.pending[1]!.solo).toEqual([1])
    expect(s.store.entry(P, [1])?.state).toBe('loading')
    s.pending[1]!.resolve(levelsOf(0.6, 'r1'))
    await tick()
    expect(s.store.entry(P, [1])?.state).toBe('ready')
    expect(s.store.work(P, [1])).toBeUndefined()
  })

  test('cleared, когда слой уже не нужен — запроса нет, отметка забыта; следующий показ спрашивает сам', async () => {
    const s = makeServer()
    let wanted = true
    s.store.request(P, [1], 1, () => wanted)
    s.pending[0]!.reject(stoppedError('K1'))
    await tick()
    wanted = false
    s.store.handleRenderCleared({ filePath: P, keys: ['K1'], redraw: false })
    expect(s.pending).toHaveLength(1)
    expect(s.store.entry(P, [1])).toBeUndefined()
    expect(s.store.work(P, [1])).toBeUndefined()
    s.store.request(P, [1], 1, () => true)
    expect(s.pending).toHaveLength(2)
  })

  test('«Перерисовать всё» по файлу — готовый набор файла спрашивается снова, кривые на виду; набор другого файла — нет', async () => {
    const s = makeServer()
    s.store.request(P, [1], 1, () => true)
    s.store.request('C:/p/b.gnaural', [1], 1, () => true)
    s.pending[0]!.resolve(levelsOf(0.1, 'r1'))
    s.pending[1]!.resolve(levelsOf(0.2, 'rb'))
    await tick()
    s.store.handleRenderCleared({ filePath: P, keys: [], redraw: true })
    expect(s.pending).toHaveLength(3)
    const during = s.store.entry(P, [1])
    expect(during?.state === 'ready' ? during.levels.revision : null).toBe('r1')
    s.pending[2]!.resolve(levelsOf(0.3, 'r1b'))
    await tick()
    const after = s.store.entry(P, [1])
    expect(after?.state === 'ready' ? after.levels.revision : null).toBe('r1b')
  })

  test('«Перерисовать всё» посреди переспроса — прежняя цепочка кончается: опрашивает одна', async () => {
    const s = makeServer()
    s.store.request(P, [1], 1, () => true)
    s.store.handleRenderCleared({ filePath: P, keys: [], redraw: true }) // первый запрос ещё в пути
    expect(s.pending).toHaveLength(2)
    s.pending[0]!.resolve(pendingOf()) // ответ прежней цепочки — не своей
    await tick()
    expect(s.pending).toHaveLength(2)
    s.pending[1]!.resolve(pendingOf())
    await tick()
    expect(s.pending).toHaveLength(3)
  })
})

describe('SLW-D6: нижняя граница периода опроса', () => {
  test('мгновенные «ещё считается» — запросы не чаще P (от начала до начала)', async () => {
    const poll = 60
    const starts: number[] = []
    let stop = false
    const store = createSoloLevelsStore({
      pollMs: poll,
      fetch: async () => {
        starts.push(Date.now())
        return pendingOf()
      },
    })
    store.request(P, [1], 1, () => !stop)
    await sleep(poll * 5 + 20)
    stop = true
    await sleep(poll + 20)
    const gaps = starts.slice(1).map((t, i) => t - starts[i]!)
    expect(starts.length).toBeGreaterThanOrEqual(4)
    expect(starts.length).toBeLessThanOrEqual(7)
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(poll - 2) // таймеры могут сработать на миллисекунду раньше
  })

  test('ответ «ещё считается» позже P — следующий запрос сразу', async () => {
    // Медленный сервер: время ответа уже больше P — пауза не добавляется (проверка через подставные часы).
    let clock = 0
    const fetched: number[] = []
    const pendingAnswers: ((aAnswer: AudioSoloLevelsResponse) => void)[] = []
    const store = createSoloLevelsStore({
      pollMs: 1000,
      now: () => clock,
      fetch: () => {
        fetched.push(clock)
        return new Promise((aResolve) => pendingAnswers.push(aResolve))
      },
    })
    store.request(P, [1], 1, () => true)
    clock = 1500
    pendingAnswers[0]!(pendingOf())
    await tick()
    expect(fetched).toEqual([0, 1500])
  })
})

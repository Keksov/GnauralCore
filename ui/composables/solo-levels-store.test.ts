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
//   * SLW-D4: ответ прежней формы (сервер без `pending`) — как прежде, с первого ответа.
import { describe, expect, test } from 'bun:test'

import { AudioApiError } from '../audio-api'
import { API_ROUTE_NOT_FOUND_MESSAGE } from '../project-api'
import type { AudioSoloLevels, AudioSoloLevelsPending, AudioSoloLevelsResponse } from '../protocol'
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

/** Подставной сервер: каждый запрос ждёт, пока тест его не отпустит. */
const makeServer = () => {
  const pending: { solo: readonly number[]; resolve: (aLevels: AudioSoloLevelsResponse) => void; reject: (aError: unknown) => void }[] = []
  let missing = 0
  const store = createSoloLevelsStore({
    fetch: (_aPath, aSolo) => new Promise((resolve, reject) => pending.push({ solo: aSolo, resolve, reject })),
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

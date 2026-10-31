// ЗАМОК pcm-viz PCV3.3 (PCV-D21): клиент уровней слоёв партитуры.
//
//   * пустой набор не запрашивается (сервер понял бы его как весь микс);
//   * тот же ключ перезагрузки — сеть один раз, даже пока ответ в пути;
//   * новый ключ (правка голоса набора) — перезапрос, а прежние уровни остаются на виду до ответа;
//   * опоздавший ответ прежнего ключа не перекрывает новый;
//   * старый сервер (404 «API route not found») — признак и РОВНО одна весть; дальше запросов нет.
import { describe, expect, test } from 'bun:test'

import { AudioApiError } from '../audio-api'
import { API_ROUTE_NOT_FOUND_MESSAGE } from '../project-api'
import type { AudioSoloLevels } from '../protocol'
import { createSoloLevelsStore, soloLevelsSetKey } from './solo-levels-store'

const levelsOf = (aValue: number, aRevision: string): AudioSoloLevels => {
  const rms = new Float32Array([aValue, aValue])
  return {
    ok: true, filePath: 'C:/p/a.gnaural', solo: [1], revision: aRevision, sampleRate: 44100, frameCount: 4410,
    durationSec: 0.1, bucketFrames: 2205, bucketCount: 2, rmsB64: Buffer.from(rms.buffer).toString('base64'),
  }
}
const tick = async (): Promise<void> => { for (let i = 0; i < 5; i += 1) await Promise.resolve() }

/** Подставной сервер: каждый запрос ждёт, пока тест его не отпустит. */
const makeServer = () => {
  const pending: { solo: readonly number[]; resolve: (aLevels: AudioSoloLevels) => void; reject: (aError: unknown) => void }[] = []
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

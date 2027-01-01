import { expect, test } from 'bun:test'

import type { DetailedTrailState } from '../protocol'
import { useDetailedTrail, type DetailedTrailApi } from './use-detailed-trail'

const setup = (aFetch: () => Promise<DetailedTrailState>, aPut: DetailedTrailApi['putDetailedTrail']) => {
  const told: string[] = []
  const trail = useDetailedTrail({ fetchDetailedTrail: aFetch, putDetailedTrail: aPut }, (...aArgs) => { told.push(aArgs.join(' ')) })
  return { ...trail, told, labels: () => trail.menuNodes.value.map((aNode) => aNode.labelKey) }
}
const server = (aOnRequest: boolean) => {
  let recording = !aOnRequest
  const answer = async (): Promise<DetailedTrailState> => ({ onRequest: aOnRequest, recording, path: '/logs/ui-diag.log' })
  return { fetch: answer, put: (aRecording: boolean) => { recording = aRecording; return answer() } }
}

test('an installed program: the item starts the trail, then stops it, and names the file', async () => {
  const { fetch, put } = server(true)
  const trail = setup(fetch, put)
  expect(trail.labels()).toEqual([])
  await trail.load()
  expect(trail.labels()).toEqual(['audio.menuTrailStart'])
  await trail.toggle()
  expect(trail.labels()).toEqual(['audio.menuTrailStop'])
  await trail.toggle()
  expect(trail.labels()).toEqual(['audio.menuTrailStart'])
  expect(trail.told).toEqual(['info audio.trailStarted /logs/ui-diag.log', 'info audio.trailStopped /logs/ui-diag.log'])
})

test('a workspace, and a server without the switch: no item', async () => {
  const { fetch, put } = server(false)
  const workspace = setup(fetch, put)
  await workspace.load()
  expect(workspace.labels()).toEqual([])

  const old = setup(() => Promise.reject(new Error('Method not allowed')), put)
  await old.load()
  await old.toggle()
  expect([old.labels(), old.told]).toEqual([[], []])
})

test('a refusal is told and the item stays as it was', async () => {
  const trail = setup(server(true).fetch, () => Promise.reject(new Error('read-only')))
  await trail.load()
  await trail.toggle()
  expect(trail.labels()).toEqual(['audio.menuTrailStart'])
  expect(trail.told).toEqual(['negative audio.trailFailed /logs/ui-diag.log'])
})

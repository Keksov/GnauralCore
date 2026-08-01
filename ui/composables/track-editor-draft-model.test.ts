// track-editor TE4.2: the two pure pieces the draft journal leans on. The fingerprint decides whether
// a restored draft still matches the live document (TE-D5's anchor), and the payload guard is what
// stops a foreign/corrupt commit from being restored as a draft — the store is content-opaque, so
// whatever comes back is `unknown` until this says otherwise.
import { describe, expect, test } from 'bun:test'

// The pure half only — the transport (track-editor-drafts.ts) pulls in use-project and fetch, which
// `bun test` cannot load without Vue. Same split as undo-log-sync.
import { classifyParkedDraft, draftLogName, isDraftPayload, voiceFingerprint } from './track-editor-draft-model'
import type { TrackDraftVoiceState } from './track-editor-draft-model'
import type { GTrackPoint } from './gtrack-model'

function pts(times: readonly number[]): GTrackPoint[] {
  return times.map((t, i) => ({ id: `p${i}`, timeSec: t, baseFreq: 100, beatFreqHalf: 5, volL: 0.5, volR: 0.5 }))
}
const voice = (over: Partial<TrackDraftVoiceState> = {}): TrackDraftVoiceState => ({
  description: 'Alpha',
  mono: false,
  points: pts([0, 10, 20]),
  ...over,
})

describe('draftLogName', () => {
  test('is a plain, server-safe segment', () => {
    expect(draftLogName(7)).toBe('v7')
    expect(draftLogName(0)).toBe('v0')
  })
})

// TE4.5b: the owner stated this branch in words — «если редактор закрыт и в нём есть активные
// изменения, правки из графика должны попадать в общий журнал undo, а правки в редакторе при этом
// получают статус draft». Which of the three outcomes a parked draft gets is the whole rule, so it is
// checked here rather than remembered inside the composable.
describe('classifyParkedDraft (TE-D10a, ветка «редактор закрыт»)', () => {
  test('the document has not moved — the draft comes back silently', () => {
    // anchor === live: nothing touched the voice while the editor was away.
    expect(classifyParkedDraft(111, 42, 42)).toBe('restore')
  })

  test('the document moved under the draft — only the user can choose', () => {
    expect(classifyParkedDraft(111, 42, 77)).toBe('ask')
  })

  test('a draft equal to the document is dropped, even when the anchor moved', () => {
    // A graph edit that reproduced the draft: the anchor is stale, but there is nothing left to decide.
    expect(classifyParkedDraft(77, 42, 77)).toBe('drop')
  })

  test('an EDIT-FREE draft is dropped even when the document moved (JF1.4 приёмка, 2026-08-02)', () => {
    // draft == anchor: a clean close, an editor undo back to clean, or a «Редактировать текущее»
    // marker (its state IS the live of its moment). The owner moved a point with the editor closed
    // and got the banner — this triple used to fall into 'ask'; restoring such a "draft" would only
    // undo the graph edit.
    expect(classifyParkedDraft(42, 42, 77)).toBe('drop')
  })

  test('drop wins over restore when all three agree', () => {
    expect(classifyParkedDraft(42, 42, 42)).toBe('drop')
  })
})

describe('voiceFingerprint (the draft anchor, TE-D5)', () => {
  test('equal states hash equal, and point identity is NOT part of it', () => {
    const a = voice()
    const b = voice({ points: voice().points.map((p) => ({ ...p, id: 'other' })) })
    expect(voiceFingerprint(a)).toBe(voiceFingerprint(b))
  })

  test('every editable field changes the hash', () => {
    const base = voiceFingerprint(voice())
    expect(voiceFingerprint(voice({ description: 'Beta' }))).not.toBe(base)
    expect(voiceFingerprint(voice({ mono: true }))).not.toBe(base)
    expect(voiceFingerprint(voice({ points: pts([0, 11, 20]) }))).not.toBe(base)
    expect(voiceFingerprint(voice({ points: pts([0, 10]) }))).not.toBe(base)
    expect(voiceFingerprint(voice({ points: voice().points.map((p, i) => (i === 1 ? { ...p, baseFreq: 101 } : p)) })))
      .not.toBe(base)
  })

  test('is order-sensitive: the same times in another order hash differently', () => {
    expect(voiceFingerprint(voice({ points: pts([0, 20, 10]) }))).not.toBe(voiceFingerprint(voice()))
  })
})

describe('isDraftPayload', () => {
  const good = {
    kind: 'apply-row',
    label: 'значения точки',
    atMs: 1,
    anchor: { mainCid: null, voiceHash: 42 },
    voice: { description: 'Alpha', mono: false, points: [] },
  }

  test('accepts a well-formed payload', () => {
    expect(isDraftPayload(good)).toBe(true)
  })

  test('rejects anything that is not one', () => {
    expect(isDraftPayload(null)).toBe(false)
    expect(isDraftPayload('draft')).toBe(false)
    expect(isDraftPayload({})).toBe(false)
    expect(isDraftPayload({ ...good, kind: 7 })).toBe(false)
    expect(isDraftPayload({ ...good, atMs: 'now' })).toBe(false)
    expect(isDraftPayload({ ...good, voice: undefined })).toBe(false)
    expect(isDraftPayload({ ...good, voice: { ...good.voice, points: 'many' } })).toBe(false)
    expect(isDraftPayload({ ...good, voice: { ...good.voice, mono: 'yes' } })).toBe(false)
    expect(isDraftPayload({ ...good, anchor: {} })).toBe(false)
    // A snapshot commit of the MAIN log must not pass as a draft.
    expect(isDraftPayload({ sig: 'x', schedule: {} })).toBe(false)
  })
})

// GT1.2 — serialize edited gtrack points back into a `.gnaural` XML file (GT-D5).
//
// The editor never regenerates the whole file. It PATCHES the source XML surgically: for each voice
// (matched by <id>) it replaces the inner content of that voice's <entries> block with freshly
// generated <entry .../> nodes derived from the point model, and leaves every other byte of the
// file untouched (title, loops, per-voice metadata, comments, unknown fields, other voices). This
// preserves anything the dump does not round-trip and, for generator-based ("preparse") voices,
// "bakes" the edited points into concrete entries (the only way to persist hand edits).
//
// Mapping (verified against Gnaural.exe --dump-schedule): a voice with M XML <entry> nodes dumps as
// M segments and becomes M+1 model points (segment boundaries). Writing back, entry k (0..M-1)
// takes its VALUES from point P_k and its DURATION from P_{k+1}.time - P_k.time; the final point
// P_M only supplies the last entry's duration (its values mirror P_{M-1} in a well-formed schedule).
// XML `beatfreq` is the full beat = 2 * beatFreqHalf; `basefreq`, `volume_left/right` map directly.
//
// Pure string transformation (no DOM), so it runs in the browser (Save) and under bun (tests).

import type { GTrackPoint, GTrackSchedule, GTrackVoice } from './gtrack-model'
import { pointBeatFreq } from './gtrack-model'
import { audioRefMatchesResolved } from './audio-file-ref'

export class GTrackXmlError extends Error {}

/** Format a number for the .gnaural XML: plain decimal, no exponent, trailing zeros trimmed. */
export function formatXmlNumber(value: number): string {
  if (!Number.isFinite(value)) throw new GTrackXmlError(`non-finite number in schedule: ${value}`)
  if (Number.isInteger(value)) return String(value)
  // Up to 6 decimals is well within Gnaural's precision; trim trailing zeros.
  let s = value.toFixed(6)
  s = s.replace(/0+$/, '').replace(/\.$/, '')
  return s
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

/**
 * Generate the `<entry .../>` nodes for one voice from its points (M+1 points -> M entries).
 * Each entry line is prefixed with `indent`. Returns an empty string when the voice has < 2 points.
 */
export function serializeVoiceEntries(voice: GTrackVoice, indent: string, cyclic = true): string {
  const pts = voice.points
  const lines: string[] = []
  const entry = (p: GTrackPoint, duration: number): string =>
    `${indent}<entry ` +
    `duration="${formatXmlNumber(duration)}"` +
    ` basefreq="${formatXmlNumber(p.baseFreq)}"` +
    ` beatfreq="${formatXmlNumber(pointBeatFreq(p))}"` +
    ` volume_left="${formatXmlNumber(p.volL)}"` +
    ` volume_right="${formatXmlNumber(p.volR)}"/>`
  for (let k = 0; k < pts.length - 1; k += 1) {
    lines.push(entry(pts[k]!, pts[k + 1]!.timeSec - pts[k]!.timeSec))
  }
  // JF-D16: with the wrap OFF the last point gets an entry of its own — zero-duration, so it costs
  // no time, and its values are what the previous entry now interpolates INTO. That is the whole
  // mechanism: under the wrap those values have nowhere to live and are lost on save.
  const last = pts[pts.length - 1]
  if (!cyclic && last !== undefined) lines.push(entry(last, 0))
  return lines.join('\n')
}

/** JF6.4: escape a text value for an XML element body. The schedule's title/author/description are
 *  free text the owner types, so `&`, `<` and `>` must not be able to break the document. */
function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** JF6.4: the schedule's own properties, written back into their tags. Only tags the document
 *  ALREADY has are rewritten — the patcher repairs, it never invents structure (the same rule
 *  <entrycount> follows). A missing tag means the file never carried that property, and Gnaural
 *  reads it as its default either way. */
function applyScheduleMeta(xml: string, schedule: GTrackSchedule): string {
  // `numeric` fields are compared as NUMBERS before being rewritten (JF8.1). Gnaural writes
  // `<overallvolume_left>1.0`, we would write `1` — the same value, a different string. Rewriting it
  // anyway made every first save of a file change a schedule-level tag, and the server's resynth
  // planner compares those tags as TEXT (computeChangedRange) — so it refused the localized patch and
  // sent the whole graph through a full re-render with the tile caches dropped. Measured in the
  // uitest sandbox, 2026-08-04. Beyond that: a patcher has no business reformatting numbers the owner
  // never touched.
  const fields: readonly (readonly [string, string, boolean])[] = [
    ['title', escapeXmlText(schedule.title), false],
    ['author', escapeXmlText(schedule.author), false],
    ['schedule_description', escapeXmlText(schedule.description), false],
    ['loops', String(schedule.loopCount), true],
    ['overallvolume_left', formatXmlNumber(schedule.overallVolL), true],
    ['overallvolume_right', formatXmlNumber(schedule.overallVolR), true],
    ['stereoswap', schedule.stereoSwap ? '1' : '0', true],
  ]
  let result = xml
  for (const [tag, value, numeric] of fields) {
    // Non-greedy body, and only the FIRST occurrence: <title> is a schedule-level tag, but a voice
    // has its own <description>, so anchoring on the schedule's own tag names matters.
    const found = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(result)
    if (found === null) continue
    const existing = found[1] ?? ''
    if (existing === value) continue
    if (numeric && Number(existing.trim()) === Number(value)) continue // same number, other spelling
    result = result.slice(0, found.index) + `<${tag}>${value}</${tag}>` +
      result.slice(found.index + found[0].length)
  }
  return result
}

/** JF-D16: the document-level flag tag. Off writes it; ON removes it, so a schedule that goes back
 *  to cyclic is a vanilla .gnaural file again — the tag is ours and must not linger. */
function applyCyclicTag(xml: string, cyclic: boolean): string {
  const existing = /[ \t]*<mindwave_cyclic>[\s\S]*?<\/mindwave_cyclic>[ \t]*\r?\n?/
  if (cyclic) return xml.replace(existing, '')
  if (existing.test(xml)) return xml.replace(existing, (m) => m.replace(/>[\s\S]*?</, '>0<'))
  // Insert above the first voice, matching its indentation.
  const firstVoice = /([ \t]*)<voice\b/.exec(xml)
  if (firstVoice === null) return xml
  const indent = firstVoice[1] ?? ''
  return xml.slice(0, firstVoice.index) +
    `${indent}<mindwave_cyclic>0</mindwave_cyclic>\n` +
    xml.slice(firstVoice.index)
}

// Match one voice block (voices do not nest in the .gnaural format, so a lazy body is safe).
const VOICE_BLOCK = /<voice\b[^>]*>([\s\S]*?)<\/voice>/g
const VOICE_ID = /<id>\s*(-?\d+)\s*<\/id>/
// VNC3.2 (F-0027): the voice-level fields the EDITOR edits. Until 2026-08-20 the patcher wrote only
// <entries>, so a rename (and a mono toggle) never reached the file — the post-save reload's dump
// then carried the OLD value, and buildModel's post-save REBASE silently resurrected it (the F-0027
// rollback, measured by probe-voice-name-commit). The voice's own <description> tag is matched
// inside the voice BODY, so the schedule-level <schedule_description> is never at risk.
const VOICE_DESCRIPTION = /<description>([\s\S]*?)<\/description>/
const VOICE_MONO = /<voice_mono>\s*(-?\d*)\s*<\/voice_mono>/
// PVF2.1 (F-0036): the voice's own type tag. `vtPCM = 2` in GnauralSchedule.pas — the one type for
// which <description> is a file path rather than a caption.
const VOICE_TYPE = /<type>\s*(-?\d+)\s*<\/type>/
const PCM_TYPE_INDEX = 2
// Match the <entries> block (open+close) or a self-closing empty <entries/>.
const ENTRIES_BLOCK = /<entries\b[^>]*>([\s\S]*?)<\/entries>|<entries\b[^>]*\/>/
/** TE5.5: the bookkeeping tag that must follow the entries it counts (M points -> M-1 entries). */
const ENTRY_COUNT = /<entrycount>\s*-?\d*\s*<\/entrycount>/
// A generator entry: <entry ... type="preparse" .../>.
const PREPARSE_ENTRY = /<entry\b[^>]*\btype\s*=\s*["']preparse["']/

/**
 * Ids of voices whose source XML uses a generator entry (<entry type="preparse">). The dump expands
 * these into concrete points, but the file keeps the single generator node — so provenance can only
 * be recovered from the raw XML. Used to mark voices preparse (GT-D9).
 */
export function findPreparseVoiceIds(sourceXml: string): Set<number> {
  const ids = new Set<number>()
  for (const m of sourceXml.matchAll(VOICE_BLOCK)) {
    const body = m[1]!
    const idMatch = VOICE_ID.exec(body)
    if (idMatch !== null && PREPARSE_ENTRY.test(body)) ids.add(Number(idMatch[1]))
  }
  return ids
}

/**
 * PVF2.1 (F-0036, QA-I43): is THIS voice one whose <description> is the address of a wav?
 *
 * Two witnesses, and the answer is yes if EITHER says so, because they can disagree honestly: the
 * model carries the parser's verdict (`typeIndex`), while the XML body is what is about to be
 * written. PVF-D7 settles the tie conservatively — a `<type>` that is absent or unreadable counts
 * as PCM, exactly like `canonicalizeInaudible` does on the server: refusing a rename costs a
 * gesture, losing the path costs the sound, and the file keeps that path nowhere else.
 */
function isPcmVoiceBody(body: string, voice: GTrackVoice): boolean {
  if (voice.typeIndex === PCM_TYPE_INDEX) return true
  const found = VOICE_TYPE.exec(body)
  return found === null || Number(found[1]) === PCM_TYPE_INDEX
}

/**
 * PVF4.2: does the model BACK this voice's reference — can it show where the parser resolved it to?
 *
 * The gate writes the reference and its resolved path together (`setVoiceAudioRef`), so a reference
 * that went through it always agrees with `audioFilePath`. A caption typed into the field does not:
 * either nothing resolved it (empty path) or the path still points at the PREVIOUS file. Comparing
 * two strings we already hold is not a second implementation of path resolution (PVF-D3) — the
 * resolving was done by the parser, and this only asks whether its answer belongs to this value.
 */
function pcmRefIsBacked(voice: GTrackVoice): boolean {
  return audioRefMatchesResolved(voice.description, voice.audioFilePath)
}

/**
 * VNC3.2: write the voice-level fields the model edits — <description> (rename) and <voice_mono> —
 * into one voice's body. Same discipline as applyScheduleMeta:
 *  * repair, never invent: a tag the file does not carry stays absent (Gnaural reads its default;
 *    the edge cost is that such a field still cannot persist — the format always writes both tags,
 *    so a file without them has been edited by hand);
 *  * compare BEFORE rewriting (mono numerically: `0` == `00`): the server's computeChangedRange
 *    compares voice shells as TEXT, and a byte-identical no-op rewrite would force a full re-render
 *    with the tile caches dropped (the JF8.1 lesson). A REAL change is honest work: mono changes
 *    the sound, and a non-PCM rename is blanked by canonicalizeInaudible (F-0009) — no re-render.
 */
function applyVoiceMeta(body: string, voice: GTrackVoice): string {
  let result = body
  // PVF2.1/PVF4.2 (F-0036, QA-I43): for a PCM voice this tag is NOT a caption — it is the ADDRESS
  // of the wav (GnauralSchedule.pas:790-802 turns it into voice.AudioFilePath), and the file keeps
  // that path nowhere else. VNC3.2 taught the patcher to write <description> and so let a typed
  // name destroy the sound source.
  //
  // The guard stands here because this is the layer where the byte is lost, and it asks the one
  // question this layer CAN answer from data in hand: does the model back this reference with the
  // path the parser resolved it to (pcmRefIsBacked)? A re-point that came through the gate carries
  // both (setVoiceAudioRef), so the legitimate half of the owner's verdict — pointing the voice at
  // ANOTHER EXISTING file — reaches the file. A typed caption never does: nothing resolved it.
  if (!isPcmVoiceBody(result, voice) || pcmRefIsBacked(voice)) {
    const description = escapeXmlText(voice.description)
    const descFound = VOICE_DESCRIPTION.exec(result)
    if (descFound !== null && (descFound[1] ?? '') !== description) {
      result = result.slice(0, descFound.index) + `<description>${description}</description>` +
        result.slice(descFound.index + descFound[0].length)
    }
  }
  const mono = voice.mono ? '1' : '0'
  const monoFound = VOICE_MONO.exec(result)
  if (monoFound !== null && Number((monoFound[1] ?? '').trim() || '0') !== Number(mono)) {
    result = result.slice(0, monoFound.index) + `<voice_mono>${mono}</voice_mono>` +
      result.slice(monoFound.index + monoFound[0].length)
  }
  return result
}

/** The whitespace indent used for entries inside a voice body (reuse the existing style). */
function detectEntryIndent(voiceBody: string): string {
  const firstChildIndent = /\n([ \t]*)<entry\b/.exec(voiceBody)
  if (firstChildIndent !== null) return firstChildIndent[1]!
  // No existing <entry> (e.g. empty <entries/>): indent one step past the <entries> tag.
  const entriesIndent = /\n([ \t]*)<entries\b/.exec(voiceBody)
  const base = entriesIndent !== null ? entriesIndent[1]! : '    '
  return `${base}    `
}

/** The whitespace indent of the `<entries>` opening tag itself (for the closing tag alignment). */
function detectEntriesTagIndent(voiceBody: string): string {
  const m = /\n([ \t]*)<entries\b/.exec(voiceBody)
  return m !== null ? m[1]! : '    '
}

export interface PatchGnauralXmlOptions {
  /**
   * Extra voice ids to leave untouched even if present (and not flagged preparse) in the schedule.
   * GT3.4: the client model does not yet carry preparse flags (that wiring is GT3.7), so Save passes
   * `findPreparseVoiceIds(sourceXml)` here — generator voices then keep their source <entries> bytes
   * instead of being irreversibly baked into concrete points.
   */
  readonly preserveVoiceIds?: ReadonlySet<number>
}

/**
 * Patch `sourceXml` so each voice present in `schedule` has its <entries> block regenerated from
 * the point model. Voices in the XML but not in the schedule are left untouched. Throws if a
 * scheduled voice or its <entries> block cannot be located in the XML.
 */
export function patchGnauralXml(
  sourceXml: string,
  schedule: GTrackSchedule,
  options: PatchGnauralXmlOptions = {},
): string {
  // Only non-preparse voices are written back; a still-preparse voice keeps its generator node in
  // the file untouched (GT-D9). Fixing a voice (fixPreparseVoice) clears the flag so it patches.
  // `preserveVoiceIds` skips additional voices the same way (GT3.4 generator safety).
  const preserve = options.preserveVoiceIds ?? new Set<number>()
  const voicesById = new Map<number, GTrackVoice>()
  for (const v of schedule.voices) if (!v.preparse && !preserve.has(v.id)) voicesById.set(v.id, v)
  const patchedIds = new Set<number>()

  const result = sourceXml.replace(VOICE_BLOCK, (block, body: string) => {
    const idMatch = VOICE_ID.exec(body)
    if (idMatch === null) return block // no id -> leave untouched
    const id = Number(idMatch[1])
    const voice = voicesById.get(id)
    if (voice === undefined) return block // not edited -> leave untouched

    const entryIndent = detectEntryIndent(body)
    const tagIndent = detectEntriesTagIndent(body)
    const generated = serializeVoiceEntries(voice, entryIndent, schedule.cyclic)
    const replacement =
      generated === ''
        ? `<entries></entries>`
        : `<entries>\n${generated}\n${tagIndent}</entries>`

    let replaced = false
    let newBody = body.replace(ENTRIES_BLOCK, () => {
      replaced = true
      return replacement
    })
    if (!replaced) {
      throw new GTrackXmlError(`voice ${id}: no <entries> block found to patch`)
    }
    // TE5.5 (owner: «entrycount… должен формироваться автоматически при сохранении файла»). Rewriting
    // <entries> without it left the tag stale — measured on the owner's own presets: 11 of 12 agree,
    // and the one that does not is the file this editor had been saving. Gnaural ignores the tag when
    // reading, which is why nothing broke visibly; --validate-strict does not, and rightly so.
    // A voice with no such tag stays without one — this repairs, it does not add.
    // JF-D16: off writes one entry MORE than the cyclic form (the terminal one), and the tag counts
    // entries, not points.
    const entryCount = Math.max(0, voice.points.length - (schedule.cyclic ? 1 : 0))
    newBody = newBody.replace(ENTRY_COUNT, () => `<entrycount>${entryCount}</entrycount>`)
    // VNC3.2 (F-0027): the voice's own fields ride the same patch as its entries — a rename or a
    // mono toggle that never reaches the file is resurrected as the OLD value by the post-save
    // reload (see applyVoiceMeta).
    newBody = applyVoiceMeta(newBody, voice)
    patchedIds.add(id)
    return block.replace(body, newBody)
  })

  for (const v of schedule.voices) {
    if (!v.preparse && !preserve.has(v.id) && !patchedIds.has(v.id)) {
      throw new GTrackXmlError(`voice ${v.id} from the schedule was not found in the source XML`)
    }
  }
  return applyCyclicTag(applyScheduleMeta(result, schedule), schedule.cyclic)
}

// --- track-editor TE5.1 (TE-D12): the per-voice XML escape hatch ------------------------------------
//
// «Показать/заменить XML текущего голоса». Everything here works on ONE voice's `<voice>…</voice>`
// block, because that is the whole point of the hatch: the user edits the source of a single voice and
// nothing else in the document may move. The replacement is validated by splicing it back into the
// current document and handing that to Gnaural.exe (the server does the spawning), so what is accepted
// is exactly what Gnaural itself accepts.
//
// Pure string work, like the rest of this module — it runs in the browser and under `bun test`.

/** The `<voice>…</voice>` block of one voice, tags included, or null when the document has no such voice. */
export function extractVoiceBlock(sourceXml: string, voiceId: number): string | null {
  for (const match of sourceXml.matchAll(VOICE_BLOCK)) {
    const body = match[1] ?? ''
    const idMatch = VOICE_ID.exec(body)
    if (idMatch === null) continue
    if (Number(idMatch[1]) === voiceId) return match[0]
  }
  return null
}

/**
 * PVF4.1 (F-0036): the same voice block with its `<description>` set to `description` (escaped).
 * Null when the block carries no such tag — this repairs, it never invents (the same rule the rest
 * of the patcher follows). Lives here rather than at the call site so the ONE regex that knows what
 * a voice's own `<description>` looks like stays in one module: a second spelling of it is exactly
 * how F-0036 was born.
 */
export function withVoiceDescription(block: string, description: string): string | null {
  const found = VOICE_DESCRIPTION.exec(block)
  if (found === null) return null
  return block.slice(0, found.index) +
    `<description>${escapeXmlText(description)}</description>` +
    block.slice(found.index + found[0].length)
}

/** The id a `<voice>` block declares — how a pasted block is checked to be the SAME voice. */
export function voiceBlockId(block: string): number | null {
  const voiceMatch = /<voice\b[^>]*>([\s\S]*?)<\/voice>/u.exec(block)
  if (voiceMatch === null) return null
  const idMatch = VOICE_ID.exec(voiceMatch[1] ?? '')
  return idMatch === null ? null : Number(idMatch[1])
}

/**
 * Put `block` in place of that voice's block, leaving every other byte alone. Returns null when the
 * document has no such voice — the caller reports that rather than appending a stray voice.
 */
export function replaceVoiceBlock(sourceXml: string, voiceId: number, block: string): string | null {
  const current = extractVoiceBlock(sourceXml, voiceId)
  if (current === null) return null
  const at = sourceXml.indexOf(current)
  return sourceXml.slice(0, at) + block + sourceXml.slice(at + current.length)
}

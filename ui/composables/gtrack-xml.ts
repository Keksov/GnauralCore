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
// The two short voices NP-D7 made legal are outside that formula and are stated as rules of their
// own: no points at all -> `<entries></entries>`, and exactly ONE point -> one zero-duration entry
// carrying its values, in BOTH wrap modes (NP-D21, held as a flat tone by the engine per NP-D19).
//
// Pure string transformation (no DOM), so it runs in the browser (Save) and under bun (tests).

import type { GTrackPoint, GTrackSchedule, GTrackVoice } from './gtrack-model'
import { pointBeatFreq } from './gtrack-model'
import { audioRefMatchesResolved } from './audio-file-ref'
import { VOICE_OWN_PROPS, readVoiceOwnValue } from './noise-voice'
import { voicePointParamsIn } from './voice-point-params'
import { PCM_TYPE_INDEX } from './voice-types'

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
 * The `<entry .../>` LINES for one voice, one per element — the single source of «how many entries
 * does this voice write», which `<entrycount>` needs as a number and `<entries>` as text. TE5.5 had
 * the count computed from the point count by a formula of its own; NP-D21 gave the mapping a third
 * case (a lone point), and a second spelling of the rule would have been an off-by-one waiting for
 * the exact voice the owner had just created. So the count is now READ OFF the entries themselves.
 */
function voiceEntryLines(voice: GTrackVoice, indent: string, cyclic: boolean): string[] {
  const pts = voice.points
  // zero-anchor-chunks ZAC-D4 (F-0132): the last net. The entries below carry DURATIONS only — the
  // first point's time is written nowhere, so a voice whose first point is not at 0 would land in the
  // file shifted earlier by that time, silently (file ≠ editor, the next open logs an unlogged write).
  // The model keeps the rule (gtrack-model assertFirstPointAtZero, ZAC-D1–D3); a path that slipped
  // past it fails the write loudly here instead of corrupting the owner's file.
  const first = pts[0]
  if (first !== undefined && first.timeSec !== 0) {
    throw new GTrackXmlError(
      `voice ${voice.id} («${voice.description}»): the first point is at ${first.timeSec} s, not 0 — the file stores durations and would shift the voice`,
    )
  }
  // zero-anchor-chunks ZAC-D10 (owner 2026-11-25, F-0134): the same net for ORDER. A duration is the
  // gap to the NEXT point, so a point earlier than its predecessor would be written as a NEGATIVE
  // duration — T-05 put such a voice into the corpus file (-122.303, -113.011) after an undo laid
  // values onto the wrong points. Equal times stay legal (a zero-duration entry is a real one).
  for (let k = 1; k < pts.length; k += 1) {
    if (pts[k]!.timeSec < pts[k - 1]!.timeSec) {
      throw new GTrackXmlError(
        `voice ${voice.id} («${voice.description}»): point ${k + 1} at ${pts[k]!.timeSec} s is earlier than point ${k} at ${pts[k - 1]!.timeSec} s — the file stores durations and would get a negative one`,
      )
    }
  }
  const lines: string[] = []
  const entry = (p: GTrackPoint, duration: number): string =>
    `${indent}<entry ` +
    `duration="${formatXmlNumber(duration)}"` +
    ` basefreq="${formatXmlNumber(p.baseFreq)}"` +
    ` beatfreq="${formatXmlNumber(pointBeatFreq(p))}"` +
    ` volume_left="${formatXmlNumber(p.volL)}"` +
    ` volume_right="${formatXmlNumber(p.volR)}"` +
    // SAM-D6/SAM-D7: our attributes, written only where the point has the field (a SAM voice — the depth).
    `${voicePointParamsIn(p).map((param) => ` ${param.attribute}="${formatXmlNumber(p[param.key]!)}"`).join('')}/>`
  for (let k = 0; k < pts.length - 1; k += 1) {
    lines.push(entry(pts[k]!, pts[k + 1]!.timeSec - pts[k]!.timeSec))
  }
  // JF-D16: with the wrap OFF the last point gets an entry of its own — zero-duration, so it costs
  // no time, and its values are what the previous entry now interpolates INTO.
  // NP-D21 (owner п. 17, 2026-09-16): a voice of ONE point gets that same terminal entry under the
  // wrap as well. Until now the loop above produced nothing for it and the values were lost on save
  // — the cyclic format was read as having no slot for them. NP-D19 removed the reason to accept
  // that loss: the engine holds a lone zero-duration entry's values for the whole schedule (a flat
  // tone) instead of ending the schedule at zero, which is what the owner means by one point under
  // the wrap. The reader is the mirror of this (gtrack-model.ts segmentsToPoints).
  const last = pts[pts.length - 1]
  if (last !== undefined && (!cyclic || pts.length === 1)) lines.push(entry(last, 0))
  return lines
}

/**
 * Generate the `<entry .../>` nodes for one voice from its points (M+1 points -> M entries; one
 * point -> one terminal entry, NP-D21). Each entry line is prefixed with `indent`. Returns an empty
 * string only when the voice has NO points at all.
 */
export function serializeVoiceEntries(voice: GTrackVoice, indent: string, cyclic = true): string {
  return voiceEntryLines(voice, indent, cyclic).join('\n')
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
// NP1.3: the same block WITH whatever whitespace precedes it on its line. Adding or removing a whole
// voice is line work — a new neighbour needs that indent copied, and a removed block has to take it
// (and its newline) with it or the file keeps a blank line where the voice was.
const VOICE_BLOCK_LINE = /([ \t]*)<voice\b[^>]*>([\s\S]*?)<\/voice>/g
const VOICE_ID = /<id>\s*(-?\d+)\s*<\/id>/
// VNC3.2 (F-0027): the voice-level fields the EDITOR edits. Until 2026-08-20 the patcher wrote only
// <entries>, so a rename (and a mono toggle) never reached the file — the post-save reload's dump
// then carried the OLD value, and buildModel's post-save REBASE silently resurrected it (the F-0027
// rollback, measured by probe-voice-name-commit). The voice's own <description> tag is matched
// inside the voice BODY, so the schedule-level <schedule_description> is never at risk.
const VOICE_DESCRIPTION = /<description>([\s\S]*?)<\/description>/
const VOICE_MONO = /<voice_mono>\s*(-?\d*)\s*<\/voice_mono>/
// PVF2.1 (F-0036): the voice's own type tag. `vtPCM = 2` in GnauralSchedule.pas — the one type for
// which <description> is a file path rather than a caption. NP1.3: the number itself now comes from
// the VOICE_TYPES table (voice-types.ts), which a test holds against the Pascal enum.
const VOICE_TYPE = /<type>\s*(-?\d+)\s*<\/type>/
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
  return applyVoiceOwnTags(result, voice)
}

/**
 * noise-voice NV-D17: the tags of the voice's own type (the colour of «Шум» and its neighbours). Unlike the fields above,
 * an ABSENT tag is added — a file written by hand may lack it, and the edit would be lost without a word. Same byte
 * discipline though: what the engine already reads from the block (an absent tag is its default) is left as it is.
 */
function applyVoiceOwnTags(body: string, voice: GTrackVoice): string {
  let result = body
  for (const prop of VOICE_OWN_PROPS) {
    const value = voice[prop.key]
    if (value === undefined) continue
    const found = new RegExp(`<${prop.tag}>([\\s\\S]*?)</${prop.tag}>|<${prop.tag}\\s*/>`).exec(result)
    if (readVoiceOwnValue(prop, found?.[1]) === value) continue
    const tag = `<${prop.tag}>${value}</${prop.tag}>`
    if (found !== null) {
      result = result.slice(0, found.index) + tag + result.slice(found.index + found[0].length)
      continue
    }
    const entries = /([ \t]*)<entries\b/.exec(result)
    if (entries === null) throw new GTrackXmlError(`voice ${voice.id}: no <entries> block to put <${prop.tag}> before`)
    const ownLine = entries.index === 0 || result[entries.index - 1] === '\n'
    const at = ownLine ? entries.index : entries.index + entries[1]!.length
    const eol = result[entries.index - 2] === '\r' ? '\r\n' : '\n'
    result = result.slice(0, at) + (ownLine ? `${entries[1]}${tag}${eol}` : tag) + result.slice(at)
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

// --- new-project NP1.3 (NP-D6): a voice's LIFECYCLE in the file --------------------------------
//
// Until now the patcher only ever rewrote what the document already had. NP-D6 gave the model
// addVoice/removeVoice, so the file has to learn the other two halves: write a `<voice>` block that
// was never there, and drop one whose voice the model no longer holds.
//
// NP-D17 is why insertion cares about POSITION at all: «Mute адресуется индексом голоса в порядке
// дампа», and the dump's order is the order the `<voice>` blocks appear in the file
// (GnauralSchedule.pas:890-891 parses them in document order, scheduleToJson:940 writes them in
// that same order). A new voice appended to the end of the file while the model put it first would
// re-address every mute the owner had set.

/**
 * NP1.3: the address a NEW PCM block writes into `<description>`.
 *
 * For `vtPCM` this tag is not a caption but the ADDRESS of a wav (PVF2.1 / F-0036): the parser
 * turns it into `voice.AudioFilePath` (GnauralSchedule.pas:813-832) and the file keeps that path
 * nowhere else. The model's `description` IS that reference — `proposeAudioFileRef` writes it
 * relative to the document whenever it can, which is what keeps a schedule portable — so it is the
 * value to write whenever it can be shown to belong to the path the parser resolved
 * (`pcmRefIsBacked`), and equally when there is no resolved path to contradict it.
 *
 * The one remaining case is a pair that does NOT agree: a caption sitting next to some other
 * file's resolved path. applyVoiceMeta refuses to write that (the block it is patching already
 * holds a good address, and keeping it costs only a gesture), but a block that does not exist yet
 * holds nothing — refusing here would write a PCM voice that plays silence. So the resolved path,
 * the one value known to point at a real wav, goes in instead.
 */
function newVoiceDescription(voice: GTrackVoice): string {
  if (voice.typeIndex !== PCM_TYPE_INDEX) return voice.description
  if (voice.audioFilePath === '' || pcmRefIsBacked(voice)) return voice.description
  return voice.audioFilePath
}

/**
 * NP1.3 (NP-D6): the `<voice>…</voice>` block for a voice the document does not have yet.
 *
 * Tag order and tag set are copied from the files themselves — STANDARD_XML and every
 * examples/*.gnaural write `<id> <type> <description> <voice_mute> <voice_mono> <mindwave_color>
 * <entries>` — so a file this editor grows a voice into still reads like a hand-written one.
 * What is deliberately NOT written:
 *  * `<entrycount>`: the patcher repairs that tag, it never adds one (TE5.5, and --validate-strict
 *    treats an absent count as fine — GnauralValidate.pas:248-251);
 *  * `<mindwave_hidden>`: hidden/mute live in the project sidecar (voice-state-model), which the
 *    server mixes into the dump; the model carries neither, so `<voice_mute>` is written as the
 *    file's own default `0` rather than invented from a value we do not have;
 *  * `<mindwave_color>` when the voice has no colour — an empty tag would dump as a colour.
 *
 * `indent` is the indent of the `<voice>` tag itself (not included in the result, so the block
 * reads like the one extractVoiceBlock returns). The children take two of it and the entries
 * three: `<voice>` is a direct child of the document root, so its own indent IS one indentation
 * step. Measured against all three shapes in play — STANDARD_XML (2/4/6), circle.gnaural (4/8/12)
 * and the corpus files that indent nothing at all ('' everywhere).
 */
export function serializeVoiceBlock(voice: GTrackVoice, cyclic: boolean, indent: string): string {
  const childIndent = `${indent}${indent}`
  const entryIndent = `${childIndent}${indent}`
  const lines: string[] = ['<voice>']
  const tag = (name: string, value: string): void => {
    lines.push(`${childIndent}<${name}>${value}</${name}>`)
  }
  tag('id', String(voice.id))
  tag('type', String(voice.typeIndex))
  tag('description', escapeXmlText(newVoiceDescription(voice)))
  tag('voice_mute', '0')
  tag('voice_mono', voice.mono ? '1' : '0')
  if (voice.color !== null && voice.color !== '') tag('mindwave_color', voice.color)
  for (const prop of VOICE_OWN_PROPS) if (voice[prop.key] !== undefined) tag(prop.tag, voice[prop.key]!) // NV-D8
  // NP-D21: the entries themselves stay serializeVoiceEntries' business — including what a voice
  // with 0 points writes (`<entries></entries>`, NP1.1), the terminal entry a lone point gets in
  // either wrap mode (NP-D21) and the one the wrap-off form adds (JF-D16). A new block invents no
  // rule of its own about points, so the rule moving underneath it needs no edit here.
  const entries = serializeVoiceEntries(voice, entryIndent, cyclic)
  lines.push(entries === ''
    ? `${childIndent}<entries></entries>`
    : `${childIndent}<entries>\n${entries}\n${childIndent}</entries>`)
  lines.push(`${indent}</voice>`)
  return lines.join('\n')
}

/** NP1.3: one `<voice>` block of a document — the id it declares and where its LINE begins/ends. */
interface VoiceBlockRef {
  /** null when the block declares no readable `<id>` — see claimedVoiceId. */
  readonly id: number | null
  /** Offset of the block's own indent (its line start), which is where a neighbour is inserted. */
  readonly lineStart: number
  /** Offset just past `</voice>`. */
  readonly end: number
  /** The block's indentation, '' when it does not start its own line. */
  readonly indent: string
}

function scanVoiceBlocks(xml: string): VoiceBlockRef[] {
  const refs: VoiceBlockRef[] = []
  for (const m of xml.matchAll(VOICE_BLOCK_LINE)) {
    const leading = m[1] ?? ''
    // The leading whitespace is an INDENT only if nothing else shares the line with it; otherwise
    // it is just spacing inside a line and must not be copied onto a new block.
    const ownLine = m.index === 0 || xml[m.index - 1] === '\n'
    const idMatch = VOICE_ID.exec(m[2] ?? '')
    refs.push({
      id: idMatch === null ? null : Number(idMatch[1]),
      lineStart: ownLine ? m.index : m.index + leading.length,
      end: m.index + m[0].length,
      indent: ownLine ? leading : '',
    })
  }
  return refs
}

/**
 * NP1.3: which voice a block COVERS, for the purpose of «does the model's voice already have one».
 *
 * The parser's own answer: `StrToIntDef(getChildText(aVoiceNode, 'id'), 0)` — a block with no
 * readable `<id>` is voice 0 (GnauralSchedule.pas:763), and that is the voice the dump, and
 * therefore the model, received. Asking the same question a second way here would make the editor
 * add a SECOND block for voice 0 on every save of such a file.
 *
 * Deletion deliberately does not use this: the costs are not symmetric. An extra block is noise the
 * owner can see and delete; a deleted block is content that is gone. So a block we cannot name is
 * assumed to cover voice 0, and is never removed (patchGnauralXml keeps `id === null` blocks).
 */
function claimedVoiceId(ref: VoiceBlockRef): number {
  return ref.id ?? 0
}

/** NP1.3: drop whole `<voice>` blocks — the block, its indent and the newline that ended it, so the
 *  removal leaves no orphan blank line. Walks backwards so earlier offsets stay valid. */
function removeVoiceBlocks(xml: string, keep: (id: number | null) => boolean): string {
  const refs = scanVoiceBlocks(xml)
  let result = xml
  for (let i = refs.length - 1; i >= 0; i -= 1) {
    const ref = refs[i]!
    if (keep(ref.id)) continue
    const tail = /^[ \t]*\r?\n/.exec(result.slice(ref.end))
    result = result.slice(0, ref.lineStart) + result.slice(ref.end + (tail === null ? 0 : tail[0].length))
  }
  return result
}

/** Prolog, comments, doctype and CDATA blanked to same-length spaces: element structure can then be
 *  searched without a commented-out `</gnaural>` answering for the real one, and every offset in the
 *  masked copy still addresses the original. */
function maskNonElements(xml: string): string {
  return xml.replace(
    /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>/g,
    (m) => ' '.repeat(m.length),
  )
}

/**
 * voice-block-restore VBR-D1/VBR-D4 (F-0137): WHAT pass 3 writes for a voice the document lacks.
 *
 * `line(indent)` is the block's whole line content INCLUDING its leading indent (the neighbour's indent
 * is offered; a restored block ignores it — it carries its own, VBR-D1 «отступы»). `eol` is the line
 * break put next to the block: a new block keeps the `\n` it always had (no byte of today's output
 * moves), a restored block takes the file's own — removeVoiceBlocks took `\r?\n` with it, and
 * giving back a bare `\n` in a CRLF file would be one byte short of «байт в байт».
 */
interface InsertedVoiceBlock {
  readonly line: (indent: string) => string
  readonly eol: (xml: string) => string
}

/** The file's line break, read off the first one it has; '\n' for a one-line document. */
function documentEol(xml: string): string {
  const at = xml.indexOf('\n')
  return at > 0 && xml[at - 1] === '\r' ? '\r\n' : '\n'
}

function newVoiceBlock(schedule: GTrackSchedule, voice: GTrackVoice): InsertedVoiceBlock {
  return { line: (indent) => `${indent}${serializeVoiceBlock(voice, schedule.cyclic, indent)}`, eol: () => '\n' }
}

/** NP1.3: the first voice of a document that has none — it goes just above the root's closing tag,
 *  at the indent the root's other children use. */
function insertFirstVoiceBlock(xml: string, inserted: InsertedVoiceBlock): string {
  const masked = maskNonElements(xml)
  const rootOpen = /<([A-Za-z_][\w.:-]*)\b[^>]*>/.exec(masked)
  if (rootOpen === null) throw new GTrackXmlError('no document root element to add a voice to')
  const rootEnd = rootOpen.index + rootOpen[0].length
  const closeAt = masked.lastIndexOf(`</${rootOpen[1]!}>`)
  if (closeAt < rootEnd) throw new GTrackXmlError(`document root <${rootOpen[1]!}> is not closed`)
  // The root's other children say what one indentation step is here; a document whose root has no
  // element children at all (an empty <gnaural></gnaural>) gets none, like the corpus files.
  const firstChild = /\n([ \t]*)<[A-Za-z_]/.exec(masked.slice(rootEnd, closeAt))
  const indent = firstChild?.[1] ?? ''
  const line = inserted.line(indent)
  const eol = inserted.eol(xml)
  const lineStart = xml.lastIndexOf('\n', closeAt) + 1
  if (lineStart > rootEnd && xml.slice(lineStart, closeAt).trim() === '') {
    // `</gnaural>` has its own line: take the line above it.
    return `${xml.slice(0, lineStart)}${line}${eol}${xml.slice(lineStart)}`
  }
  // Everything on one line: open a line for the voice rather than splicing it into the middle.
  return `${xml.slice(0, closeAt)}${eol}${line}${eol}${xml.slice(closeAt)}`
}

/**
 * NP1.3 (NP-D6/NP-D17): put `voice`'s new block where the MODEL says it belongs — immediately above
 * the block of the first model voice that follows it and that the document already has; after the
 * last block when there is none; into an empty document otherwise.
 *
 * What this deliberately does NOT do is reorder. A document whose blocks are in a different order
 * than the model (a file edited by hand between our reads) keeps its order: moving blocks would
 * re-address every mute (NP-D17) for a difference the owner never made. Only the new block is
 * placed, and it is placed relative to its model NEIGHBOURS.
 */
function insertVoiceBlock(
  xml: string,
  schedule: GTrackSchedule,
  voice: GTrackVoice,
  inserted: InsertedVoiceBlock = newVoiceBlock(schedule, voice),
): string {
  const refs = scanVoiceBlocks(xml)
  const byId = new Map<number, VoiceBlockRef>()
  for (const ref of refs) {
    const id = claimedVoiceId(ref)
    if (!byId.has(id)) byId.set(id, ref)
  }
  const eol = inserted.eol(xml)
  const order = schedule.voices
  const at = order.indexOf(voice)
  for (let i = at + 1; i < order.length; i += 1) {
    const anchor = byId.get(order[i]!.id)
    if (anchor === undefined) continue
    return `${xml.slice(0, anchor.lineStart)}${inserted.line(anchor.indent)}${eol}${xml.slice(anchor.lineStart)}`
  }
  const last = refs[refs.length - 1]
  if (last === undefined) return insertFirstVoiceBlock(xml, inserted)
  return `${xml.slice(0, last.end)}${eol}${inserted.line(last.indent)}${xml.slice(last.end)}`
}

/**
 * voice-block-restore VBR-D4 (F-0137): the block a voice had in the file before its removal, made
 * ready to go back in — or a loud refusal.
 *
 * Checked first, because a wrong block is worse than none (VBR-D3): one whose `<id>` names another
 * voice would put a SECOND copy of that voice into the file, and one without `<entries>` is not a
 * block pass 1 can patch. Both throw GTrackXmlError, the same way the write's other last nets do
 * (ZAC-D4/ZAC-D10) — the file stays as it was and the trail says why.
 *
 * Then the SAME per-voice patch as pass 1 (patchVoiceBlock): an unedited voice comes back byte for
 * byte (pass 1 on an untouched voice is the identity — the triage control), an edited one keeps its
 * old header with the new entries (VBR-D1). A voice pass 1 would leave alone — still preparse, or in
 * `preserveVoiceIds` — goes back exactly as it was, generator node included.
 */
function restoredVoiceBlock(
  line: string,
  schedule: GTrackSchedule,
  voice: GTrackVoice,
  patchable: boolean,
): InsertedVoiceBlock {
  const declared = voiceBlockId(line)
  if (declared !== voice.id) {
    throw new GTrackXmlError(
      `voice ${voice.id} («${voice.description}»): the block kept for its undone removal declares <id> ${String(declared)} — not written`,
    )
  }
  const open = /<voice\b[^>]*>([\s\S]*?)<\/voice>/.exec(line)!
  const body = open[1] ?? ''
  if (!ENTRIES_BLOCK.test(body)) {
    throw new GTrackXmlError(
      `voice ${voice.id} («${voice.description}»): the block kept for its undone removal has no <entries> — not written`,
    )
  }
  const patched = patchable ? line.replace(open[0], () => patchVoiceBlock(open[0], body, voice, schedule.cyclic)) : line
  return { line: () => patched, eol: documentEol }
}

/**
 * GT1.2 pass 1, for ONE voice block: regenerate `<entries>` from the model, repair `<entrycount>`,
 * write the voice-level fields the editor edits (applyVoiceMeta). Everything else in the block stays
 * byte for byte. Shared by pass 1 and by a restored block (VBR-D4) — the two must not drift apart.
 */
function patchVoiceBlock(block: string, body: string, voice: GTrackVoice, cyclic: boolean): string {
  const entryIndent = detectEntryIndent(body)
  const tagIndent = detectEntriesTagIndent(body)
  const entryLines = voiceEntryLines(voice, entryIndent, cyclic)
  const generated = entryLines.join('\n')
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
    throw new GTrackXmlError(`voice ${voice.id}: no <entries> block found to patch`)
  }
  // TE5.5 (owner: «entrycount… должен формироваться автоматически при сохранении файла»). Rewriting
  // <entries> without it left the tag stale — measured on the owner's own presets: 11 of 12 agree,
  // and the one that does not is the file this editor had been saving. Gnaural ignores the tag when
  // reading, which is why nothing broke visibly; --validate-strict does not, and rightly so.
  // A voice with no such tag stays without one — this repairs, it does not add.
  // JF-D16: off writes one entry MORE than the cyclic form (the terminal one), and the tag counts
  // entries, not points. NP-D21 added a third case (a lone point writes one entry under the wrap
  // too), and re-deriving the number from the point count would have meant maintaining the same
  // rule twice. The tag counts the entries that were just written, so it counts THEM.
  const entryCount = entryLines.length
  newBody = newBody.replace(ENTRY_COUNT, () => `<entrycount>${entryCount}</entrycount>`)
  // VNC3.2 (F-0027): the voice's own fields ride the same patch as its entries — a rename or a
  // mono toggle that never reaches the file is resurrected as the OLD value by the post-save
  // reload (see applyVoiceMeta).
  newBody = applyVoiceMeta(newBody, voice)
  return block.replace(body, () => newBody)
}

export interface PatchGnauralXmlOptions {
  /**
   * Extra voice ids to leave untouched even if present (and not flagged preparse) in the schedule.
   * GT3.4: the client model does not yet carry preparse flags (that wiring is GT3.7), so Save passes
   * `findPreparseVoiceIds(sourceXml)` here — generator voices then keep their source <entries> bytes
   * instead of being irreversibly baked into concrete points.
   */
  readonly preserveVoiceIds?: ReadonlySet<number>
  /**
   * voice-block-restore VBR-D4 (F-0137): the blocks voices had in the file before a removal that has
   * since been undone, keyed by voice id — the model's `restoredVoiceBlocks`, which it fills from the
   * `fileBlock` of the undone step. Read by pass 3 ONLY, for a voice the document does not have: its
   * old block goes back through pass 1's per-voice patch instead of a new one from serializeVoiceBlock.
   * A voice without an entry here is written as before.
   */
  readonly restoredVoiceBlocks?: ReadonlyMap<number, string>
}

/**
 * Patch `sourceXml` so each voice present in `schedule` has its <entries> block regenerated from
 * the point model, and so the document's set of `<voice>` blocks matches the model's set of voices
 * (NP-D6): a voice the model has and the file does not gets a block written for it, a block whose
 * voice the model does not have at all is removed. Throws if a voice's <entries> block cannot be
 * located inside a block that does exist.
 *
 * Byte discipline (JF8.1): when the model and the document already agree about WHICH voices exist,
 * neither of the lifecycle passes touches a single byte — the patch is exactly what it was before
 * NP1.3, which is what keeps the server's computeChangedRange on its localized path.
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

  const patched = sourceXml.replace(VOICE_BLOCK, (block, body: string) => {
    const idMatch = VOICE_ID.exec(body)
    if (idMatch === null) return block // no id -> leave untouched
    const voice = voicesById.get(Number(idMatch[1]))
    if (voice === undefined) return block // not edited -> leave untouched
    return patchVoiceBlock(block, body, voice, schedule.cyclic)
  })

  // NP1.3 (NP-D6), pass 2 — REMOVE. A block whose id the model does not carry at all is a voice the
  // owner deleted: until NP1.2 the model could not lose a voice, so «not in the model» could only
  // mean «not edited» and the block was left alone. It now means both, and the two are told apart by
  // the SET of voices rather than by the patch: `preserveVoiceIds` and the preparse flag say «do not
  // rewrite this voice's entries» (GT3.4/GT-D9), never «this voice is not mine» — a generator voice
  // the owner deleted must leave the file like any other. A block with no readable `<id>` is never
  // removed (claimedVoiceId explains why the two directions are asymmetric).
  const scheduledIds = new Set<number>(schedule.voices.map((v) => v.id))
  let result = removeVoiceBlocks(patched, (id) => id === null || scheduledIds.has(id))

  // Pass 3 — ADD. Until NP1.3 a scheduled voice with no block was a contradiction the patcher threw
  // on («voice N from the schedule was not found in the source XML»); addVoice made it an ordinary
  // state, and the file is where it has to land. Preparse voices are written here too: a voice that
  // came back (an undone removal, NP1.4) WITHOUT a kept block (a step written before VBR-D2, or one
  // whose block the client did not know) has only its expanded points left to write — its generator
  // node went with the block — and writing them beats dropping the voice from the file in silence.
  // With a kept block the generator node comes back with it (restoredVoiceBlock leaves it as it was).
  // Done one at a time, each insertion re-reading the document, so a run of new voices lands in
  // model order (each already-inserted block anchors the next one).
  // voice-block-restore VBR-D1/VBR-D4 (F-0137, owner 2026-11-27: «возвращать прежний блок»): a voice
  // that came back by an undone removal brings the block it had in the file — every tag, its order,
  // value and indent, including the ones the model never reads (<voice_state>, <voice_hide>,
  // <entrycount>) and <voice_mute>, which the parser DOES read (GnauralSchedule.pas:847): a new
  // block wrote it 0 and un-muted a voice muted in the file itself. Same place as a new block.
  const restored = options.restoredVoiceBlocks
  for (const voice of schedule.voices) {
    const present = new Set<number>(scanVoiceBlocks(result).map(claimedVoiceId))
    if (present.has(voice.id)) continue
    const kept = restored?.get(voice.id)
    result = kept === undefined
      ? insertVoiceBlock(result, schedule, voice)
      : insertVoiceBlock(result, schedule, voice, restoredVoiceBlock(kept, schedule, voice, voicesById.has(voice.id)))
  }

  // JF-D16: the cyclic tag is placed relative to the FIRST voice, so it is applied after the
  // lifecycle passes — the first voice of a brand-new document is one of the blocks just written.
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
 * voice-block-restore VBR-D2/VBR-D3 (F-0137): the block of one voice AS ITS LINE — from the start of
 * the line it begins (its indent included) to `</voice>` — or null when the document has no such
 * voice. This is what a removal records in its step and what pass 3 puts back (VBR-D4): the indent
 * travels with the block, so the restored line is the old one byte for byte. Uses the same scan as
 * the lifecycle passes, so «the block of voice N» means one thing on both ends.
 */
export function extractVoiceBlockLine(sourceXml: string, voiceId: number): string | null {
  const ref = scanVoiceBlocks(sourceXml).find((r) => r.id === voiceId)
  return ref === undefined ? null : sourceXml.slice(ref.lineStart, ref.end)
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

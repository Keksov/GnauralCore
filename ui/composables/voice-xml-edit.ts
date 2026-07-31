// track-editor TE5.4 (TE-D21): what the per-voice XML hatch SHOWS, what it ACCEPTS, and where an
// error is. Owner's remarks, 2026-07-31:
//
//   «<entrycount>36</entrycount> отображать не надо, он должен формироваться автоматически при
//    сохранении файла. Это техническая информация, пользователю она не нужна» — the same for <id>,
//    <type>, <voice_state>. «Но, если пользователь вставит эти теги сам, то исключать их не нужно,
//    пусть сохраняются.»
//   «Валидация XML должна быть более строгой… entrycount должен соответствовать реальному числу
//    записей entry внутри entries.»
//   «В случае ошибки, редактор должен ставить метку ошибки в колонке с номерами строк.»
//
// So the view and the stored block deliberately differ, and every refusal carries a LINE so the gutter
// can mark it. Pure string work — Vue-free, `bun test` loads it, and the rules are tested rather than
// remembered.
//
// The value rules are NOT invented here: they are the ones the point table already enforces on the
// same fields (point-inspector-model.tableValuesToPointPatch clamps base/beat to >= 0 and the volumes
// to 0..1). Gnaural itself is more permissive — it accepts basefreq="abc" and a negative duration
// (measured in TE5.1) — which is exactly why the editor needs its own pass.

/** Tags the hatch hides from the user: identity and bookkeeping the editor maintains itself. */
export const SERVICE_TAGS = ['id', 'type', 'voice_state', 'entrycount'] as const

export interface VoiceXmlIssue {
  /** 1-based line INSIDE the block the user is looking at. */
  readonly line: number
  /** Stable code — the UI turns it into a localized message. */
  readonly code: string
  /** Numbers the message needs (counts, the offending attribute name…). */
  readonly params?: Readonly<Record<string, string | number>>
}

const tagLine = (tag: string): RegExp => new RegExp(`^\\s*<${tag}>[\\s\\S]*?</${tag}>\\s*$`, 'u')
const ENTRY = /<entry\b[^>]*\/?>/giu
const ATTR = (name: string): RegExp => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'u')

/** The block as the user should see it: service tags dropped, everything else byte-identical. */
export function stripServiceTags(block: string): string {
  const kept = block.split('\n').filter((line) => !SERVICE_TAGS.some((tag) => tagLine(tag).test(line)))
  return kept.join('\n')
}

/** Every `<entry …>` of the block — the count `<entrycount>` must agree with. */
export function countEntries(block: string): number {
  return block.match(ENTRY)?.length ?? 0
}

export interface MergedVoiceBlock {
  readonly block: string
  /**
   * How many lines the merge INSERTED at the top. Gnaural reports errors by line of the whole
   * document, so mapping one back to the user's text has to subtract these as well as the block's own
   * offset — otherwise the gutter marks the wrong line.
   */
  readonly injectedLines: number
}

/**
 * Put back what the view hides. A service tag the user typed themselves WINS and is kept as it is
 * (owner: «пусть сохраняются»); a missing one is taken from the original block. `<entrycount>` is the
 * exception in one direction only: it is always (re)written to the real number of entries, because the
 * owner asked for it to be generated rather than maintained by hand — a value the user typed is
 * checked first by validateVoiceBlock, so agreeing values stay agreeing.
 */
export function mergeServiceTags(userBlock: string, originalBlock: string): MergedVoiceBlock {
  const openMatch = /<voice\b[^>]*>/u.exec(userBlock)
  if (openMatch === null) return { block: userBlock, injectedLines: 0 }
  const insertAt = openMatch.index + openMatch[0].length

  const lines: string[] = []
  for (const tag of SERVICE_TAGS) {
    if (tag === 'entrycount') continue
    if (userBlock.split('\n').some((line) => tagLine(tag).test(line))) continue
    const fromOriginal = originalBlock.split('\n').find((line) => tagLine(tag).test(line))
    if (fromOriginal !== undefined) lines.push(fromOriginal.trim())
  }

  // entrycount: drop whatever is there and write the counted value.
  const withoutCount = userBlock
    .split('\n')
    .filter((line) => !tagLine('entrycount').test(line))
    .join('\n')
  const reopened = /<voice\b[^>]*>/u.exec(withoutCount)
  const at = reopened === null ? insertAt : reopened.index + reopened[0].length
  lines.push(`<entrycount>${countEntries(withoutCount)}</entrycount>`)

  const injected = lines.length === 0 ? '' : `\n${lines.join('\n')}`
  return {
    block: withoutCount.slice(0, at) + injected + withoutCount.slice(at),
    injectedLines: lines.length,
  }
}

/** The line (1-based) a substring starts on. */
function lineOf(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1
  return line
}

/**
 * Everything the editor refuses that Gnaural would have swallowed. Returns ALL issues (the gutter can
 * mark several), each with a line inside `block`.
 */
export function validateVoiceBlock(block: string): readonly VoiceXmlIssue[] {
  const issues: VoiceXmlIssue[] = []

  if (/<voice\b[^>]*>/u.exec(block) === null || !block.includes('</voice>')) {
    return [{ line: 1, code: 'not-a-voice-block' }]
  }

  const entriesMatch = /<entries\b[^>]*>([\s\S]*?)<\/entries>/u.exec(block)
  if (entriesMatch === null) {
    issues.push({ line: 1, code: 'no-entries' })
  }

  const count = countEntries(block)
  if (entriesMatch !== null && count === 0) {
    issues.push({ line: lineOf(block, entriesMatch.index), code: 'no-entry' })
  }

  // The owner's headline example: «entrycount должен соответствовать реальному числу записей entry».
  const declared = /<entrycount>\s*(-?\d+)\s*<\/entrycount>/u.exec(block)
  if (declared !== null && Number(declared[1]) !== count) {
    issues.push({
      line: lineOf(block, declared.index),
      code: 'entrycount-mismatch',
      params: { declared: Number(declared[1]), actual: count },
    })
  }

  // Per-entry values, by the point table's own rules.
  for (const entry of block.matchAll(ENTRY)) {
    const line = lineOf(block, entry.index)
    const text = entry[0]
    const num = (name: string): number | null => {
      const m = ATTR(name).exec(text)
      if (m === null) return null
      const value = Number(m[1])
      if (m[1]!.trim() === '' || !Number.isFinite(value)) {
        issues.push({ line, code: 'attr-not-a-number', params: { attr: name, value: m[1] ?? '' } })
        return null
      }
      return value
    }
    const duration = num('duration')
    const baseFreq = num('basefreq')
    const beatFreq = num('beatfreq')
    const volL = num('volume_left')
    const volR = num('volume_right')
    if (duration !== null && duration < 0) {
      issues.push({ line, code: 'negative-duration', params: { value: duration } })
    }
    if (baseFreq !== null && baseFreq < 0) {
      issues.push({ line, code: 'negative-freq', params: { attr: 'basefreq', value: baseFreq } })
    }
    if (beatFreq !== null && beatFreq < 0) {
      issues.push({ line, code: 'negative-freq', params: { attr: 'beatfreq', value: beatFreq } })
    }
    for (const [attr, value] of [['volume_left', volL], ['volume_right', volR]] as const) {
      if (value !== null && (value < 0 || value > 1)) {
        issues.push({ line, code: 'volume-out-of-range', params: { attr, value } })
      }
    }
  }

  return issues
}

/**
 * Map a line Gnaural reported for the WHOLE candidate document back to the user's block.
 * `blockStartLine` is the document line the merged block starts on; `injectedLines` is what
 * mergeServiceTags added at its top. Returns null when the error is outside the block — then the
 * message is shown without a gutter marker rather than pointing at an innocent line.
 */
export function documentLineToBlockLine(
  documentLine: number,
  blockStartLine: number,
  injectedLines: number,
  blockLineCount: number,
): number | null {
  const inMerged = documentLine - blockStartLine + 1
  const inUser = inMerged - injectedLines
  if (inUser < 1 || inUser > blockLineCount) return null
  return inUser
}

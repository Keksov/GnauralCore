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
// TE5.5 (owner: «Добавь --validate-strict в gnaural»): the RULES no longer live here. They are in the
// FPC source (cli/core/GnauralValidate.pas), so they bind everything that writes .gnaural rather than
// just this panel, and reading stays lenient because the strict pass is opt-in. What is left on this
// side is the part that is genuinely the editor's: what to show, what to put back, and WHERE to draw an
// issue Gnaural reported by voice and entry index.

/** Tags the hatch hides from the user: identity and bookkeeping the editor maintains itself. */
export const SERVICE_TAGS = ['id', 'type', 'voice_state', 'entrycount'] as const

export interface VoiceXmlIssue {
  /** 1-based line INSIDE the block the user is looking at. */
  readonly line: number
  /** Stable code from `gnaural --validate-strict` (or `gnaural` for its own parse error). */
  readonly code: string
  /** Numbers the message needs (counts, the offending attribute name…). */
  readonly params?: Readonly<Record<string, string | number>>
}

const tagLine = (tag: string): RegExp => new RegExp(`^\\s*<${tag}>[\\s\\S]*?</${tag}>\\s*$`, 'u')
const ENTRY = /<entry\b[^>]*\/?>/giu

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
 * Put back what the view hides. A service tag the user typed themselves WINS and is kept exactly as it
 * is (owner: «если пользователь вставит эти теги сам, то исключать их не нужно, пусть сохраняются»); a
 * missing one is taken from the original block.
 *
 * `<entrycount>` follows the same rule, and that is deliberate. The owner asked for two things at once
 * — «должен формироваться автоматически» and «пусть сохраняются» — and generating it ALWAYS would
 * quietly repair a wrong value the user typed, so their other rule («entrycount должен соответствовать
 * реальному числу записей entry») could never fire from the editor. So: absent ⇒ generated from the
 * entries, present ⇒ kept, and then `gnaural --validate-strict` says whether it agrees. Typing the tag
 * is taking responsibility for it; leaving it out is the normal path, and then it is simply right.
 */
export function mergeServiceTags(userBlock: string, originalBlock: string): MergedVoiceBlock {
  const openMatch = /<voice\b[^>]*>/u.exec(userBlock)
  if (openMatch === null) return { block: userBlock, injectedLines: 0 }
  const insertAt = openMatch.index + openMatch[0].length

  const userLines = userBlock.split('\n')
  const lines: string[] = []
  for (const tag of SERVICE_TAGS) {
    if (userLines.some((line) => tagLine(tag).test(line))) continue
    const fromOriginal = originalBlock.split('\n').find((line) => tagLine(tag).test(line))
    if (tag === 'entrycount') {
      // Generated, not copied: the original's value counts the original's entries, not these.
      lines.push(`<entrycount>${countEntries(userBlock)}</entrycount>`)
      continue
    }
    if (fromOriginal !== undefined) lines.push(fromOriginal.trim())
  }

  const injected = lines.length === 0 ? '' : `\n${lines.join('\n')}`
  return {
    block: userBlock.slice(0, insertAt) + injected + userBlock.slice(insertAt),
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
 * TE5.5: where to draw an issue that `gnaural --validate-strict` reported.
 *
 * The rules themselves moved INTO Gnaural (owner: «Добавь --validate-strict в gnaural»), and it
 * answers with the voice and the entry INDEX — its DOM reader carries no line numbers. Lines are this
 * side's business, because this side has the text the user is looking at. Note the mapping runs on the
 * USER's block, not the merged one: the service lines the merge injects shift nothing here, since an
 * entry is found by counting `<entry` in the very text being marked.
 */
export function issueLine(block: string, issue: { readonly code: string; readonly entryIndex: number; readonly attr?: string }): number {
  if (issue.entryIndex >= 0) {
    const entries = [...block.matchAll(ENTRY)]
    const entry = entries[issue.entryIndex]
    if (entry !== undefined) return lineOf(block, entry.index)
    return 1
  }
  if (issue.code === 'entrycount-mismatch') {
    const declared = /<entrycount>/u.exec(block)
    if (declared !== null) return lineOf(block, declared.index)
  }
  if (issue.code === 'unknown-value') {
    const tag = block.indexOf(`<${issue.attr}`)
    if (tag !== -1) return lineOf(block, tag)
  }
  const entries = /<entries[\s>]/u.exec(block)
  if (issue.code === 'no-entry' && entries !== null) return lineOf(block, entries.index)
  return 1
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

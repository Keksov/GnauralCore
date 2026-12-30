import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { constants } from 'node:fs'
import { access, chmod, lstat, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { Subprocess } from 'bun'
import { XMLValidator } from 'fast-xml-parser'
import { resolveAllowedAudioFilePath } from './audio-file-utils'
import { resolveGnauralExecutablePath } from './gnaural-path'
import { pathCaseKey } from './path-platform'
import type {
  AudioEditorDocumentResponse,
  AudioEditorSaveRequest,
  AudioEditorSaveResponse,
  AudioScheduleVoicePatchRequest,
} from './protocol'

class GnauralEditorStoreError extends Error {
  public readonly status: number

  public constructor(aStatus: number, aMessage: string) {
    super(aMessage)
    this.name = 'GnauralEditorStoreError'
    this.status = aStatus
  }
}

interface ResolvedEditorFile {
  readonly baseName: string
  readonly filePath: string
  readonly parentDir: string
}

interface PatchVoiceStateResult {
  readonly filePath: string
  readonly modifiedAtMs: number
  readonly savedAt: string
  readonly changed: boolean
  readonly voiceId: number
  readonly voiceIndex: number
}

interface PatchVoiceStatesItemResult {
  readonly voiceId: number
  readonly voiceIndex: number
  readonly changed: boolean
}

interface PatchVoiceStatesResult {
  readonly filePath: string
  readonly modifiedAtMs: number
  readonly savedAt: string
  readonly changed: boolean
  readonly items: readonly PatchVoiceStatesItemResult[]
}

interface PatchedVoiceXmlResult {
  readonly content: string
  readonly voiceIndex: number
}

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

// Still used by the voice-XML patcher (replaceOrInsertVoiceTag) — the history file-name helpers
// that also used it are gone with the `.history` subsystem (TE1.2).
const escapeRegExp = (aValue: string): string => {
  return aValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Код ошибки Node/Bun (`EPERM`, `EBUSY`…), если он есть. */
const errorCodeOf = (aError: unknown): string | null => {
  const code = (aError as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : null
}

const truncateModifiedAtMs = (aValue: number): number => {
  return Math.trunc(aValue)
}

const normalizeMessage = (aValue: string): string => {
  const normalized = aValue.replace(/\s+/g, ' ').trim()
  return normalized === '' ? 'Invalid XML document' : normalized
}

const validateXmlContent = (aContent: string): void => {
  const result = XMLValidator.validate(aContent)
  if (result === true) {
    return
  }

  const message = result.err.msg ?? 'Invalid XML document'
  throw new GnauralEditorStoreError(400, normalizeMessage(message))
}

const escapeXmlText = (aValue: string): string => {
  return aValue
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const normalizeHexColor = (aValue: string): string => {
  const trimmed = aValue.trim()
  if (!HEX_COLOR_PATTERN.test(trimmed)) {
    throw new GnauralEditorStoreError(400, 'color must be a hex value in the #RRGGBB format')
  }

  return trimmed.toUpperCase()
}

const replaceOrInsertVoiceTag = (
  aVoiceBlock: string,
  aTagName: string,
  aTagValue: string,
  aChildIndent: string,
  aLineBreak: string,
): string => {
  const escapedTagName = escapeRegExp(aTagName)
  const tagPattern = new RegExp(`(<${escapedTagName}>)[\\s\\S]*?(</${escapedTagName}>)`)
  const encodedValue = escapeXmlText(aTagValue)

  if (tagPattern.test(aVoiceBlock)) {
    return aVoiceBlock.replace(tagPattern, `$1${encodedValue}$2`)
  }

  const insertion = `${aLineBreak}${aChildIndent}<${aTagName}>${encodedValue}</${aTagName}>`
  const anchors = ['entrycount', 'entries']

  for (const anchor of anchors) {
    const anchorPattern = new RegExp(`(${aLineBreak}[\\t ]*<${anchor}>)`)
    if (anchorPattern.test(aVoiceBlock)) {
      return aVoiceBlock.replace(anchorPattern, `${insertion}$1`)
    }
  }

  const closingPattern = new RegExp(`(${aLineBreak}[\\t ]*</voice>)`)
  if (closingPattern.test(aVoiceBlock)) {
    return aVoiceBlock.replace(closingPattern, `${insertion}$1`)
  }

  return `${aVoiceBlock}${insertion}${aLineBreak}</voice>`
}

const patchVoiceXmlState = (
  aContent: string,
  aVoiceId: number,
  aPatch: {
    readonly hidden?: boolean
    readonly muted?: boolean
    readonly color?: string
  },
): PatchedVoiceXmlResult => {
  if (aPatch.hidden === undefined && aPatch.muted === undefined && aPatch.color === undefined) {
    throw new GnauralEditorStoreError(400, 'At least one of hidden, muted, or color must be provided')
  }

  const lineBreak = aContent.includes('\r\n') ? '\r\n' : '\n'
  const voicePattern = /<voice>[\s\S]*?<\/voice>/g
  const voiceIdPattern = new RegExp(`<id>\\s*${aVoiceId}\\s*<\\/id>`)
  let voiceIndex = 0

  for (const match of aContent.matchAll(voicePattern)) {
    const voiceBlock = match[0]
    if (!voiceIdPattern.test(voiceBlock)) {
      voiceIndex += 1
      continue
    }

    const startIndex = match.index ?? 0
    const childIndent = voiceBlock.match(/\r?\n([\t ]+)<id>/)?.[1] ?? '    '
    let nextVoiceBlock = voiceBlock

    if (aPatch.muted !== undefined) {
      nextVoiceBlock = replaceOrInsertVoiceTag(nextVoiceBlock, 'voice_mute', aPatch.muted ? '1' : '0', childIndent, lineBreak)
    }

    if (aPatch.hidden !== undefined) {
      nextVoiceBlock = replaceOrInsertVoiceTag(nextVoiceBlock, 'mindwave_hidden', aPatch.hidden ? '1' : '0', childIndent, lineBreak)
    }

    if (aPatch.color !== undefined) {
      nextVoiceBlock = replaceOrInsertVoiceTag(nextVoiceBlock, 'mindwave_color', aPatch.color, childIndent, lineBreak)
    }

    if (nextVoiceBlock === voiceBlock) {
      return {
        content: aContent,
        voiceIndex,
      }
    }

    return {
      content: `${aContent.slice(0, startIndex)}${nextVoiceBlock}${aContent.slice(startIndex + voiceBlock.length)}`,
      voiceIndex,
    }
  }

  throw new GnauralEditorStoreError(404, 'Voice not found in Gnaural file')
}

// track-editor TE1.2 (TE-D1): the `.history` subsystem is gone — no autosave/list/content/restore
// and no snapshots on save. The `.history` folders already on disk are user data: we simply stop
// reading and writing them. Drafts now live in the undo-log instead (TE-D5).
export interface GnauralEditorStore {
  loadDocument(aRequestedPath: string, aAllowedRoots: readonly string[]): Promise<AudioEditorDocumentResponse>
  saveDocument(aRequest: AudioEditorSaveRequest, aAllowedRoots: readonly string[]): Promise<AudioEditorSaveResponse>
  patchVoiceState(aRequest: AudioScheduleVoicePatchRequest, aAllowedRoots: readonly string[]): Promise<PatchVoiceStateResult>
  patchVoiceStates(aRequests: readonly AudioScheduleVoicePatchRequest[], aAllowedRoots: readonly string[]): Promise<PatchVoiceStatesResult>
  /** new-project NP2.3 (NP-D5, шаг 2): дождаться, пока очередь записей ЭТОГО файла опустеет.
   *  Нужно тому, кто собирается переименовать документ: сохранение здесь не атомарно одним
   *  вызовом — оно пишет временный файл рядом, отдаёт его движку на проверку и только потом
   *  делает `rename` поверх исходного. Переименовать файл посреди этой тройки значит потерять
   *  правку (rename ляжет на старое имя, которого уже нет) или оставить рядом `.tmp-…`. */
  waitForWrites(aFilePath: string): Promise<void>
}

class GnauralEditorStoreImpl implements GnauralEditorStore {
  private readonly gnauralCwd: string
  private readonly gnauralExePath: string
  private readonly writeQueues = new Map<string, Promise<void>>()

  public constructor(aServerDir: string) {
    void aServerDir
    const gnauralPathInfo = resolveGnauralExecutablePath()
    this.gnauralCwd = gnauralPathInfo.gnauralCwd
    this.gnauralExePath = gnauralPathInfo.gnauralExePath
  }

  public async loadDocument(aRequestedPath: string, aAllowedRoots: readonly string[]): Promise<AudioEditorDocumentResponse> {
    const resolvedFile = await this.resolveEditorFile(aRequestedPath, aAllowedRoots)
    const file = Bun.file(resolvedFile.filePath)
    if (!(await file.exists())) {
      throw new GnauralEditorStoreError(404, 'Gnaural file not found')
    }

    const fileStat = await stat(resolvedFile.filePath)
    return {
      filePath: resolvedFile.filePath,
      content: await file.text(),
      modifiedAtMs: truncateModifiedAtMs(fileStat.mtimeMs),
    }
  }

  public async saveDocument(aRequest: AudioEditorSaveRequest, aAllowedRoots: readonly string[]): Promise<AudioEditorSaveResponse> {
    return this.withFileLock(aRequest.path, async () => {
      const resolvedFile = await this.resolveEditorFile(aRequest.path, aAllowedRoots)
      const currentDocument = await this.readLiveDocument(resolvedFile)
      this.assertExpectedModifiedAt(currentDocument.modifiedAtMs, aRequest.expectedModifiedAtMs)

      if (currentDocument.content === aRequest.content) {
        return {
          filePath: resolvedFile.filePath,
          modifiedAtMs: currentDocument.modifiedAtMs,
          savedAt: new Date(currentDocument.modifiedAtMs).toISOString(),
          changed: false,
        }
      }

      validateXmlContent(aRequest.content)
      await this.commitValidatedContent(resolvedFile, aRequest.content)

      const updatedStat = await stat(resolvedFile.filePath)

      return {
        filePath: resolvedFile.filePath,
        modifiedAtMs: truncateModifiedAtMs(updatedStat.mtimeMs),
        savedAt: new Date(updatedStat.mtimeMs).toISOString(),
        changed: true,
      }
    })
  }

  public async patchVoiceState(aRequest: AudioScheduleVoicePatchRequest, aAllowedRoots: readonly string[]): Promise<PatchVoiceStateResult> {
    const result = await this.patchVoiceStates([aRequest], aAllowedRoots)
    const item = result.items[0]

    return {
      filePath: result.filePath,
      modifiedAtMs: result.modifiedAtMs,
      savedAt: result.savedAt,
      changed: item?.changed ?? result.changed,
      voiceId: item?.voiceId ?? aRequest.voiceId,
      voiceIndex: item?.voiceIndex ?? 0,
    }
  }

  public async patchVoiceStates(
    aRequests: readonly AudioScheduleVoicePatchRequest[],
    aAllowedRoots: readonly string[],
  ): Promise<PatchVoiceStatesResult> {
    if (aRequests.length === 0) {
      throw new GnauralEditorStoreError(400, 'At least one voice-state patch is required')
    }

    const basePath = aRequests[0].path
    if (basePath.trim() === '') {
      throw new GnauralEditorStoreError(400, 'path is required')
    }

    for (const request of aRequests) {
      if (request.path !== basePath) {
        throw new GnauralEditorStoreError(400, 'All voice-state patches must target the same file')
      }

      if (request.hidden === undefined && request.muted === undefined && request.color === undefined) {
        throw new GnauralEditorStoreError(400, 'At least one of hidden, muted, or color is required')
      }
    }

    return this.withFileLock(basePath, async () => {
      const resolvedFile = await this.resolveEditorFile(basePath, aAllowedRoots)
      const currentDocument = await this.readLiveDocument(resolvedFile)
      let nextContent = currentDocument.content
      const items: PatchVoiceStatesItemResult[] = []

      for (const request of aRequests) {
        const normalizedPatch = {
          hidden: request.hidden,
          muted: request.muted,
          color: request.color === undefined ? undefined : normalizeHexColor(request.color),
        }
        const nextDocument = patchVoiceXmlState(nextContent, request.voiceId, normalizedPatch)
        const changed = nextDocument.content !== nextContent

        items.push({
          voiceId: request.voiceId,
          voiceIndex: nextDocument.voiceIndex,
          changed,
        })
        nextContent = nextDocument.content
      }

      if (nextContent === currentDocument.content) {
        return {
          filePath: resolvedFile.filePath,
          modifiedAtMs: currentDocument.modifiedAtMs,
          savedAt: new Date(currentDocument.modifiedAtMs).toISOString(),
          changed: false,
          items,
        }
      }

      validateXmlContent(nextContent)
      await this.commitValidatedContent(resolvedFile, nextContent)

      const updatedStat = await stat(resolvedFile.filePath)

      return {
        filePath: resolvedFile.filePath,
        modifiedAtMs: truncateModifiedAtMs(updatedStat.mtimeMs),
        savedAt: new Date(updatedStat.mtimeMs).toISOString(),
        changed: true,
        items,
      }
    })
  }

  private async resolveEditorFile(
    aRequestedPath: string,
    aAllowedRoots: readonly string[],
  ): Promise<ResolvedEditorFile> {
    const resolvedAudioFile = resolveAllowedAudioFilePath(aRequestedPath, aAllowedRoots)
    if (resolvedAudioFile === null) {
      throw new GnauralEditorStoreError(403, 'Requested audio file is outside the allowed roots or has an unsupported type')
    }

    if (resolvedAudioFile.fileKind !== 'gnaural') {
      throw new GnauralEditorStoreError(400, 'Only .gnaural files support editor access')
    }

    // TE1.2: the `.history` placement check (AC3.1) and its read/write split (EH2.1) are both gone —
    // nothing creates a `.history` sibling any more, so there is nothing left to place. The file
    // itself is still validated against the allowed roots by resolveAllowedAudioFilePath above.
    const parentDir = dirname(resolvedAudioFile.filePath)

    return {
      baseName: basename(resolvedAudioFile.filePath),
      filePath: resolvedAudioFile.filePath,
      parentDir: await this.canonicalizePath(parentDir),
    }
  }

  private async canonicalizePath(aPath: string): Promise<string> {
    try {
      return await realpath(aPath)
    } catch {
      return resolve(aPath)
    }
  }

  private async readLiveDocument(aResolvedFile: ResolvedEditorFile): Promise<AudioEditorDocumentResponse> {
    const file = Bun.file(aResolvedFile.filePath)
    if (!(await file.exists())) {
      throw new GnauralEditorStoreError(404, 'Gnaural file not found')
    }

    const fileStat = await stat(aResolvedFile.filePath)

    return {
      filePath: aResolvedFile.filePath,
      content: await file.text(),
      modifiedAtMs: truncateModifiedAtMs(fileStat.mtimeMs),
    }
  }

  private assertExpectedModifiedAt(aActualModifiedAtMs: number, aExpectedModifiedAtMs: number): void {
    if (aActualModifiedAtMs !== truncateModifiedAtMs(aExpectedModifiedAtMs)) {
      throw new GnauralEditorStoreError(409, 'The file was changed outside the editor. Reload it before saving again.')
    }
  }

  private async commitValidatedContent(aResolvedFile: ResolvedEditorFile, aContent: string): Promise<void> {
    // Документ-ссылка (LMX7.2): rename поверх неё сделал бы из ссылки обычный файл, а настоящий остался бы старым.
    const isLink = await lstat(aResolvedFile.filePath).then((aStat) => aStat.isSymbolicLink(), () => false)
    const targetPath = isLink ? await this.canonicalizePath(aResolvedFile.filePath) : aResolvedFile.filePath
    const targetDir = isLink ? dirname(targetPath) : aResolvedFile.parentDir
    const mode = await this.writableModeOf(aResolvedFile.baseName, targetPath)
    const tempFilePath = join(targetDir, `.${aResolvedFile.baseName}.tmp-${randomUUID()}.gnaural`)

    try {
      try {
        if (mode === null) {
          await Bun.write(tempFilePath, aContent)
        } else {
          // Права — сразу при создании: личный документ (600) и на миг не должен стать виден другим. chmod — ради umask.
          await writeFile(tempFilePath, aContent, { encoding: 'utf8', mode })
          await chmod(tempFilePath, mode)
        }
      } catch (error) {
        // QF1 (F-0070, п. 4): временный файл — НОВОЕ имя с uuid, держать его некому. EPERM/EACCES
        // здесь — нет прав писать в папку (замер QF1: запрет ACL на запись в папку → EPERM на open).
        // Повтором это не лечится, и клиент обязан сказать «нет прав», а не «занят другой программой».
        const code = errorCodeOf(error)
        if (code === 'EPERM' || code === 'EACCES') {
          throw new GnauralEditorStoreError(403, `No write permission in the folder of ${aResolvedFile.baseName} (${code})`)
        }
        throw error
      }
      await this.validateStagedFile(tempFilePath)
      try {
        await rename(tempFilePath, targetPath)
      } catch (error) {
        throw (await this.readOnlyRefusal(aResolvedFile, error)) ?? error
      }
    } finally {
      await rm(tempFilePath, { force: true }).catch(() => {
        // Ignore temp cleanup failures.
      })
    }
  }

  /**
   * Linux и macOS (LMX7.2): права документа для нового файла; `null` — Windows или документа нет. Rename там проходит и
   * поверх файла «только для чтения», поэтому отказ — заранее, той же фразой, что у readOnlyRefusal.
   */
  private async writableModeOf(aBaseName: string, aTargetPath: string): Promise<number | null> {
    if (process.platform === 'win32') return null
    const mode = await stat(aTargetPath).then((aStat) => aStat.mode & 0o777, () => null)
    if (mode === null) return null
    await access(aTargetPath, constants.W_OK).catch((aError: unknown) => {
      throw new GnauralEditorStoreError(403, `${aBaseName} is read-only — clear the read-only attribute to save (${errorCodeOf(aError)})`)
    })
    return mode
  }

  /**
   * QF1 (F-0070, п. 4): rename поверх документа отказал EPERM/EACCES. На Windows так отвечают ДВЕ
   * разные беды (замер QF1, bun 1.3.13): документ открыт другой программой (пройдёт, когда отпустят) и
   * документ с атрибутом «только для чтения» (не пройдёт никогда). По коду их не различить, а по stat
   * — да: у документа «только для чтения» нет бита записи (замер критика QF1: rw → 666, ro → 444).
   * Только чтение — 403 с понятной фразой (клиент перестаёт звать это «занят»); иначе — исходный отказ
   * как есть (500 с кодом Node — клиент повторяет «занят»).
   */
  private async readOnlyRefusal(aResolvedFile: ResolvedEditorFile, aError: unknown): Promise<GnauralEditorStoreError | null> {
    const code = errorCodeOf(aError)
    if (code !== 'EPERM' && code !== 'EACCES') return null
    const mode = await stat(aResolvedFile.filePath).then((aStat) => aStat.mode, () => null)
    if (mode === null || (mode & 0o200) !== 0) return null
    return new GnauralEditorStoreError(403, `${aResolvedFile.baseName} is read-only — clear the read-only attribute to save (${code})`)
  }

  private async validateStagedFile(aTempFilePath: string): Promise<void> {
    let child: Subprocess<'ignore', 'ignore', 'pipe'>

    try {
      child = Bun.spawn([
        this.gnauralExePath,
        '--dump-schedule',
        aTempFilePath,
      ], {
        cwd: this.gnauralCwd,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to spawn Gnaural validation process'
      throw new GnauralEditorStoreError(500, message)
    }

    let stderrText = ''
    let exitCode = 0

    try {
      const result = await Promise.all([
        new Response(child.stderr).text(),
        child.exited,
      ])
      stderrText = result[0]
      exitCode = result[1]
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to read Gnaural validation output'
      throw new GnauralEditorStoreError(500, message)
    }

    if (exitCode !== 0) {
      const message = stderrText.trim() || `Gnaural validation failed with exit code ${exitCode}`
      throw new GnauralEditorStoreError(400, message)
    }
  }

  public async waitForWrites(aFilePath: string): Promise<void> {
    // Ключ — тот же, что у withFileLock, иначе ждали бы чужую очередь. В карте лежит ХВОСТ всей
    // цепочки (каждая новая задача пристраивается к предыдущей и заменяет запись), поэтому одного
    // ожидания хватает на все уже поставленные записи. Своей задачи НЕ ставим: ждать надо то, что
    // уже в полёте, а не занимать замок — держатель тут же пойдёт делать rename этого файла.
    const queueKey = pathCaseKey(resolve(aFilePath))
    // Хвост не отвергается никогда (withFileLock гасит и успех, и отказ), так что await безопасен.
    await (this.writeQueues.get(queueKey) ?? Promise.resolve())
  }

  private async withFileLock<T>(aFilePath: string, aAction: () => Promise<T>): Promise<T> {
    const queueKey = pathCaseKey(resolve(aFilePath))
    const previous = this.writeQueues.get(queueKey) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(aAction)

    const queueTail = next.then(() => undefined, () => undefined)
    this.writeQueues.set(queueKey, queueTail)

    try {
      return await next
    } finally {
      if (this.writeQueues.get(queueKey) === queueTail) {
        this.writeQueues.delete(queueKey)
      }
    }
  }
}

export const isGnauralEditorStoreError = (aValue: unknown): aValue is GnauralEditorStoreError => {
  return aValue instanceof GnauralEditorStoreError
}

export const createGnauralEditorStore = (aServerDir: string): GnauralEditorStore => {
  return new GnauralEditorStoreImpl(aServerDir)
}
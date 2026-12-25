// gnauralcore-audit-fixes GAF4.1 (GAF-D6, GAF-D13): договор следа ui-diag — пачка, отказ сервера и повтор, строка
// начала сеанса, формат полей обоих модулей. Формат строк читают сценарии uitest; очередь отправки обязана не терять
// строки молча («строки нет» нельзя путать с «строка потерялась», journal-diag.ts).
//
// Модули держат буфер, номер строки и признак сеанса в себе, а bun test делит их между файлами. Поэтому здесь
// поднимаются СВЕЖИЕ копии исходников из временного каталога: относительные импорты переписываются на папку
// оригинала, выключатель ставится нужным. Настоящий выключатель при этом не проверяется — его меняют по делу.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

type Fields = Readonly<Record<string, string | number | boolean | null | undefined>>
type Say = (aWhat: string, aFields?: Fields) => void

const tempDir = mkdtempSync(join(tmpdir(), 'gnaural-diag-lines-'))
let copies = 0

/** Копия модуля с выключателем в нужном положении; `aFlag` — начало строки выключателя до значения. */
async function freshModule(aFile: string, aFlag: string, aEnabled: boolean): Promise<Record<string, unknown>> {
  const source = readFileSync(join(import.meta.dir, aFile), 'utf8')
  const flag = new RegExp(`^(${aFlag} = )(true|false)$`, 'mu')
  expect(source).toMatch(flag)
  const text = source
    .replace(flag, `$1${String(aEnabled)}`)
    .replace(/(from\s+['"])(\.\.?\/[^'"]+)(['"])/gu, (_all, aHead: string, aPath: string, aTail: string) =>
      `${aHead}${join(import.meta.dir, aPath).replaceAll('\\', '/')}${aTail}`)
  copies += 1
  const path = join(tempDir, `${copies}-${aFile}`)
  writeFileSync(path, text)
  return (await import(pathToFileURL(path).href)) as Record<string, unknown>
}

interface DiagCase {
  readonly name: string
  readonly file: string
  readonly flag: string
  readonly banner: RegExp
  readonly say: (aModule: Record<string, unknown>) => Say
  /** Строка целиком — то, что уходит на сервер. */
  readonly line: (aSeq: number, aWhat: string) => RegExp
  readonly consolePrefix: string
}
const HEAD = (aSeq: number): string => `^#${String(aSeq).padStart(5, '0')}/[0-9a-z]{4} [ \\d]{6}\\dms `
const CASES: readonly DiagCase[] = [
  {
    name: 'journalDiag',
    file: 'journal-diag.ts',
    flag: 'const JOURNAL_DIAG_MANUAL',
    banner: /^\n===== UI session start \d{4}-\d\d-\d\dT[\d:.]+Z instance=[0-9a-z]{4} =====$/u,
    say: (aModule) => aModule.journalDiag as Say,
    line: (aSeq, aWhat) => new RegExp(`${HEAD(aSeq)}\\[journal\\] ${aWhat}$`, 'u'),
    consolePrefix: '',
  },
  {
    name: 'resynthDiag',
    file: 'resynth-diag.ts',
    flag: 'export const RESYNTH_DIAG_ENABLED',
    banner: /^\n===== resynth session start \d{4}-\d\d-\d\dT[\d:.]+Z instance=[0-9a-z]{4} =====$/u,
    say: (aModule) => (aWhat, aFields) =>
      (aModule.resynthDiag as (aWho: string, aWhat: string, aFields?: Fields) => void)('spectrum#1', aWhat, aFields),
    line: (aSeq, aWhat) => new RegExp(`${HEAD(aSeq)}spectrum#1 \\| ${aWhat}$`, 'u'),
    consolePrefix: '[resynth] ',
  },
]

interface Post {
  readonly lines: string[]
  readonly keepalive: boolean
  readonly method: string | undefined
  readonly headers: unknown
}
/** Метка своих строк: в этот же fetch могут прийти запросы соседних файлов набора. */
const MARK = 'gaf41-'
let posts: Post[] = []
let answer: (aPost: Post, aIndex: number) => Promise<Response> | Response = () => new Response('{}')
const originalFetch = globalThis.fetch
let consoleSpy: ReturnType<typeof spyOn<Console, 'info'>>
let printed: string[] = []

beforeEach(() => {
  posts = []
  printed = []
  answer = () => new Response('{}')
  globalThis.fetch = ((aInput: unknown, aInit?: RequestInit) => {
    const body = typeof aInit?.body === 'string' ? aInit.body : ''
    if (aInput !== '/api/ui-diag' || !body.includes(MARK)) return Promise.resolve(new Response('{}'))
    const post: Post = {
      lines: (JSON.parse(body) as { lines: string[] }).lines,
      keepalive: aInit?.keepalive === true,
      method: aInit?.method,
      headers: aInit?.headers,
    }
    posts.push(post)
    // Бросок самой answer остаётся синхронным: код ждёт и такого.
    return Promise.resolve(answer(post, posts.length - 1))
  }) as unknown as typeof fetch
  consoleSpy = spyOn(console, 'info').mockImplementation((...aArgs: unknown[]) => {
    const text = String(aArgs[0])
    if (text.includes(MARK)) printed.push(text)
  })
})
afterEach(() => {
  consoleSpy.mockRestore()
  globalThis.fetch = originalFetch
})
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

const sleep = async (aMs: number): Promise<void> => await new Promise((aResolve) => setTimeout(aResolve, aMs))
async function waitPosts(aCount: number): Promise<void> {
  const deadline = Date.now() + 3_000
  while (posts.length < aCount) {
    if (Date.now() > deadline) throw new Error(`пачек ${posts.length}, ждали ${aCount}`)
    await sleep(5)
  }
}
/** Дольше отсрочки отправки (250 мс): лишняя пачка успела бы уйти. */
const quiet = async (): Promise<void> => await sleep(350)
const whats = (aPost: Post | undefined): string[] =>
  (aPost?.lines ?? []).map((aLine) => /gaf41-\S+/u.exec(aLine)?.[0] ?? 'начало сеанса')

for (const c of CASES) {
  describe(`${c.name}: очередь отправки`, () => {
    test('строки одного такта уходят одной пачкой; начало сеанса — первой строкой и один раз', async () => {
      const say = c.say(await freshModule(c.file, c.flag, true))
      say(`${MARK}a`)
      say(`${MARK}b`)
      say(`${MARK}c`)
      expect(posts).toHaveLength(0)
      await waitPosts(1)
      expect(posts[0]!.method).toBe('POST')
      expect(posts[0]!.headers).toEqual({ 'content-type': 'application/json' })
      expect(posts[0]!.keepalive).toBe(true)
      expect(posts[0]!.lines).toHaveLength(4)
      expect(posts[0]!.lines[0]).toMatch(c.banner)
      for (const [i, what] of ['a', 'b', 'c'].entries()) expect(posts[0]!.lines[i + 1]).toMatch(c.line(i, `${MARK}${what}`))
      expect(printed).toEqual(posts[0]!.lines.slice(1).map((aLine) => `${c.consolePrefix}${aLine}`))

      say(`${MARK}d`)
      await waitPosts(2)
      expect(posts[1]!.lines).toHaveLength(1)
      expect(posts[1]!.lines[0]).toMatch(c.line(3, `${MARK}d`))
      await quiet()
      expect(posts).toHaveLength(2)
    })

    test('сервер отказал — пачка возвращается целиком и встаёт ПЕРЕД новыми строками', async () => {
      const say = c.say(await freshModule(c.file, c.flag, true))
      answer = (_aPost, aIndex) => {
        if (aIndex > 0) return new Response('{}')
        say(`${MARK}пока-летело`)
        return new Response('{}', { status: 503 })
      }
      say(`${MARK}a`)
      say(`${MARK}b`)
      await waitPosts(2)
      expect(whats(posts[0])).toEqual(['начало сеанса', `${MARK}a`, `${MARK}b`])
      expect(whats(posts[1])).toEqual(['начало сеанса', `${MARK}a`, `${MARK}b`, `${MARK}пока-летело`])
      expect(posts[1]!.lines.slice(0, 3)).toEqual(posts[0]!.lines)
      expect(posts[1]!.lines[3]).toMatch(c.line(2, `${MARK}пока-летело`))
      await quiet()
      expect(posts).toHaveLength(2)
    })

    test('запрос с keepalive отклонён — та же пачка сразу обычным запросом; отклонён и он — повтор позже', async () => {
      const say = c.say(await freshModule(c.file, c.flag, true))
      answer = (_aPost, aIndex) => (aIndex < 2 ? Promise.reject(new TypeError('Failed to fetch')) : new Response('{}'))
      say(`${MARK}a`)
      await waitPosts(1)
      const firstAt = Date.now()
      await waitPosts(2)
      expect(Date.now() - firstAt).toBeLessThan(150) // без отсрочки очереди
      await waitPosts(3)
      expect(posts.map((aPost) => aPost.keepalive)).toEqual([true, false, true])
      expect(posts[1]!.lines).toEqual(posts[0]!.lines)
      expect(posts[2]!.lines).toEqual(posts[0]!.lines)
      await quiet()
      expect(posts).toHaveLength(3)
    })

    test('обычный запрос вслед за отклонённым получил отказ сервера — пачка тоже возвращается', async () => {
      const say = c.say(await freshModule(c.file, c.flag, true))
      answer = (_aPost, aIndex) => {
        if (aIndex === 0) return Promise.reject(new TypeError('Failed to fetch'))
        return new Response('{}', { status: aIndex === 1 ? 500 : 200 })
      }
      say(`${MARK}a`)
      await waitPosts(3)
      expect(posts[2]!.lines).toEqual(posts[0]!.lines)
    })

    test('fetch бросил сам — в приложение не выходит, пачка уходит следующей попыткой', async () => {
      const say = c.say(await freshModule(c.file, c.flag, true))
      answer = (_aPost, aIndex) => {
        if (aIndex === 0) throw new TypeError('fetch сломан')
        return new Response('{}')
      }
      expect(() => say(`${MARK}a`)).not.toThrow()
      await waitPosts(2)
      expect(posts[1]!.lines).toEqual(posts[0]!.lines)
    })

    test('вторая пачка не уходит, пока летит первая; накопленное не теряется', async () => {
      const say = c.say(await freshModule(c.file, c.flag, true))
      let release: (aResponse: Response) => void = () => undefined
      answer = (_aPost, aIndex) => (aIndex === 0 ? new Promise((aResolve) => { release = aResolve }) : new Response('{}'))
      say(`${MARK}a`)
      await waitPosts(1)
      say(`${MARK}b`)
      await quiet()
      expect(posts).toHaveLength(1)
      release(new Response('{}'))
      await sleep(0)
      say(`${MARK}c`)
      await waitPosts(2)
      expect(whats(posts[1])).toEqual([`${MARK}b`, `${MARK}c`])
    })

    test('выключенный след молчит: ни строки, ни запроса', async () => {
      const say = c.say(await freshModule(c.file, c.flag, false))
      say(`${MARK}a`)
      await quiet()
      expect(posts).toHaveLength(0)
      expect(printed).toHaveLength(0)
    })
  })
}

describe('формат полей', () => {
  const lineOf = async (aCase: DiagCase, aFields: Fields): Promise<string> => {
    aCase.say(await freshModule(aCase.file, aCase.flag, true))(`${MARK}поля`, aFields)
    await waitPosts(1)
    return posts[0]!.lines[1]!.split(`${MARK}поля`)[1]!
  }
  const fields: Fields = { n: 1.5, s: 'два слова', yes: true, no: false, nil: null }

  test('journalDiag: значения как есть — true/false/null словами', async () => {
    expect(await lineOf(CASES[0]!, fields)).toBe(' n=1.5 s=два слова yes=true no=false nil=null')
  })
  test('resynthDiag: да и нет — 1 и 0, поле без значения пропускается', async () => {
    expect(await lineOf(CASES[1]!, { ...fields, gone: undefined })).toBe(' n=1.5 s=два слова yes=1 no=0 nil=null')
  })
  test('resynthDiagMark: разделитель — строка от имени «---»', async () => {
    const module = await freshModule('resynth-diag.ts', CASES[1]!.flag, true)
    ;(module.resynthDiagMark as (aLabel: string) => void)(`${MARK}save`)
    await waitPosts(1)
    expect(posts[0]!.lines[1]).toMatch(new RegExp(`${HEAD(0)}--- \\| ${MARK}save$`, 'u'))
  })
  test('nextDiagId: сквозной номер на все виды', async () => {
    const next = (await freshModule('resynth-diag.ts', CASES[1]!.flag, true)).nextDiagId as (aKind: string) => string
    expect([next('spec'), next('wave'), next('spec')]).toEqual(['spec#1', 'wave#2', 'spec#3'])
  })
})

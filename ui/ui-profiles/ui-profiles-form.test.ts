// ui-profiles UIP3.2 — замки раздела «Профили» (UIP-D4, UIP-D9): настоящие форма, клиент API, обёртка запросов и
// переводы; подменены сервер (fetch) и то, что делает человек в диалогах.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import type { UiTranslate } from '../i18n'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { UiProfile, UiProfileListEntry } from '../protocol'
import { parseUiProfileFile, serializeUiProfile } from './profile-file'
import { uiProfileNameProblem } from './ui-profile-name'
import { useUiProfilesForm } from './ui-profiles-form'

const i18n = createI18n({ locale: 'ru', fallbackLocale: 'en', legacy: false, missingWarn: false, fallbackWarn: false, messages: { en, ru } as Record<string, any> })
const t: UiTranslate = (aKey, aParams) => (i18n.global as unknown as { t: UiTranslate }).t(aKey, aParams ?? {})

const AT = '2027-01-02T10:00:00.000Z'
const profile = (aName: string, aValue = 'false'): UiProfile => ({ name: aName, savedAt: AT, values: { 'follow-viewport': aValue } })

const realFetch = globalThis.fetch
let files: Map<string, UiProfile>
let broken: UiProfileListEntry[]
let defaultAnswer: object
let ownDefault: UiProfile | null
let refuse: ((aMethod: string, aPath: string) => Response | 'silent' | null) | null
const key = (aName: string): string => aName.toLowerCase()
const refusal = (aStatus: number, aError: string): Response => Response.json({ error: aError }, { status: aStatus })

const server = async (aUrl: unknown, aInit?: RequestInit): Promise<Response> => {
  const url = new URL(String(aUrl), 'http://127.0.0.1')
  if (!url.pathname.startsWith('/api/ui-profiles')) return realFetch(aUrl as string, aInit)
  const path = url.pathname.slice('/api/ui-profiles'.length)
  const method = aInit?.method ?? 'GET'
  const refused = refuse?.(method, path) ?? null
  if (refused === 'silent') throw new TypeError('failed to fetch')
  if (refused !== null) return refused
  const name = url.searchParams.get('name') ?? ''
  const body = aInit?.body === undefined ? {} : JSON.parse(String(aInit.body)) as Record<string, any>
  const missing = (aName: string): Response => refusal(404, `No such profile: ${aName}`)
  if (method === 'GET' && path === '') {
    return Response.json({ profiles: [...[...files.values()].map((p) => ({ name: p.name, savedAt: p.savedAt, problem: null })), ...broken], default: (defaultAnswer as { state: string }).state, defaultIsOwn: ownDefault !== null })
  }
  if (path === '/default' && method === 'POST') {
    ownDefault = body.profile as UiProfile
    return Response.json({ profile: ownDefault })
  }
  if (path === '/default' && method === 'DELETE') {
    if (ownDefault === null) return refusal(404, 'There is no default profile of one\'s own')
    ownDefault = null
    return new Response(null, { status: 204 })
  }
  if (path === '/default') return Response.json(defaultAnswer)
  if (path === '/file') return files.has(key(name)) ? Response.json({ profile: files.get(key(name)) }) : missing(name)
  if (path === '/save') {
    const saved = body.profile as UiProfile
    if (files.has(key(saved.name)) && body.overwrite !== true) return refusal(409, `A profile with this name already exists: ${saved.name}`)
    files.set(key(saved.name), saved)
    return Response.json({ profile: saved })
  }
  if (path === '/rename') {
    const old = files.get(key(body.name as string))
    if (old === undefined) return missing(body.name as string)
    if (files.has(key(body.newName as string))) return refusal(409, 'A profile with this name already exists')
    files.delete(key(old.name))
    files.set(key(body.newName as string), { ...old, name: body.newName as string })
    return Response.json({ profile: old })
  }
  if (!files.delete(key(name))) return missing(name)
  return new Response(null, { status: 204 })
}
globalThis.fetch = Object.assign(server, { preconnect: realFetch.preconnect }) as typeof fetch
afterAll(() => { globalThis.fetch = realFetch })

let names: (string | null)[]
let answers: boolean[]
let asked: string[]
let told: string[]
let downloads: [string, string][]
const form = () => useUiProfilesForm({
  t,
  askName: async (aQuestion, aValue) => {
    asked.push([aQuestion.title, aQuestion.message, aValue].filter((aPart) => aPart !== undefined).join(' | '))
    return names.shift() ?? null
  },
  confirm: async (aQuestion) => {
    asked.push(aQuestion.message ?? aQuestion.title)
    return answers.shift() ?? false
  },
  tell: (aType, aMessage) => { told.push(`${aType}: ${aMessage}`) },
  saveFile: (aName, aText) => { downloads.push([aName, aText]) },
  collect: () => ({ 'follow-viewport': 'true' }),
})

beforeEach(() => {
  files = new Map()
  broken = []
  defaultAnswer = { state: 'none' }
  ownDefault = null
  refuse = null
  names = []
  answers = []
  asked = []
  told = []
  downloads = []
})

describe('список', () => {
  test('профили, испорченный файл и состояние профиля по умолчанию', async () => {
    files.set('дом', profile('Дом'))
    broken = [{ name: 'Старый', savedAt: null, problem: 'not-a-profile' }]
    defaultAnswer = { state: 'ready', profile: profile('Заводской') }
    const f = form()
    await f.load()
    expect(f.profiles.value).toEqual([{ name: 'Дом', savedAt: AT, problem: null }, ...broken])
    expect([f.defaultState.value, f.listError.value, f.loading.value]).toEqual(['ready', null, false])
  })

  test('список не загрузился: причина на месте списка, словами интерфейса; потом загрузился', async () => {
    const f = form()
    for (const [answer, reason] of [
      ['silent', 'сервер не ответил — проверьте, что программа запущена, и повторите'],
      [refusal(404, 'API route not found'), 'сервер этой сборки этого не умеет — обновите программу'],
    ] as const) {
      refuse = () => answer
      await f.load()
      expect(f.listError.value).toBe(`Список профилей не загружен: ${reason}`)
    }
    refuse = null
    await f.load()
    expect([f.listError.value, told]).toEqual([null, []])
  })
})

describe('сохранение', () => {
  test('вид с экрана под набранным именем; передумал — ничего', async () => {
    const f = form()
    await f.saveCurrent()
    expect(files.size).toBe(0)
    names = ['Дом']
    await f.saveCurrent()
    expect(files.get('дом')?.values).toEqual({ 'follow-viewport': 'true' })
    expect(f.profiles.value.map((aProfile) => aProfile.name)).toEqual(['Дом'])
    expect(told).toEqual(['positive: Профиль «Дом» сохранён'])
  })

  test('имя занято: заменяется только после «да»; прочий отказ — одним сообщением с причиной', async () => {
    files.set('дом', profile('Дом'))
    const f = form()
    names = ['Дом', 'Дом']
    answers = [false, true]
    await f.saveCurrent()
    expect([files.get('дом')?.values['follow-viewport'], told]).toEqual(['false', []])
    await f.saveCurrent()
    expect(asked.at(-1)).toBe('Профиль «Дом» уже есть. Заменить его?')
    expect([files.get('дом')?.values['follow-viewport'], told]).toEqual(['true', ['positive: Профиль «Дом» сохранён']])

    told = []
    names = ['Иной', 'Иной']
    refuse = (_, aPath) => aPath === '/save' ? refusal(500, 'ENOSPC: no space left') : null
    await f.saveCurrent()
    refuse = (_, aPath) => aPath === '/save' ? 'silent' : null
    await f.saveCurrent()
    expect(told).toEqual([
      'negative: Профиль «Иной» не сохранён: на диске не хватает места',
      'negative: Сервер не ответил — неизвестно, выполнено ли действие. Проверьте список профилей, прежде чем повторять',
    ])
  })
})

describe('строка профиля', () => {
  // UIP-D16
  test('дискета: вид с экрана — в этот профиль, без вопросов; соседний прежний; отказ назван, файл цел', async () => {
    files.set('дом', profile('Дом'))
    files.set('студия', profile('Студия'))
    const f = form()
    await f.saveInto('Дом')
    expect(files.get('дом')?.values).toEqual({ 'follow-viewport': 'true' })
    expect(files.get('дом')?.savedAt).not.toBe(AT)
    expect(f.profiles.value.find((aProfile) => aProfile.name === 'Дом')?.savedAt).toBe(files.get('дом')!.savedAt)
    expect(files.get('студия')).toEqual(profile('Студия'))
    expect([asked, told]).toEqual([[], ['positive: Профиль «Дом» сохранён']])

    told = []
    refuse = (_, aPath) => aPath === '/save' ? refusal(500, 'ENOSPC: no space left') : null
    await f.saveInto('Студия')
    expect(files.get('студия')).toEqual(profile('Студия'))
    expect(told).toEqual(['negative: Профиль «Студия» не сохранён: на диске не хватает места'])
  })

  // UIP-D17
  test('профиль по умолчанию: дискета — без вопросов; заводской возвращается после «да»; отказы названы', async () => {
    defaultAnswer = { state: 'ready', profile: profile('Заводской') }
    files.set('дом', profile('Дом'))
    const f = form()
    await f.load()
    expect(f.isDefaultOwn.value).toBe(false)
    await f.saveInto(null)
    expect(ownDefault!.values).toEqual({ 'follow-viewport': 'true' })
    expect([f.isDefaultOwn.value, files.get('дом'), asked, told]).toEqual([true, profile('Дом'), [], ['positive: Профиль «По умолчанию» сохранён']])

    told = []
    refuse = (aMethod, aPath) => aPath === '/default' && aMethod !== 'GET' ? refusal(500, 'ENOSPC: no space left') : null
    answers = [true, false, true, true]
    await f.saveInto(null)
    await f.returnFactoryDefault()
    expect(told).toEqual([
      'negative: Профиль «По умолчанию» не сохранён: на диске не хватает места',
      'negative: Заводской вид по умолчанию не возвращён: на диске не хватает места',
    ])
    told = []
    refuse = null
    await f.returnFactoryDefault()
    expect([ownDefault !== null, f.isDefaultOwn.value]).toEqual([true, true])
    await f.returnFactoryDefault()
    expect([ownDefault, f.isDefaultOwn.value]).toEqual([null, false])
    await f.returnFactoryDefault() // уже возвращён из другого окна — не отказ
    expect(told).toEqual([])
  })

  test('переименование: новое имя в списке; прежнее или занятое — без потерь', async () => {
    files.set('дом', profile('Дом'))
    files.set('студия', profile('Студия', 'true'))
    const f = form()
    names = ['Дом', 'Студия', 'Вечер']
    await f.rename('Дом')
    await f.rename('Дом')
    expect([...files.keys()]).toEqual(['дом', 'студия'])
    expect(told).toEqual(['negative: Профиль «Дом» не переименован: профиль с таким именем уже есть'])
    await f.rename('Дом')
    expect(f.profiles.value.map((aProfile) => aProfile.name).sort()).toEqual(['Вечер', 'Студия'])
    expect(asked[0]).toBe('Переименовать профиль | Дом')
  })

  test('удаление: только после «да»; уже удалённый — не отказ; отказ назван', async () => {
    files.set('дом', profile('Дом'))
    const f = form()
    answers = [false, true, true, true]
    await f.remove('Дом')
    expect(files.size).toBe(1)
    await f.remove('Дом')
    await f.remove('Дом')
    expect([files.size, f.profiles.value, told]).toEqual([0, [], []])
    refuse = (aMethod) => aMethod === 'DELETE' ? refusal(500, 'EBUSY: resource busy or locked') : null
    await f.remove('Дом')
    expect(told.length).toBe(1)
    expect(told[0]).toStartWith('negative: Профиль «Дом» не удалён: ')
    expect(told[0]).not.toContain('resource')
  })

  test('экспорт: файл читается как профиль; профиль по умолчанию — тоже; отказ назван, файла нет', async () => {
    files.set('дом', profile('Дом'))
    defaultAnswer = { state: 'ready', profile: profile('Заводской', 'true') }
    const f = form()
    await f.exportProfile('Дом')
    await f.exportProfile(null)
    expect(downloads.map(([aName, aText]) => [aName, parseUiProfileFile(aText)])).toEqual([
      ['Дом.json', { ok: true, profile: profile('Дом') }],
      ['Заводской.json', { ok: true, profile: profile('Заводской', 'true') }],
    ])
    defaultAnswer = { state: 'unreadable' }
    await f.exportProfile(null)
    await f.exportProfile('Нет')
    expect(told).toEqual([
      'negative: Профиль «По умолчанию» не экспортирован: файл профиля не читается',
      'negative: Профиль «Нет» не экспортирован: такого профиля уже нет',
    ])
    expect(downloads.length).toBe(2)
  })
})

describe('импорт', () => {
  test('профиль встаёт в список под именем из файла; чужие ему ключи отброшены', async () => {
    const f = form()
    await f.importFile(serializeUiProfile({ ...profile('Дом'), values: { 'follow-viewport': 'false', 'audio-recent-files': '["D:\\\\x"]' } }))
    expect(files.get('дом')).toEqual(profile('Дом'))
    expect(told).toEqual(['positive: Профиль «Дом» добавлен в список'])
  })

  test('не профиль и профиль новой программы — отказ словами; негодное имя внутри — спрошено другое', async () => {
    const f = form()
    await f.importFile('{"a":1}')
    await f.importFile(JSON.stringify({ kind: 'gnaural-ui-profile', schemaVersion: 99, name: 'x', savedAt: AT, values: {} }))
    expect(told).toEqual([
      'negative: Профиль не импортирован: файл не похож на профиль',
      'negative: Профиль не импортирован: профиль сохранён более новой версией программы',
    ])
    names = ['a-b']
    await f.importFile(serializeUiProfile(profile('a/b')))
    expect(asked).toEqual(['Импорт | Символ / в имени файла или папки запрещён. | a/b'])
    expect([...files.keys()]).toEqual(['a-b'])
  })
})

test('имя профиля: правило имени файла на сервере', () => {
  for (const good of ['Дом', ' Дом ', 'a.b', 'x'.repeat(100)]) expect([good, uiProfileNameProblem(good, t)]).toEqual([good, null])
  for (const bad of ['', '  ', 'a/b', 'a?b', 'CON', 'x'.repeat(101)]) expect([bad, uiProfileNameProblem(bad, t) === null]).toEqual([bad, false])
  expect(uiProfileNameProblem('CON', t)).toBe('Имя «CON» недопустимо: точка или пробел в конце либо имя устройства Windows.')
})

// linux-macos LMX6.4, LMX6.5 (LMX-D17, LMX-D14): правила путей и имён UI — той ОС, где лежат документы (сервера), а не
// браузера. Умолчание — Windows: сервер старой сборки поля platform не шлёт.
import { afterEach, describe, expect, test } from 'bun:test'

import { audioRefMatchesResolved, proposeAudioFileRef } from './audio-file-ref'
import { checkFolderName, checkProjectName, checkProjectTarget, isSameProjectPath, joinProjectPath, parseProjectDirectory, projectDirectory } from './project-name-rules'
import { loadServerPlatform, serverPlatform, setServerPlatform } from './server-platform'

const realFetch = globalThis.fetch
afterEach(() => {
  setServerPlatform('win32')
  globalThis.fetch = realFetch
})

const POSIX = ['linux', 'darwin'] as const

describe('платформа сервера', () => {
  test('берётся из /api/fs/info; старый сервер, отказ и незнакомое значение — Windows', async () => {
    const answers: [() => Promise<Response>, string][] = [
      [async () => Response.json({ available: true, url: 'http://127.0.0.1:1', providers: ['local'], platform: 'linux' }), 'linux'],
      [async () => Response.json({ available: true, url: null, providers: [], platform: 'darwin' }), 'darwin'],
      [async () => Response.json({ available: true, url: null, providers: [] }), 'win32'],
      [async () => Response.json({ platform: 'plan9' }), 'win32'],
      [async () => { throw new TypeError('failed to fetch') }, 'win32'],
    ]
    for (const [answer, expected] of answers) {
      setServerPlatform('linux')
      globalThis.fetch = Object.assign(answer, { preconnect: realFetch.preconnect }) as typeof fetch
      await loadServerPlatform()
      expect(serverPlatform()).toBe(expected as ReturnType<typeof serverPlatform>)
    }
  })
})

describe('один ли это документ', () => {
  const same = (aLeft: string, aRight: string) => isSameProjectPath(aLeft, aRight)
  test('Windows и macOS: регистр не различает; Linux: различает', () => {
    expect(same('D:\\Music\\a.gnaural', 'd:/music/A.gnaural')).toBe(true)
    setServerPlatform('darwin')
    expect(same('/Users/u/A.gnaural', '/users/u/a.gnaural')).toBe(true)
    setServerPlatform('linux')
    expect(same('/home/u/A.gnaural', '/home/u/a.gnaural')).toBe(false)
    expect(same('/home/u/A.gnaural', '/home/u/A.gnaural')).toBe(true)
  })
})

describe('путь и имя документа на сервере Linux и macOS', () => {
  test('папка — от «/», разделитель «/»; путь Windows и относительный — отказ', () => {
    for (const platform of POSIX) {
      setServerPlatform(platform)
      expect(parseProjectDirectory('/home//Мои документы/')).toEqual({ ok: true, directory: '/home/Мои документы' })
      expect(parseProjectDirectory('/')).toEqual({ ok: true, directory: '/' })
      for (const bad of ['D:\\Music', 'home/u', '/home/../etc']) expect(parseProjectDirectory(bad)).toMatchObject({ ok: false, problem: 'relative-path' })
      expect(checkProjectTarget('/home/u/лес', '/tmp', 'copy')).toEqual({
        ok: true, fileName: 'лес.gnaural', directory: '/home/u', path: '/home/u/лес.gnaural',
      })
      expect(checkProjectTarget('/лес', '/tmp', 'copy')).toMatchObject({ ok: true, path: '/лес.gnaural' })
      expect(joinProjectPath('/home/a\\b', 'x.gnaural')).toBe('/home/a\\b/x.gnaural')
      expect(projectDirectory('/x.gnaural')).toBe('/')
    }
  })

  test('имя: символы и устройства Windows разрешены, «/» и точка в начале — нет', () => {
    for (const name of ['a:b', 'CON', 'что?']) expect([name, checkProjectName(name).ok]).toEqual([name, false])
    for (const platform of POSIX) {
      setServerPlatform(platform)
      for (const name of ['a:b', 'CON', 'что?']) expect([name, checkProjectName(name).ok]).toEqual([name, true])
      for (const name of ['a/b', '.скрытый', 'a..b', '']) expect([name, checkProjectName(name).ok]).toEqual([name, false])
      expect(checkFolderName('имя.').ok).toBe(true)
      for (const name of ['a/b', '.', '..']) expect([name, checkFolderName(name).ok]).toEqual([name, false])
    }
  })

  test('длина: Linux считает байты, остальные — знаки', () => {
    const long = 'я'.repeat(200)
    for (const [platform, ok] of [['win32', true], ['darwin', true], ['linux', false]] as const) {
      setServerPlatform(platform)
      expect([platform, checkProjectName(long).ok, checkFolderName(long).ok]).toEqual([platform, ok, ok])
    }
  })
})

test('ссылка на аудиофайл: Linux не путает папки, отличные регистром, и принимает «\\» в ссылке', () => {
  expect(proposeAudioFileRef('D:\\M\\a.gnaural', 'd:\\m\\wav\\x.wav')).toBe('wav\\x.wav')
  setServerPlatform('linux')
  expect(proposeAudioFileRef('/m/a.gnaural', '/m/wav/x.wav')).toBe('wav/x.wav')
  expect(proposeAudioFileRef('/m/a.gnaural', '/M/x.wav')).toBe('/M/x.wav')
  expect(audioRefMatchesResolved('wav\\x.wav', '/m/wav/x.wav')).toBe(true)
  expect(audioRefMatchesResolved('X.wav', '/m/x.wav')).toBe(false)
})

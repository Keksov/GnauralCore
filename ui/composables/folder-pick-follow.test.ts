// ЗАМОК NP7.16-fix — КОГДА ОБОЗРЕВАТЕЛЬ ОТДАЁТ ФОРМЕ ПАПКУ ВЖИВУЮ (composables/folder-pick-follow.ts).
// Владелец (приёмка 2026-10-02): «при выборе/создании папки путь к текущему gnaural файлу никак не
// меняется». Правило зовёт FileOpenPanel на каждую смену цели подвала в режиме папки — тем же объектом,
// что здесь (createFolderPickFollow + sameFsPath стора).
import { describe, expect, test } from 'bun:test'

import { sameFsPath } from '../stores/fs-browser'
import { createFolderPickFollow } from './folder-pick-follow'

const DOCS = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents'
const UP = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore'
const NEW = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\1111'

describe('NP7.16-fix: правило следования формы за обозревателем', () => {
  test('до начала выбора ничего не отдаётся — запомненная папка init-а владельцем не выбиралась', () => {
    const follow = createFolderPickFollow(sameFsPath)
    expect(follow.offer('D:\\где-то\\раньше')).toBeNull()
    expect(follow.following()).toBe(false)
  })

  test('папка, с которой выбор начат, — не выбор; любая другая отдаётся, по разу', () => {
    const follow = createFolderPickFollow(sameFsPath)
    follow.start(DOCS)
    expect(follow.offer(DOCS)).toBeNull()
    expect(follow.offer(DOCS.toUpperCase())).toBeNull()
    expect(follow.offer(UP)).toBe(UP)
    expect(follow.offer(`${UP}\\`)).toBeNull()
    expect(follow.offer(NEW)).toBe(NEW)
  })

  test('возвращение к папке, с которой начали, — тоже шаг владельца и тоже отдаётся', () => {
    const follow = createFolderPickFollow(sameFsPath)
    follow.start(DOCS)
    expect(follow.offer(UP)).toBe(UP)
    expect(follow.offer(DOCS)).toBe(DOCS)
  })

  test('после конца выбора — снова тишина; новый выбор начинается со своей папки', () => {
    const follow = createFolderPickFollow(sameFsPath)
    follow.start(DOCS)
    follow.stop()
    expect(follow.offer(UP)).toBeNull()
    follow.start(UP)
    expect(follow.offer(UP)).toBeNull()
    expect(follow.offer(NEW)).toBe(NEW)
  })

  test('пустая цель (папки на экране нет) не отдаётся', () => {
    const follow = createFolderPickFollow(sameFsPath)
    follow.start(DOCS)
    expect(follow.offer(null)).toBeNull()
  })
})

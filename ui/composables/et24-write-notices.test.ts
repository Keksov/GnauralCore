// ЗАМОК ET2.4 (план editor-tabs, ET-D2): ПЛАШКИ ЗАПИСИ ОТ ВСЕХ ВКЛАДОК.
//
// Плашка серии 'document' ведётся ПО ФАЙЛУ: у каждой вкладки своя серия записи своего файла, и плашка
// второго файла не должна переписывать плашку первого, а успех одной вкладки (`notice: null`) — гасить
// плашку другой. Показчик (write-retry-notice.ts) получает события из канала напрямую (`emitWriteRetryEvent`):
// слой дорожек для этого не нужен, а то, что слой кладёт в снятие путь своего файла, запирает
// et24-write-by-tab.test.ts.
//
// Замеряется то, что ушло в Notify (Quasar): создания и обновления плашек, снятия, разовые сообщения.
// Серия секций остаётся ОДНОЙ плашкой — как до ET2.4 (замок QF8 — f0073-section-write-retry.test.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Notify, type QNotifyCreateOptions } from 'quasar'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { UiTranslate } from '../i18n'
import { emitWriteRetryEvent, type WriteRetryNotice } from './write-retry'
import { installWriteRetryNotice } from './write-retry-notice'

const A = 'C:/probe/et24-notice-a.gnaural'
const B = 'C:/probe/et24-notice-b.gnaural'

function makeTranslate(aLocale: 'ru' | 'en'): UiTranslate {
  const i18n = createI18n({ locale: aLocale, fallbackLocale: 'en', legacy: false, missingWarn: false, fallbackWarn: false, messages: { en, ru } as Record<string, any> })
  const global = i18n.global as unknown as { t: UiTranslate }
  return (aKey, aParams) => (aParams === undefined ? global.t(aKey) : global.t(aKey, aParams))
}

interface Shown { readonly id: number; readonly kind: 'create' | 'update' | 'dismiss'; readonly classes: string; readonly message: string; readonly caption: string }
const shown: Shown[] = []
let nextId = 1
const notify = Notify as unknown as { create?: (aOptions: QNotifyCreateOptions) => unknown }
const originalCreate = notify.create
let offNotice: (() => void) | null = null

beforeAll(() => {
  notify.create = (aOptions) => {
    const id = nextId++
    const entry = { id, classes: String(aOptions.classes ?? ''), message: String(aOptions.message ?? ''), caption: String(aOptions.caption ?? '') }
    shown.push({ kind: 'create', ...entry })
    return (aProps?: QNotifyCreateOptions) => {
      shown.push(aProps === undefined
        ? { kind: 'dismiss', ...entry }
        : { kind: 'update', id, classes: String(aProps.classes ?? ''), message: String(aProps.message ?? ''), caption: String(aProps.caption ?? '') })
    }
  }
  offNotice = installWriteRetryNotice(makeTranslate('ru'))
})

beforeEach(() => {
  shown.length = 0
})

afterAll(() => {
  offNotice?.()
  notify.create = originalCreate
})

const busyNotice = (aPath: string, aCode: string | null = 'EPERM'): WriteRetryNotice => ({ kind: 'busy', cause: 'busy', path: aPath, code: aCode })
const show = (aPath: string, aCode?: string | null): void => emitWriteRetryEvent({ type: 'notice', notice: busyNotice(aPath, aCode), path: aPath })
const clear = (aPath?: string): void => emitWriteRetryEvent(aPath === undefined ? { type: 'notice', notice: null } : { type: 'notice', notice: null, path: aPath })
const documentPlaques = (): Shown[] => shown.filter((aEntry) => aEntry.classes === 'write-retry-notice')
const only = (aKind: Shown['kind']): Shown[] => shown.filter((aEntry) => aEntry.kind === aKind)

describe('ET2.4: плашка записи документа — по файлу', () => {
  test('две вкладки — две плашки, каждая называет СВОЙ файл; плашка второго файла первую не переписывает', () => {
    show(A)
    show(B)
    expect(only('create').length).toBe(2)
    expect(only('update').length).toBe(0)
    const [first, second] = only('create')
    expect(first!.id).not.toBe(second!.id)
    expect(first!.caption).toContain('et24-notice-a.gnaural')
    expect(second!.caption).toContain('et24-notice-b.gnaural')
    // Повтор того же файла обновляет СВОЮ плашку на месте, а не плодит третью.
    show(A, 'EBUSY')
    expect(only('create').length).toBe(2)
    expect(only('update').map((aEntry) => aEntry.id)).toEqual([first!.id])
    expect(only('update')[0]!.caption).toContain('EBUSY')
    clear()
  })

  test('успех одной вкладки гасит только её плашку', () => {
    show(A)
    show(B)
    const [first, second] = only('create')
    clear(A)
    expect(only('dismiss').map((aEntry) => aEntry.id)).toEqual([first!.id])
    // Плашка B жива: её следующее обновление идёт в ту же плашку, а не создаёт новую.
    show(B, 'EBUSY')
    expect(only('create').length).toBe(2)
    expect(only('update').map((aEntry) => aEntry.id)).toEqual([second!.id])
    clear(B)
    expect(only('dismiss').map((aEntry) => aEntry.id)).toEqual([first!.id, second!.id])
    // Снятие того, чего нет, ничего не делает.
    clear(A)
    expect(only('dismiss').length).toBe(2)
  })

  test('путь сверяется правилом документа: тот же файл другим написанием — та же плашка', () => {
    show('C:/probe/ET24-Notice-A.gnaural')
    show('c:\\probe\\et24-notice-a.gnaural')
    expect(only('create').length).toBe(1)
    expect(only('update').length).toBe(1)
    clear('C:\\PROBE\\et24-notice-a.gnaural')
    expect(only('dismiss').length).toBe(1)
  })

  test('брошенная серия файла снимает плашку ЭТОГО файла и говорит о нём разовым сообщением; плашка другого жива', () => {
    show(A)
    show(B)
    const [first, second] = only('create')
    emitWriteRetryEvent({ type: 'abandoned', path: A, cause: 'busy' })
    expect(only('dismiss').map((aEntry) => aEntry.id)).toEqual([first!.id])
    const toast = shown.filter((aEntry) => aEntry.classes === 'write-retry-abandoned')
    expect(toast.length).toBe(1)
    expect(toast[0]!.message).toContain('et24-notice-a.gnaural')
    show(B, 'EBUSY')
    expect(only('update').map((aEntry) => aEntry.id)).toEqual([second!.id])
    clear(B)
  })

  test('старые события без пути работают как раньше: снятие без файла гасит плашки документов', () => {
    show(A)
    show(B)
    expect(only('create').length).toBe(2)
    clear()
    expect(only('dismiss').length).toBe(2)
    clear()
    expect(only('dismiss').length).toBe(2) // нечего гасить
  })

  test('серия секций — одна плашка, как была; её успех не трогает плашки документов и наоборот', () => {
    show(A)
    emitWriteRetryEvent({ type: 'notice', notice: busyNotice('C:/probe/et24-project-a'), series: 'sections' })
    emitWriteRetryEvent({ type: 'notice', notice: busyNotice('C:/probe/et24-project-b'), series: 'sections' })
    const sections = shown.filter((aEntry) => aEntry.classes === 'write-retry-notice-sections')
    expect(sections.filter((aEntry) => aEntry.kind === 'create').length).toBe(1) // вторая переписала первую на месте
    expect(sections.filter((aEntry) => aEntry.kind === 'update').length).toBe(1)
    emitWriteRetryEvent({ type: 'notice', notice: null, series: 'sections' })
    expect(only('dismiss').length).toBe(1)
    expect(only('dismiss')[0]!.classes).toBe('write-retry-notice-sections')
    expect(documentPlaques().filter((aEntry) => aEntry.kind === 'dismiss').length).toBe(0)
    clear(A)
    expect(only('dismiss').length).toBe(2)
  })
})

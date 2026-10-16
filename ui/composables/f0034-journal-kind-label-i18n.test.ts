// Замок F-0034 (владелец 2026-08-19: «Три ошибки в js консоле», три предупреждения intlify про
// audio.undoKind_external_plural). Стережёт QA-I39.
//
// Настоящие: vue-i18n (createI18n с той же локалью/резервом, что у хоста — installHostI18n в
// HostKitCore/ui/app/host-i18n.ts), настоящие ru.json и
// en.json модуля, настоящая kindLabel из undo-journal-kind-label.ts и настоящий список видов шагов
// KIND_ICONS — тот же объект, по которому панель рисует иконки. Переписанного хелпера здесь нет: в
// нём и пряталась бы ошибка.
//
// Красный до починки: kindLabel подбирала множественную форму, переводя `..._plural` и сравнивая
// результат с ключом, — на промахе t() печатает три предупреждения, и так на каждой перерисовке.
import { describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import { KIND_ICONS, kindLabel, type KindLabelI18n } from './undo-journal-kind-label'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'

function makeI18n(locale: string): KindLabelI18n {
  // Те же locale/fallbackLocale/legacy, что в installHostI18n (HostKitCore/ui/app/host-i18n.ts).
  const i18n = createI18n({ locale, fallbackLocale: 'en', legacy: false, messages: { en, ru } as Record<string, any> })
  const g = i18n.global as unknown as {
    t: (key: string) => string
    te: (key: string, locale?: string) => boolean
  }
  return { t: (k) => g.t(k), te: (k, l) => (l === undefined ? g.te(k) : g.te(k, l)) }
}

/** intlify пишет промахи в console.warn — ловим их так же, как их видит владелец в консоли. */
function warningsFrom(fn: () => void): string[] {
  const seen: string[] = []
  const real = console.warn
  console.warn = (...args: unknown[]) => { seen.push(args.map((a) => String(a)).join(' ')) }
  try {
    fn()
  } finally {
    console.warn = real
  }
  return seen
}

describe('F-0034: ярлык шага журнала не спрашивает перевод, которого может не быть', () => {
  // БЕЗ этого теста все «0 предупреждений» ниже проходили бы сами собой, если бы intlify молчал в
  // bun test: сначала докажем, что харнесс вообще видит предупреждения — на том самом ключе.
  test('харнесс ловит предупреждения intlify: t() на отсутствующем ключе печатает все три', () => {
    const i18n = makeI18n('ru')
    const seen = warningsFrom(() => { i18n.t('audio.undoKind_external_plural') })

    expect(seen.length).toBe(3)
    expect(seen[0]).toContain("Not found 'audio.undoKind_external_plural' key in 'ru' locale messages")
    expect(seen[1]).toContain("Fall back to translate 'audio.undoKind_external_plural' key with 'en' locale")
    expect(seen[2]).toContain("Not found 'audio.undoKind_external_plural' key in 'en' locale messages")
  })

  test('групповой шаг «Правка вне программы» — ярлык тот же, консоль чистая', () => {
    for (const locale of ['ru', 'en']) {
      const i18n = makeI18n(locale)
      let label = ''
      const seen = warningsFrom(() => { label = kindLabel(i18n, 'external', true) })

      expect(seen).toEqual([])
      expect(label).toBe(locale === 'ru' ? 'Правка вне программы' : 'Edited outside the program')
    }
  })

  test('ни один вид шага, который панель умеет рисовать, не шумит — ни в одном числе', () => {
    for (const locale of ['ru', 'en']) {
      const i18n = makeI18n(locale)
      for (const kind of Object.keys(KIND_ICONS)) {
        for (const plural of [false, true]) {
          let label = ''
          const seen = warningsFrom(() => { label = kindLabel(i18n, kind, plural) })

          expect({ locale, kind, plural, seen }).toEqual({ locale, kind, plural, seen: [] })
          expect(label.length).toBeGreaterThan(0)
          expect(label).not.toContain('undoKind_') // ключ вместо текста = промах, выданный за ярлык
        }
      }
    }
  })

  test('множественная форма всё ещё выигрывает там, где она есть', () => {
    const i18n = makeI18n('ru')
    let one = ''
    let many = ''
    const seen = warningsFrom(() => {
      one = kindLabel(i18n, 'point-edit', false)
      many = kindLabel(i18n, 'point-edit', true)
    })

    expect(seen).toEqual([])
    expect(one).toBe('Правка точки')
    expect(many).toBe('Правка точек')
  })

  test('неизвестный вид шага падает в общую «Правку», а не в ключ', () => {
    const i18n = makeI18n('ru')
    let label = ''
    const seen = warningsFrom(() => { label = kindLabel(i18n, 'zzz-неведомый-вид', true) })

    expect(seen).toEqual([])
    expect(label).toBe('Правка')
  })
})

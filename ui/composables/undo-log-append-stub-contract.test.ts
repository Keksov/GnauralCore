// ЗАМОК QA-I66 — СТАБ ЖУРНАЛА НЕ ОТРАВЛЯЕТ СОСЕДЕЙ ПО ПРОГОНУ.
//
// ЧТО СТЕРЕЖЁТСЯ. `bun test` гоняет весь набор в ОДНОМ процессе, и очередь журнала
// (`pendingUndoLog` в use-project.ts) — модуль на весь прогон: её таймеры переживают `afterAll`
// того файла, который их завёл, и уходят в `globalThis.fetch`, стоящий в это мгновение, то есть в
// стаб СЛЕДУЮЩЕГО файла. Отсюда два правила для любого стаба `/api/projects/undo-log/append`:
//
//   1. подтверждать РОВНО столько коммитов, сколько принято. `dropAcknowledgedUndoLogCommits`
//      режет пачку срезом по `appended + skipped` (undo-log-sync.ts:104), поэтому ответ
//      `appended: 0` не снимает с очереди ничего — а `sendUndoLogBatch` при
//      `rejectedFrom === null` и непустой очереди тут же планирует отправку снова
//      (use-project.ts). Получается вечная пересылка до конца прогона;
//   2. считать только СВОЙ проект. Оракул, читающий всё, что прилетело в стаб, меряет заодно и
//      чужие пачки. Фильтр по `id` можно ставить где угодно — на приёме или на чтении, — но он
//      обязан быть.
//
// ЗАВЕДЁН 2026-09-16 по находке F-0064. Оба правила уже были выучены поодиночке и оба раза остались
// в своём файле: f0024-append-stall сам поймал себя на NaN в `appended` и на чужом трафике
// (комментарии там), а замок QA-I08 (T-99) через год покраснел ровно на этой же паре причин —
// корневой снимок f0019-project (basefreq 210…240) приехал в его `appended` по таймеру пересылки,
// и `find(c => c.type === 'snapshot')` взял ЕГО. Урок, живущий в комментарии одного файла, второй
// файл не спасает; отсюда проверка по всему набору.
//
// ЧТО ЭТО ЗА ПРОВЕРКА И ЧЕГО ОНА НЕ ДОКАЗЫВАЕТ. Это дисциплина над исходником (образец — замок
// единственности палитры в gtrack-voice-color.test.ts), а не доказательство поведения: стаб живёт
// внутри своего файла и в одиночку не исполним. Проверка ловит то, чем оба раза и был дефект, —
// константу в ответе и несфильтрованный сбор; обойти её, написав то же самое иначе, можно. Красной
// она была на коде ДО F-0064 (`appended: 0` в f0019 и в reset-initial-clear-history) — прогнано.
import { describe, expect, test } from 'bun:test'
import { Glob } from 'bun'

const APPEND_URL = '/api/projects/undo-log/append'

/**
 * Комментарии — вон. Иначе проверка читает ПРОЗУ: файлы, где правило объяснено словами, цитируют в
 * комментарии и `appended: 0`, и запрет на него. Поймано на первом же прогоне этого замка — он
 * покраснел на собственных объяснениях в f0019 и в reset-initial-clear-history.
 */
const withoutComments = (aText: string): string =>
  aText.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/(^|[^:])\/\/[^\n]*/gu, '$1')

/** Ветка стаба: от упоминания ручки до следующей ветки `if (url.includes(` того же стаба. */
const appendBranch = (aText: string): string => {
  const at = aText.indexOf(APPEND_URL)
  if (at < 0) return ''
  const rest = aText.slice(at)
  const next = rest.indexOf('if (url.includes(', 1)
  return next < 0 ? rest : rest.slice(0, next)
}

describe('QA-I66: стаб undo-log/append подтверждает принятое и считает только свой проект', () => {
  test('ни один стаб набора не отвечает константой и не собирает чужие пачки', async () => {
    const offenders: string[] = []
    let stubs = 0

    for await (const rel of new Glob('**/*.test.ts').scan({ cwd: 'ui' })) {
      const path = rel.replace(/\\/gu, '/')
      if (path === 'composables/undo-log-append-stub-contract.test.ts') continue
      const text = withoutComments(await Bun.file(`ui/${rel}`).text())
      if (!text.includes(APPEND_URL)) continue
      stubs += 1
      const branch = appendBranch(text)

      // (1) ПОДТВЕРЖДЕНИЕ. Число обязано быть выведено из принятой пачки: константа — это и есть
      // «подтвердить не то, что принял». Ноль запускает вечную пересылку; ненулевая константа
      // так же врёт очереди, просто в другую сторону.
      const constantAck = /appended:\s*\d/u.exec(branch)
      if (constantAck !== null) {
        offenders.push(`${path}: ответ подтверждает константой (${constantAck[0]}), а не длиной принятой пачки`)
      } else if (!/appended:[^,\n]*\.length/u.test(branch)) {
        offenders.push(`${path}: в ответе нет "appended: <принятое>.length" — пачка не будет снята с очереди`)
      }

      // (2) СВОЙ ПРОЕКТ. Сравнение `id` пачки — где угодно в файле: на приёме (QA-I08, F-0019) или
      // на чтении собранного (f0024-append-stall, `sentCidsFor`).
      if (!/\.id\s*===/u.test(text)) {
        offenders.push(`${path}: собранные пачки нигде не отфильтрованы по id проекта — оракул померит чужой трафик`)
      }
    }

    // Предпосылка: проверка действительно что-то просмотрела. Переименуют ручку — молчаливый ноль
    // стабов сделал бы этот замок зелёным навсегда, ничего не проверяя.
    expect(stubs).toBeGreaterThan(0)
    expect(offenders).toEqual([])
  })
})

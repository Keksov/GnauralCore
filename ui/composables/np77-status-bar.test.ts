// ЗАМОК NP7.7 — СТРОКА СОСТОЯНИЯ РЕДАКТОРА ДОРОЖЕК. Два решения владельца на приёмке NP7.1:
//   * NP-D31 — «Поле "длительность" в строке состояния показывает длину расписания, а не
//     отрендеренного звука» (наблюдение NP6.3: голоса 60 и 24 с → поле показывало 24);
//   * NP-D32 — «Free Hand: строка состояния объясняет, что у цикличного расписания значение последней
//     точки равно первой» (поведение прежнее, нужна только подсказка).
//
// ЗАМОК СОСТОИТ ИЗ ТРЁХ ЧАСТЕЙ.
//
//   1. ЧИСТЫЕ ПРАВИЛА: `statusDurationSec` (какую длительность показывает поле) и
//      `clickValueWrapsToFirst` (когда клик теряет значение). Проверяются значениями.
//
//   2. ПРАВИЛО ПОДСКАЗКИ ПРОТИВ НАСТОЯЩЕЙ МОДЕЛИ. `clickValueWrapsToFirst` — утверждение о том, что
//      сделает `commitEdit` (`mirrorCyclicTail`), и сверяется оно с ним самим: тот же путь, что у
//      живого опа (`planFreeHandPoint` → `insertPoint`/`appendPoint`), на собственном экземпляре
//      `GTrackModel`, в обеих обёртках. Разойдись правило с моделью — подсказка врала бы.
//
//   3. ПО ИСХОДНИКАМ: что поле, зажим ввода позиции и автоподбор формата берут ОДНО число, и что
//      подсказку показывает обработчик клика по правилу, спрошенному ДО жеста. Компонентных тестов в
//      репозитории нет, `bun test` не разбирает SFC — поэтому текстом, тем же приёмом, что
//      np62-free-hand.test.ts (ЧАСТЬ 2). Поведение запирает живая проба
//      `MindWaveCore/uitest/src/probe-free-hand.ts` (фазы 0, 3, 4, 4б).
//
// Синглтонов файл не трогает вовсе: ни pinia, ни слоя дорожек, ни fetch. Модель части 2 — свой
// экземпляр класса, а не общий слой.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'

import { clickValueWrapsToFirst, curvePointAt, planFreeHandPoint } from './free-hand-point'
import { GTrackModel, createGTrackHistory, newPointId, type GTrackPoint } from './gtrack-model'
import { autoPickFormat, statusDurationSec } from './time-format'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'

// ---------------------------------------------------------------------------------------------
// ЧАСТЬ 1 — ЧИСТЫЕ ПРАВИЛА
// ---------------------------------------------------------------------------------------------

describe('NP-D31: какую длительность показывает строка состояния (statusDurationSec)', () => {
  // Наблюдение, из которого выросло решение: расписание 60 с, звук 24 с (движок до NP7.12 обрывал
  // рендер на самом КОРОТКОМ голосе). Поле обязано показать 60.
  test('у расписания с длиной — она, а не длина звука', () => {
    expect(statusDurationSec(60, 24.056)).toBe(60)
    // Звук длиннее на хвост блока рендера (замер NP7.11: 60,09 с у 60-секундного расписания).
    expect(statusDurationSec(60, 60.09)).toBe(60)
    // Звук ещё не перерисован после правки, удлинившей расписание.
    expect(statusDurationSec(63.5, 60.09)).toBe(63.5)
    // Звука нет вовсе (рендер ещё идёт или не удался) — расписание от этого не пропадает.
    expect(statusDurationSec(60, 0)).toBe(60)
    expect(statusDurationSec(60, Number.NaN)).toBe(60)
  })

  test('у документа без расписания (wav/flac) — длина звука', () => {
    expect(statusDurationSec(null, 183.25)).toBe(183.25)
  })

  // NP-D20: ни у одного голоса нет сегмента — расписание играет до остановки и рендерится на
  // длительность из Настроек. Своей длины у него нет; ноль в поле был бы хуже той, на которую
  // нарисованы графики и пишется экспорт.
  test('у расписания без длительности — длина звука, а не ноль', () => {
    expect(statusDurationSec(0, 60)).toBe(60)
  })

  test('ни расписания, ни звука — ноль, а не NaN и не отрицательное', () => {
    expect(statusDurationSec(null, 0)).toBe(0)
    expect(statusDurationSec(0, 0)).toBe(0)
    expect(statusDurationSec(null, Number.NaN)).toBe(0)
    expect(statusDurationSec(-5, -1)).toBe(0)
    expect(statusDurationSec(Number.NaN, 12)).toBe(12)
  })

  // Формат подбирается по ПОКАЗАННОМУ числу (SB-D5): у расписания 59,5 с со звуком 60,09 с поле
  // печатает 59,5 — и печатать его надо форматом «до минуты», а не «от минуты».
  test('автоподбор формата по показанному числу расходится с подбором по звуку на границе минуты', () => {
    expect(autoPickFormat(statusDurationSec(59.5, 60.09))).toBe('sec_ms')
    expect(autoPickFormat(60.09)).toBe('hms_cs')
  })
})

const pt = (aTimeSec: number, aOver: Partial<GTrackPoint> = {}): GTrackPoint => ({
  id: newPointId(),
  timeSec: aTimeSec,
  baseFreq: 200,
  beatFreqHalf: 5,
  volL: 1,
  volR: 1,
  ...aOver,
})

describe('NP-D32: когда клик Free Hand теряет значение (clickValueWrapsToFirst)', () => {
  const points = [pt(0), pt(10), pt(20)]

  test('правее последней на цикличном расписании — теряет: точка станет хвостом', () => {
    expect(clickValueWrapsToFirst(points, 25, true)).toBe(true)
    // И у голоса из одной точки: вторая точка — уже хвост из двух.
    expect(clickValueWrapsToFirst([pt(0)], 7, true)).toBe(true)
  })

  test('с выключенной обёрткой (JF-D16) — не теряет: хвост буквальный', () => {
    expect(clickValueWrapsToFirst(points, 25, false)).toBe(false)
    expect(clickValueWrapsToFirst([pt(0)], 7, false)).toBe(false)
  })

  test('внутри набора — не теряет: вставленная точка хвостом не становится', () => {
    expect(clickValueWrapsToFirst(points, 5, true)).toBe(false)
    expect(clickValueWrapsToFirst(points, 15, true)).toBe(false)
  })

  // Первая точка пустого голоса одна — зеркалить её не с чем (mirrorCyclicTail при n < 2 голос не
  // трогает), и значение у курсора остаётся. Сказать «клик задал только время» здесь было бы ложью.
  test('в пустой голос — не теряет, даже под обёрткой', () => {
    expect(clickValueWrapsToFirst([], 42, true)).toBe(false)
  })

  test('отказ правила — не теряет: точки нет, и о нём говорит свой текст', () => {
    expect(clickValueWrapsToFirst([pt(5), pt(15)], 2, true)).toBe(false) // левее первой
    expect(clickValueWrapsToFirst(points, 10, true)).toBe(false) // ровно на точке
    expect(clickValueWrapsToFirst(points, 20, true)).toBe(false) // ровно на последней
  })
})

// ---------------------------------------------------------------------------------------------
// ЧАСТЬ 2 — ПРАВИЛО ПОДСКАЗКИ ПРОТИВ НАСТОЯЩЕЙ МОДЕЛИ
// ---------------------------------------------------------------------------------------------

const VOICE = 7
/** Значение «у курсора» нарочно непохоже ни на одно значение набора: потерю видно, а не угадано. */
const CLICK_BASE_FREQ = 777

function entry(aStartSec: number, aEndSec: number): GnauralScheduleEntry {
  return {
    startSec: aStartSec,
    endSec: aEndSec,
    durationSec: aEndSec - aStartSec,
    baseFreqStart: 200,
    baseFreqEnd: 300,
    beatFreqHalfStart: 5,
    beatFreqHalfEnd: 5,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
  }
}

function scheduleOf(aEntries: GnauralScheduleEntry[], aCyclic: boolean): GnauralScheduleData {
  const end = aEntries.length > 0 ? aEntries[aEntries.length - 1]!.endSec : 0
  return {
    title: 'np77',
    author: 'np77',
    description: 'np77',
    totalTimeSec: end,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 1,
    cyclic: aCyclic,
    voices: [
      {
        id: VOICE,
        type: 'binaural',
        typeIndex: 0,
        description: 'voice',
        hidden: false,
        muted: false,
        mono: false,
        color: null,
        audioFilePath: '',
        totalDurationSec: end,
        entryCount: aEntries.length,
        entries: aEntries,
      },
    ],
  }
}

/**
 * Клик Free Hand на СВОЕЙ модели — тем же путём, что живой оп `addFreeHandPoint`: план правила,
 * значения от кривой в этот момент, поле режима (частота) — от курсора, затем `insertPoint` или
 * `appendPoint` в транзакции, которую закрывает `commitEdit` со своим `mirrorCyclicTail`.
 * Возвращает значение, которое точка получила, или null — правило отказало.
 */
function clickOnModel(aModel: GTrackModel, aTimeSec: number): number | null {
  const before = aModel.schedule.voices[0]!.points
  const plan = planFreeHandPoint(before, aTimeSec)
  if (plan.kind === 'refuse') return null
  const base = curvePointAt(before, plan.timeSec)
  let idx = -1
  aModel.edit(() => {
    idx = plan.kind === 'insert'
      ? aModel.insertPoint(VOICE, plan.timeSec, { baseFreq: CLICK_BASE_FREQ })
      : aModel.appendPoint(VOICE, plan.timeSec, {
        baseFreq: CLICK_BASE_FREQ,
        beatFreqHalf: base?.beatFreqHalf ?? 5,
        volL: base?.volL ?? 1,
        volR: base?.volR ?? 1,
      })
  }, 'point-insert')
  return aModel.schedule.voices[0]!.points[idx]!.baseFreq
}

describe('NP-D32: правило подсказки говорит то же, что делает модель (mirrorCyclicTail)', () => {
  const SHAPES: readonly (readonly [string, GnauralScheduleEntry[]])[] = [
    ['пустой голос', []],
    ['одна точка', [entry(0, 0)]],
    ['два сегмента', [entry(0, 10), entry(10, 20)]],
  ]
  const CLICKS = [5, 15, 30]

  test('для каждой формы голоса, каждого клика и обеих обёрток: «потеряет» ⇔ модель потеряла', () => {
    const seen: string[] = []
    let lostSeen = 0
    let keptSeen = 0
    for (const cyclic of [true, false]) {
      for (const [shape, entries] of SHAPES) {
        for (const click of CLICKS) {
          const model = new GTrackModel(scheduleOf(entries, cyclic), [], createGTrackHistory())
          expect(model.schedule.cyclic).toBe(cyclic)
          const predicted = clickValueWrapsToFirst(model.schedule.voices[0]!.points, click, cyclic)
          const got = clickOnModel(model, click)
          if (got === null) continue
          const lost = got !== CLICK_BASE_FREQ
          if (lost) lostSeen += 1
          else keptSeen += 1
          seen.push(`${cyclic ? 'цикл' : 'буквально'} / ${shape} / ${click} с: правило ${predicted}, модель ${lost}`)
          expect(`${shape} / ${click} с / cyclic=${cyclic}: ${predicted}`).toBe(`${shape} / ${click} с / cyclic=${cyclic}: ${lost}`)
        }
      }
    }
    // Самопроверка: матрица обязана содержать ОБА исхода, иначе совпадение ничего не доказывает.
    expect({ lostSeen: lostSeen > 0, keptSeen: keptSeen > 0, seen }).toEqual({ lostSeen: true, keptSeen: true, seen })
  })

  // Потерянное значение — это значение ПЕРВОЙ точки, ровно как обещает подпись.
  test('под обёрткой дописанная точка получает значение первой', () => {
    const model = new GTrackModel(scheduleOf([entry(0, 10), entry(10, 20)], true), [], createGTrackHistory())
    const first = model.schedule.voices[0]!.points[0]!.baseFreq
    expect(first).not.toBe(CLICK_BASE_FREQ)
    expect(clickOnModel(model, 30)).toBe(first)
  })
})

// ---------------------------------------------------------------------------------------------
// ЧАСТЬ 3 — ИСХОДНИКИ
// ---------------------------------------------------------------------------------------------

const UI_ROOT = resolve(import.meta.dir, '..')
/** CRLF → LF: TracksPanel.vue в CRLF, остальные в LF; замок не должен зависеть от этого. */
const readUi = (...aParts: string[]): string =>
  readFileSync(resolve(UI_ROOT, ...aParts), 'utf8').replace(/\r\n/gu, '\n')
/** Комментарии — вон: иначе проверка читала бы прозу, которая объясняет ровно то, что стережёт. */
const withoutComments = (aText: string): string =>
  aText
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')
const countOf = (aText: string, aNeedle: string): number => aText.split(aNeedle).length - 1
/** Тело от сигнатуры до маркера — с проверкой, что сигнатура есть (иначе «нет X» зеленело бы само). */
const bodyFrom = (aText: string, aSignature: string, aEnd: string): string => {
  const start = aText.indexOf(aSignature)
  expect([aSignature, start > 0]).toEqual([aSignature, true])
  const end = aText.indexOf(aEnd, start)
  expect([aSignature, end > start]).toEqual([aSignature, true])
  return aText.slice(start, end)
}

const PANEL = withoutComments(readUi('components', 'TracksPanel.vue'))
const BAR = withoutComments(readUi('components', 'TrackStatusBar.vue'))

describe('NP-D31: одно число строки состояния', () => {
  test('поле длительности получает число правила, а не длину звука', () => {
    const at = PANEL.indexOf('<track-status-bar')
    expect(at).toBeGreaterThan(0)
    const bar = PANEL.slice(at, PANEL.indexOf('>', PANEL.indexOf(':hint-alert', at)))
    expect(bar).toContain(':duration-sec="statusBarDurationSec"')
    expect(bar).not.toContain('spectrogramDuration')
  })

  test('число правила — из ЖИВОЙ модели и длины звука, и объявлено один раз', () => {
    expect(countOf(PANEL, 'const statusBarDurationSec = computed(')).toBe(1)
    expect(PANEL).toContain(
      'statusDurationSec(gtracks.liveSchedule.value?.totalTimeSec ?? null, spectrogramDuration.value)',
    )
    // Правило зовётся в панели ровно в одном месте — второе мнение о длительности разошлось бы.
    expect(countOf(PANEL, 'statusDurationSec(')).toBe(1)
  })

  test('автоподбор формата — по тому же числу', () => {
    expect(PANEL).toContain('autoPickFormat(statusBarDurationSec.value)')
    expect(PANEL).not.toContain('autoPickFormat(spectrogramDuration.value)')
  })

  // Зажим ввода позиции — тем же пропом, что и показ: позиция правее напечатанного рядом конца
  // противоречила бы ему. То, до чего дотягивается сам движок, зажимает транспорт.
  test('ввод и шаг позиции зажимаются показанной длительностью', () => {
    expect(countOf(BAR, 'clampSec(')).toBe(2)
    expect(countOf(BAR, 'props.durationSec)')).toBe(2)
    expect(BAR).toContain('formatTime(props.durationSec, props.format)')
  })
})

describe('NP-D32: подсказка про цикличный хвост', () => {
  test('обработчик клика спрашивает правило ДО жеста и отвечает только на добавленную точку', () => {
    const body = bodyFrom(PANEL, 'function onFreeHandPoint(', '\n}')
    const ask = body.indexOf('clickValueWrapsToFirst(')
    const act = body.indexOf('gtracks.addFreeHandPoint(')
    expect(ask).toBeGreaterThan(0)
    expect(act).toBeGreaterThan(ask)
    // Обёртка — флаг самого расписания, тот же, по которому зеркалит модель.
    expect(body).toContain('gtracks.cyclic.value')
    expect(body).toContain("if (outcome === 'added' && valueWrapsToFirst) showFreeHandNotice(t('audio.freeHandCyclicTail'))")
    expect(countOf(PANEL, "t('audio.freeHandCyclicTail')")).toBe(1)
  })

  test('подпись есть в обеих локалях и не вводит слово «трек»', () => {
    for (const [locale, tree] of [['ru', ru], ['en', en]] as const) {
      const value = (tree as { audio: Record<string, unknown> }).audio.freeHandCyclicTail
      expect([locale, typeof value]).toEqual([locale, 'string'])
      expect([locale, /трек|track/iu.test(String(value))]).toEqual([locale, false])
    }
  })
})

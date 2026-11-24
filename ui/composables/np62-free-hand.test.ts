// ЗАМОК NP6.2 (NP-D14; требование владельца п.4: «Добавлять точки на график можно в режиме Free
// Hand (нужна соответствующая кнопка в тулбаре)», п.12: «одиночный клик = новая точка; кнопка-тоггл
// в тулбаре + хоткей, Esc выключает») — РЕЖИМ FREE HAND.
//
// ЗАМОК СОСТОИТ ИЗ ТРЁХ ЧАСТЕЙ, и они стерегут разное.
//
//   1. ЧИСТОЕ ПРАВИЛО (`free-hand-point.ts`). «Какую кривую взял клик» и «вставка, дописывание или
//      отказ» — арифметика без канвы и без модели, поэтому проверяется прямо, значениями.
//
//   2. ПО ИСХОДНИКАМ. Таблица хоткеев и обработчики клика живут в `.vue`, компонентных тестов в
//      репозитории нет, а `bun test` не умеет разбирать SFC. Поэтому дисциплина над кодом читается
//      ТЕКСТОМ — тем же приёмом, каким NP3.5 сверял подпись с потребителями (editor-commands.test),
//      NP6.1 — единственность правила шага, а QA-I66 — стабы журнала. Это не доказательство
//      поведения: написать то же самое иначе можно — но нельзя сделать это НЕЗАМЕТНО, а именно
//      незаметность и есть дефект, которого боится NP-D14 («Ctrl/Shift-ветки не трогаются»).
//
//   3. ПО ЖИВОЙ МОДЕЛИ. Что жест доходит до модели, что значение вправду берётся от курсора, что
//      шаг попадает в журнал видом `point-insert` (тем же, что у NP6.1) и что панель точки при этом
//      НЕ открывается.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { buildHotkeyHelp, formatHotkey, letterKey, type HotkeyCommand } from './editor-hotkeys'
import { curvePointAt, pickFreeHandTarget, planFreeHandPoint } from './free-hand-point'
import { newPointId, type GTrackPoint } from './gtrack-model'
import { useAudioStore } from '../stores/audio'
import { useNewProjectDefaultsStore } from '../stores/new-project-defaults'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { usePointInspector } from './use-point-inspector'
import { NEW_VOICE_LANE } from './voice-actions'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'

// ---------------------------------------------------------------------------------------------
// ЧАСТЬ 1 — ЧИСТОЕ ПРАВИЛО
// ---------------------------------------------------------------------------------------------

const pt = (aTimeSec: number, aOver: Partial<GTrackPoint> = {}): GTrackPoint => ({
  id: newPointId(),
  timeSec: aTimeSec,
  baseFreq: 200,
  beatFreqHalf: 5,
  volL: 1,
  volR: 1,
  ...aOver,
})

describe('NP6.2: кривая голоса в момент времени (curvePointAt)', () => {
  const points = [pt(0, { baseFreq: 100 }), pt(10, { baseFreq: 200 }), pt(20, { baseFreq: 400 })]

  test('внутри отрезка — линейная интерполяция соседей', () => {
    expect(curvePointAt(points, 5)?.baseFreq).toBeCloseTo(150, 9)
    expect(curvePointAt(points, 15)?.baseFreq).toBeCloseTo(300, 9)
    expect(curvePointAt(points, 5)?.timeSec).toBe(5)
  })

  test('в самих точках — их собственные значения', () => {
    expect(curvePointAt(points, 0)?.baseFreq).toBe(100)
    expect(curvePointAt(points, 10)?.baseFreq).toBe(200)
    expect(curvePointAt(points, 20)?.baseFreq).toBe(400)
  })

  // NP-D14: «`voiceCurveAtPixel` БЕЗ ограничения `[first,last]`». Плоские хвосты и есть это снятие:
  // правее последней точки жест ДОБАВЛЯЕТ точку в конец, левее первой — отказывает, и оба ответа
  // возможны, только если цель там находится.
  test('за пределами набора кривая ПЛОСКАЯ — повторяет крайнюю точку', () => {
    expect(curvePointAt(points, 1000)?.baseFreq).toBe(400)
    expect(curvePointAt(points, 1000)?.timeSec).toBe(1000)
    expect(curvePointAt(points, -7)?.baseFreq).toBe(100)
    expect(curvePointAt(points, -7)?.timeSec).toBe(-7)
  })

  test('интерполируются ВСЕ четыре значения, а не одна частота', () => {
    const two = [
      pt(0, { baseFreq: 100, beatFreqHalf: 2, volL: 0, volR: 1 }),
      pt(10, { baseFreq: 300, beatFreqHalf: 6, volL: 1, volR: 0 }),
    ]
    const mid = curvePointAt(two, 5)!
    expect([mid.baseFreq, mid.beatFreqHalf, mid.volL, mid.volR]).toEqual([200, 4, 0.5, 0.5])
  })

  test('у голоса без точек кривой нет', () => {
    expect(curvePointAt([], 5)).toBeNull()
  })

  // Точка ВОЗВРАЩАЕТСЯ, чтобы спросить у pointValue/valuePatchForMode значение, и в модель не
  // попадает: id обязан быть свежим, а serial — не скопированным, иначе утёкший объект можно было
  // бы принять за существующую точку (BM-D2/PS-D2).
  test('личность синтетической точки своя: id свежий, serial не унаследован', () => {
    const source = [pt(0, { serial: 17 }), pt(10, { serial: 18 })]
    const got = curvePointAt(source, 5)!
    expect(got.serial).toBeUndefined()
    expect([got.id === source[0]!.id, got.id === source[1]!.id, got.id.length > 0]).toEqual([false, false, true])
    expect(curvePointAt(source, 0)!.id).not.toBe(source[0]!.id)
  })
})

describe('NP6.2: выбор цели клика (pickFreeHandTarget, NP-D14)', () => {
  test('побеждает ближайшая кривая в пределах полосы попадания', () => {
    const candidates = [{ voiceId: 1, y: 100 }, { voiceId: 2, y: 55 }, { voiceId: 3, y: 10 }]
    expect(pickFreeHandTarget(candidates, 50, 14)).toBe(2)
    expect(pickFreeHandTarget(candidates, 104, 14)).toBe(1)
  })

  // «иначе кривая единственного/первого голоса дорожки» — запасной ответ, а не молчание: клик по
  // пустому месту полосы в режиме это нормальный жест.
  test('никто не попал в полосу — берётся ПЕРВЫЙ голос дорожки', () => {
    const candidates = [{ voiceId: 7, y: 100 }, { voiceId: 8, y: 200 }]
    expect(pickFreeHandTarget(candidates, 0, 14)).toBe(7)
  })

  test('у голоса без кривой ординаты нет, и целью он не становится по близости', () => {
    expect(pickFreeHandTarget([{ voiceId: 4, y: null }, { voiceId: 5, y: 51 }], 50, 14)).toBe(5)
    // …но первым голосом дорожки он остаться может — тогда жест уйдёт в него, и это верно:
    // пустой голос и есть тот, в который NP-D14 велит дописать первую точку.
    expect(pickFreeHandTarget([{ voiceId: 4, y: null }], 50, 14)).toBe(4)
  })

  test('при равном расстоянии выигрывает ПЕРВЫЙ — у клика не два ответа', () => {
    expect(pickFreeHandTarget([{ voiceId: 1, y: 60 }, { voiceId: 2, y: 40 }], 50, 14)).toBe(1)
  })

  test('голосов нет — цели нет', () => {
    expect(pickFreeHandTarget([], 50, 14)).toBeNull()
  })
})

describe('NP6.2: что делать с кликом (planFreeHandPoint, NP-D14)', () => {
  const points = [pt(0), pt(10), pt(20)]

  test('внутри сегмента — вставка', () => {
    expect(planFreeHandPoint(points, 5)).toEqual({ kind: 'insert', timeSec: 5 })
    expect(planFreeHandPoint(points, 19.5)).toEqual({ kind: 'insert', timeSec: 19.5 })
  })

  test('правее последней — дописывание в конец', () => {
    expect(planFreeHandPoint(points, 20.001)).toEqual({ kind: 'append', timeSec: 20.001 })
    expect(planFreeHandPoint(points, 100)).toEqual({ kind: 'append', timeSec: 100 })
  })

  // Первая точка .gnaural стоит в нуле по построению: формат хранит ДЛИТЕЛЬНОСТИ, и appendPoint
  // другого времени для пустого голоса не принимает. Время клика здесь не при чём.
  test('в пустой голос — дописывание, и ВСЕГДА в нуль', () => {
    expect(planFreeHandPoint([], 42)).toEqual({ kind: 'append', timeSec: 0 })
    expect(planFreeHandPoint([], 0)).toEqual({ kind: 'append', timeSec: 0 })
  })

  test('левее первой — отказ, о котором говорит статус-строка', () => {
    expect(planFreeHandPoint(points, -0.001)).toEqual({ kind: 'refuse', reason: 'before-first' })
    expect(planFreeHandPoint([pt(5)], 4)).toEqual({ kind: 'refuse', reason: 'before-first' })
  })

  // Достижимо не теоретически: клик по самому левому пикселю графика при окне с нуля даёт ровно 0,
  // то есть время первой точки. Без этого исхода правило отдало бы `insert`, а `insertPoint` требует
  // время СТРОГО внутри сегмента — и жест молча не делал бы ничего.
  test('ровно на времени существующей точки — отказ, а не молчание', () => {
    expect(planFreeHandPoint(points, 0)).toEqual({ kind: 'refuse', reason: 'on-point' })
    expect(planFreeHandPoint(points, 10)).toEqual({ kind: 'refuse', reason: 'on-point' })
    expect(planFreeHandPoint(points, 20)).toEqual({ kind: 'refuse', reason: 'on-point' })
    expect(planFreeHandPoint([pt(5)], 5)).toEqual({ kind: 'refuse', reason: 'on-point' })
  })
})

// ---------------------------------------------------------------------------------------------
// ЧАСТЬ 2 — ИСХОДНИКИ: таблица хоткеев, справка и НЕТРОНУТЫЕ модификаторные ветки
// ---------------------------------------------------------------------------------------------

const UI_ROOT = resolve(import.meta.dir, '..')
/** Переводы строк приводятся к `\n`: часть файлов модуля CRLF, часть LF, и замок, чьи маркеры
 *  зависели бы от этого, краснел бы на смене файла, а не на смене кода. Однородность самих файлов —
 *  предмет отдельной проверки в verify шага, а не этого замка. */
const readUi = (...aParts: string[]): string =>
  readFileSync(resolve(UI_ROOT, ...aParts), 'utf8').replace(/\r\n/gu, '\n')

/** Комментарии — вон: иначе проверка читает ПРОЗУ (урок QA-I66; этот файл объясняет словами ровно
 *  то, что стережёт, и его собственные объяснения покраснели бы первыми). */
const withoutComments = (aText: string): string =>
  aText
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')

const countOf = (aText: string, aNeedle: string): number => aText.split(aNeedle).length - 1

const PANEL = withoutComments(readUi('components', 'TracksPanel.vue'))
const VIEW = withoutComments(readUi('components', 'GTrackView.vue'))

/** Текст таблицы TRACKS_HOTKEYS — от объявления до закрывающей скобки массива. */
const hotkeyTable = (): string => {
  const start = PANEL.indexOf('const TRACKS_HOTKEYS')
  expect(start).toBeGreaterThan(0)
  const end = PANEL.indexOf('\n]\n', start)
  expect(end).toBeGreaterThan(start)
  return PANEL.slice(start, end)
}

/** Текст одной записи таблицы — от её `id` до конца её объекта. */
const hotkeyEntry = (aId: string): string => {
  const table = hotkeyTable()
  const start = table.indexOf(`id: '${aId}'`)
  expect([aId, start > 0]).toEqual([aId, true])
  const end = table.indexOf('\n  },', start)
  expect([aId, end > start]).toEqual([aId, true])
  return table.slice(start, end)
}

/** Порядок команд в таблице — он же порядок приоритета (первая подошедшая и выполняется). */
const hotkeyIds = (): string[] => [...hotkeyTable().matchAll(/\bid: '([\w.]+)'/gu)].map((aHit) => aHit[1]!)

/**
 * Тело функции от сигнатуры до маркера конца — С ПРОВЕРКОЙ, ЧТО СИГНАТУРА ВООБЩЕ ЕСТЬ.
 *
 * Без этой проверки «в теле нет openPointDialog» зеленело бы САМО СОБОЙ: `indexOf` не нашёл бы
 * функцию, вернул −1, `slice(−1)` отдал бы последний символ файла, и проверка отсутствия прошла бы
 * на пустой строке. Ровно такой замок и поймал себя на первом же красном прогоне этого файла.
 */
const bodyFrom = (aText: string, aSignature: string, aEnd: string): string => {
  const start = aText.indexOf(aSignature)
  expect([aSignature, start > 0]).toEqual([aSignature, true])
  const end = aText.indexOf(aEnd, start)
  expect([aSignature, end > start]).toEqual([aSignature, true])
  return aText.slice(start, end)
}

describe('NP6.2: таблица хоткеев (NP-D14)', () => {
  // NP-D14 дословно: «Escape выключает — запись ставится ПЕРВОЙ в Escape-цепочке под when: freeHand».
  // Проверяется И первенство, И то, что порядок остальных четырёх не переставлен: он оплачен своими
  // шагами (GT3.9/GT9.2/GT3.16/SPC2.3), и этот шаг его не трогает.
  test('выход из режима — ПЕРВАЯ команда таблицы, цепочка Escape за ним не переставлена', () => {
    expect(hotkeyIds().slice(0, 5)).toEqual([
      'exitFreeHand',
      'closeTracksListPanel',
      'closeDiagnostics',
      'closeInspector',
      'closeScheduleProps',
    ])
  })

  test('запись Escape объявлена так, как велит решение', () => {
    const entry = hotkeyEntry('exitFreeHand')
    expect(entry).toContain("keys: [namedKey('Escape')]")
    // 'always' — как у трёх соседей: иначе «первая» было бы правдой только вне полей ввода.
    expect(entry).toContain("guard: 'always'")
    expect(entry).toContain('surfaces: MAIN_SURFACE')
    expect(entry).toContain('when: () => freeHand.value')
    // AH7.1: из Escape-команд документирована ровно одна, и это не наша.
    expect(entry).not.toContain('titleKey')
    expect(entry).not.toContain('group:')
  })

  test('тоггл на `A`: свободная голая буква, surface main, guard по умолчанию', () => {
    const entry = hotkeyEntry('freeHand')
    expect(entry).toContain("keys: [letterKey('a')]")
    expect(entry).toContain('surfaces: MAIN_SURFACE')
    expect(entry).toContain("titleKey: 'audio.hotkey_freeHand'")
    expect(entry).toContain("group: 'edit'")
    // NP-D14 просит guard 'editor' — а это УМОЛЧАНИЕ диспетчера (`command.guard ?? 'editor'`), и
    // потому его не пишет ни одна команда таблицы. Написанное здесь было бы вторым начертанием
    // одного и того же; проверяется и умолчание само (ниже, по editor-hotkeys.ts).
    expect(entry).not.toContain('guard:')
  })

  test('`A` вправду свободна: голую букву не занимает никто другой', () => {
    expect(countOf(hotkeyTable(), "letterKey('a')")).toBe(1)
  })

  test("умолчание guard в диспетчере — 'editor', а не что-нибудь ещё", () => {
    expect(withoutComments(readUi('composables', 'editor-hotkeys.ts'))).toContain("command.guard ?? 'editor'")
  })

  // verify шага: «`A` в справке». Справка ДЕРИВИРУЕТСЯ из той же таблицы (AH-D12), поэтому доказать
  // надо две вещи: что построена она из неё — и что команда ровно такой формы в ней печатается.
  test('справка строится из самой таблицы', () => {
    expect(countOf(PANEL, 'buildHotkeyHelp(TRACKS_HOTKEYS, t)')).toBe(1)
  })

  test('команда такой формы печатается в справке строкой «A»', () => {
    const asInTable: readonly HotkeyCommand<null>[] = [
      { id: 'freeHand', keys: [letterKey('a')], surfaces: ['main'], titleKey: 'audio.hotkey_freeHand', group: 'edit', run: () => {} },
    ]
    expect(buildHotkeyHelp(asInTable, (aKey) => aKey)).toEqual([
      {
        group: 'edit',
        title: 'audio.hotkeyGroup_edit',
        rows: [{ id: 'freeHand', combo: 'A', title: 'audio.hotkey_freeHand', alwaysActive: false }],
      },
    ])
    expect(formatHotkey(letterKey('a'))).toBe('A')
  })

  test('подписи режима есть в ОБЕИХ локалях', () => {
    const KEYS = ['freeHand', 'freeHandHint', 'freeHandRefusedBeforeFirst', 'freeHandRefusedOnPoint', 'hotkey_freeHand']
    for (const locale of [['ru', ru], ['en', en]] as const) {
      const audio = (locale[1] as { audio: Record<string, unknown> }).audio
      expect([locale[0], KEYS.filter((aKey) => typeof audio[aKey] !== 'string')]).toEqual([locale[0], []])
    }
  })
})

describe('NP6.2: режим, кнопка и статус-строка (NP-D14)', () => {
  test('состояние локальное и не персистится', () => {
    expect(PANEL).toContain('const freeHand = ref(false)')
    // Ни секции проекта, ни localStorage: единственная запись в ref — внутри setFreeHand.
    expect(countOf(PANEL, 'freeHand.value =')).toBe(1)
  })

  test('режим переключают только через ОДИН вход', () => {
    expect(countOf(PANEL, 'function setFreeHand(')).toBe(1)
    // Объявление + четыре зова: кнопка тулбара, хоткей `A`, Escape и выход при смене документа.
    expect(countOf(PANEL, 'setFreeHand(')).toBe(5)
  })

  // У wav/flac кривых нет, кнопки тулбара там нет (`v-if`) и хоткей там мёртв (`when`) — режим,
  // переживший смену документа, стало бы нечем выключить, а строка состояния обещала бы точку по
  // клику там, где её никто не поставит.
  test('смена документа на не-расписание выключает режим', () => {
    // editor-tabs ET4.1: вид документа — СВОЕЙ панели (у активной он и есть `audio.displayMode`).
    expect(PANEL).toContain("watch(() => panelMode.value, (aMode) => { if (aMode !== 'gnaural') setFreeHand(false) })")
    expect(hotkeyEntry('freeHand')).toContain("when: () => panelMode.value === 'gnaural'")
  })

  test('кнопка тулбара — тоггл с иконкой draw', () => {
    const panelRaw = readUi('components', 'TracksPanel.vue')
    const at = panelRaw.indexOf("icon=\"draw\"")
    expect(at).toBeGreaterThan(0)
    const button = panelRaw.slice(at, panelRaw.indexOf('</q-btn>', at))
    expect(button).toContain(":color=\"freeHand ? 'primary' : undefined\"")
    expect(button).toContain(':aria-expanded="freeHand"')
    expect(button).toContain('@click="setFreeHand(!freeHand)"')
    // Подсказка кнопки называет клавишу ИЗ ТАБЛИЦЫ, а не своей строкой.
    expect(button).toContain("withHotkey(t('audio.freeHand'), 'freeHand')")
  })

  // Открытый вопрос плана: «клики по пустому месту перестают двигать плейхед в режиме — уточнить в
  // статус-баре и подсказке кнопки». Подпись ОДНА на оба места: две разошлись бы.
  test('уточнение про подавленный seek — одной подписью в подсказке и в статус-строке', () => {
    expect(countOf(PANEL, "t('audio.freeHandHint')")).toBe(2)
    expect(PANEL).toContain(':hint="statusHint"')
  })

  test('отказ правила говорит статус-строка, а не второй способ сообщать', () => {
    expect(PANEL).toContain("showFreeHandNotice(t('audio.freeHandRefusedBeforeFirst'))")
    expect(PANEL).toContain("showFreeHandNotice(t('audio.freeHandRefusedOnPoint'))")
    // Ни notify, ни dialog в обработчике режима: сообщение о месте графика живёт в полосе состояния.
    const body = bodyFrom(PANEL, 'function onFreeHandPoint(', '\n}')
    expect(body).not.toContain('$q.notify')
    expect(body).not.toContain('$q.dialog')
  })

  // NP-D14: «Панель точки НЕ открывается». Панель открывает openPointDialog — его здесь нет.
  test('панель точки в режиме не открывается: openPointDialog из обработчика не зовётся', () => {
    expect(bodyFrom(PANEL, 'function onFreeHandPoint(', '\n}')).not.toContain('openPointDialog')
  })

  test('вид шага и транзакция — те же, что у NP6.1', () => {
    const lanes = withoutComments(readUi('composables', 'use-gtrack-lanes.ts'))
    const body = bodyFrom(lanes, 'function addFreeHandPoint(', '\n  }')
    expect(body).toContain("'point-insert'")
    expect(body).toContain('applyEditTransaction(')
    // Правило приходит, а не повторяется здесь.
    expect(body).toContain('planFreeHandPoint(')
    expect(body).toContain('valuePatchForMode(')
  })
})

// NP-D14 дословно: «Ctrl/Shift-ветки не трогаются». Решение назвало их номерами строк файла, в
// котором обработчики клика и живут (GTrackView.vue, `:970` и `:981` на HEAD 3e3d9d9) — это обе
// модификаторные ветки `onPointerDown`: первая ведёт Ctrl/Shift-перетаскивание вершины и
// накопление отметок, вторая — Ctrl-перетаскивание краёв полос и Ctrl-клик по кривой (add-point).
describe('NP6.2: модификаторные ветки не изменились (NP-D14)', () => {
  test('обе ветки на месте и о режиме ничего не знают', () => {
    const text = bodyFrom(VIEW, 'function onPointerDown(', '\nfunction onPointerMove(')
    expect(countOf(text, 'if (aEvent.ctrlKey || aEvent.metaKey || aEvent.shiftKey) {')).toBe(1)
    expect(countOf(text, 'if (aEvent.ctrlKey || aEvent.metaKey) {')).toBe(1)
    expect(countOf(text, "emit('add-point', curve)")).toBe(1)
    expect(countOf(text, 'beginVertexDrag(')).toBe(1)
    expect(countOf(text, 'beginBeatEdgeDrag(')).toBe(1)
    expect(countOf(text, 'beginBalanceEdgeDrag(')).toBe(1)
    // Ни слова про Free Hand: режим в этот путь не вмешивается вовсе.
    expect(text).not.toContain('freeHand')
  })

  // Ctrl-клик ищет кривую СВОЕЙ функцией, и её отказ за пределами [first,last] — её работа, а не
  // недосмотр. Снять ограничение там значило бы поменять Ctrl-жест, чего NP-D14 запрещает; режим
  // поэтому спрашивает отдельную функцию поверх чистого правила.
  test('voiceCurveAtPixel по-прежнему молчит за пределами [first,last]', () => {
    const body = bodyFrom(VIEW, 'function voiceCurveAtPixel(', '\nfunction freeHandTargetVoice(')
    expect(body).toContain('if (timeSec <= pts[0]!.timeSec || timeSec >= pts[pts.length - 1]!.timeSec) continue')
    expect(body).not.toContain('curvePointAt(')
    expect(countOf(VIEW, 'function freeHandTargetVoice(')).toBe(1)
  })

  // NP7.11 (NP-D38, владелец: «клик по существующей точке должен быть таким же как и в обычном
  // режиме») ПЕРЕСТАВИЛ этот замок. NP6.2 запирал режим ПЕРЕД вершиной — и клик по подсвеченной
  // вершине в режиме уходил в добавление нового узла. Теперь маршрут клика: модификаторы → вершина
  // (выделение и «Свойства точки», как вне режима) → пустое место в режиме (Free Hand) → seek.
  test('в onClick: модификаторы, затем ВЕРШИНА, затем ветка режима, затем seek (NP-D38)', () => {
    const body = bodyFrom(VIEW, 'function onClick(', '\nfunction voiceCurveAtPixel(')
    const modifiers = body.indexOf('if (aEvent.ctrlKey || aEvent.metaKey || aEvent.shiftKey) return')
    const vertex = body.indexOf('pointAtPixel(')
    const editPoint = body.indexOf("emit('edit-point', hit)")
    const mode = body.indexOf('if (props.freeHand) {')
    const seek = body.indexOf("emit('seek'")
    expect({ modifiers: modifiers > 0, vertex: vertex > modifiers, editPoint: editPoint > vertex, mode: mode > editPoint, seek: seek > mode })
      .toEqual({ modifiers: true, vertex: true, editPoint: true, mode: true, seek: true })
    // Ветка вершины о режиме не знает ничего: одна и та же в обоих режимах, а не «своя» для режима.
    expect(body.slice(modifiers, mode)).not.toContain('freeHand')
    // И в ветке режима попадания в вершину больше нет — она его не перехватывает и не дублирует.
    expect(bodyFrom(body, 'if (props.freeHand) {', '\n    return\n  }')).not.toContain('pointAtPixel(')
  })
})

// ---------------------------------------------------------------------------------------------
// ЧАСТЬ 3 — ЖИВАЯ МОДЕЛЬ
// ---------------------------------------------------------------------------------------------

const FILE = 'C:/probe/np62-free-hand.gnaural'

const scheduleFixture = (): unknown => ({
  title: 'probe',
  author: 'probe',
  description: 'np62 free hand',
  totalTimeSec: 40,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 1,
  voices: [
    {
      id: 0,
      type: 'binaural',
      typeIndex: 0,
      description: 'voice',
      hidden: false,
      muted: false,
      mono: false,
      color: null,
      audioFilePath: '',
      totalDurationSec: 40,
      entryCount: 5,
      entries: [0, 1, 2, 3].map((aIndex) => ({
        startSec: aIndex * 10,
        endSec: (aIndex + 1) * 10,
        durationSec: 10,
        baseFreqStart: 200 + aIndex * 10,
        baseFreqEnd: 200 + (aIndex + 1) * 10,
        beatFreqHalfStart: 5,
        beatFreqHalfEnd: 5,
        volLStart: 1,
        volLEnd: 1,
        volRStart: 1,
        volREnd: 1,
      })),
    },
  ],
})

const DOC_XML = `<?xml version="1.0"?>
<gnaural>
    <voicecount>1</voicecount>
    <totaltime>40</totaltime>
    <loops>1</loops>
    <voice>
        <id>0</id>
        <type>0</type>
        <description>voice</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>5</entrycount>
        <entries>
            <entry duration="10" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="210" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="220" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="230" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="240" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
</gnaural>
`

/** Умолчания нарочно непохожи ни на что в наборе: подмена «взял умолчание» на «взял кривую» обязана
 *  краснеть, а не совпадать по случайности. */
const DEFAULTS = { durationSec: 13, baseFreq: 137, beatFreq: 9, volL: 0.2, volR: 0.8 }

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

beforeAll(() => {
  console.info = () => { /* синглтоны рассказывают о себе; проверки читают состояние, не текст */ }
  console.warn = () => { /* стор умолчаний сообщает о недоехавшем PUT — это не предмет замка */ }
  globalThis.fetch = (async (aInput: unknown) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor?')) {
      return new Response(JSON.stringify({ filePath: FILE, content: DOC_XML, modifiedAtMs: 1000 }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/schedule')) {
      return new Response(JSON.stringify(scheduleFixture()), { headers: { 'content-type': 'application/json' } })
    }
    // Ответ ЭХОМ, а не константой: подтверждать полагается принятое (правило QA-I66).
    if (url.includes('/api/new-project-defaults')) {
      const body = String((aInput as { body?: unknown })?.body ?? '{}')
      return new Response(body, { headers: { 'content-type': 'application/json' } })
    }
    throw new Error('np62-free-hand.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  // Активная pinia может оказаться ЧУЖОЙ, и наши 13/137/9 пережили бы файл (урок NP6.1).
  if (getActivePinia() !== undefined) useNewProjectDefaultsStore().resetToDefaults()
})

/**
 * ЖЕСТЫ ИДУТ ПО СВОЕМУ ГОЛОСУ (урок NP5.4 → NP5.6 → NP6.1). `bun test` гоняет набор в ОДНОМ
 * процессе, слой дорожек — синглтон ПРОЦЕССА, и соседние замки вправе рассчитывать на тот состав
 * точек, который они застали. Поэтому: свой голос, свой lane, и оба уносятся в `finally`.
 *
 * `setActivePinia(createPinia())` — НЕ БОЛЬШЕ ОДНОГО РАЗА ЗА ФАЙЛ и только если активной нет:
 * вторая pinia делает активным стор аудио, за которым слой уже не следит, и ломает СЛЕДУЮЩИЙ файл.
 */
const PROBE_VOICE = 'np62 probe voice'
const gtracksRef = (): ReturnType<typeof useSharedGtrackLanes> => useSharedGtrackLanes()

let booted = false
const ensureModel = async (): Promise<void> => {
  if (getActivePinia() === undefined) setActivePinia(createPinia())
  if (booted) return
  booted = true
  const gtracks = gtracksRef()
  if (gtracks.model.value !== null) return
  const audio = useAudioStore() as unknown as Record<string, unknown>
  audio.selectedPath = FILE
  audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'np62.gnaural' }
  await (audio.loadGnauralSchedule as (aPath: string) => Promise<void>)(FILE)
  await nextTick()
}

const seedDefaults = (): void => {
  const store = useNewProjectDefaultsStore()
  for (const [key, value] of Object.entries(DEFAULTS)) {
    store.setFieldFromInput(key as keyof typeof DEFAULTS, value)
  }
}

interface Probe {
  readonly voiceId: number
  readonly laneId: number
  readonly times: () => number[]
  readonly points: () => readonly GTrackPoint[]
  readonly journalKinds: () => readonly string[]
  readonly dispose: () => void
}

const addProbeVoice = (aTimes: readonly number[]): Probe => {
  const gtracks = gtracksRef()
  const inspector = usePointInspector()
  const voiceId = gtracks.addVoice({
    type: 'binaural',
    typeIndex: 0,
    description: PROBE_VOICE,
    mono: false,
    color: null,
    audioFilePath: '',
    points: aTimes.map((aTime, aIndex) => ({
      timeSec: aTime,
      baseFreq: 200 + aIndex * 10,
      beatFreqHalf: 5,
      volL: 1,
      volR: 1,
    })),
  }, NEW_VOICE_LANE)
  if (voiceId === null) throw new Error('np62: голос пробы не завёлся')
  const laneId = gtracks.lanes.value.find((aLane) => aLane.voiceIds.includes(voiceId))?.id
  if (laneId === undefined) throw new Error('np62: у голоса пробы нет дорожки')

  return {
    voiceId,
    laneId,
    times: () => (gtracks.getVoice(voiceId)?.points ?? []).map((aPoint) => aPoint.timeSec),
    points: () => gtracks.getVoice(voiceId)?.points ?? [],
    journalKinds: () => gtracks.model.value!.historySteps.map((aStep) => aStep.kind),
    dispose: () => {
      inspector.closeInspector()
      gtracks.clearSelection()
      gtracks.removeVoice(voiceId)
    },
  }
}

const probeVoicesLeft = (): number =>
  (gtracksRef().model.value?.schedule.voices ?? []).filter((aVoice) => aVoice.description === PROBE_VOICE).length

describe('NP6.2: Free Hand на живой модели', () => {
  test('клик внутри сегмента ставит точку СО ЗНАЧЕНИЕМ курсора, шагом point-insert', async () => {
    await ensureModel()
    const gtracks = gtracksRef()
    const inspector = usePointInspector()
    const probe = addProbeVoice([0, 10, 20, 30, 40])
    try {
      // ПРЕДПОСЫЛКА СБРАСЫВАЕТСЯ ЯВНО: «панель не открылась» ничего не значит, если она была
      // закрыта и до жеста по чужой причине. Закрываем сами и проверяем, что закрыта.
      inspector.closeInspector()
      gtracks.clearSelection()
      expect(inspector.inspectorMode.value).toBe('none')

      expect(gtracks.addFreeHandPoint(probe.laneId, probe.voiceId, 15, 333, 'base')).toBe('added')
      expect(probe.times()).toEqual([0, 10, 15, 20, 30, 40])
      // Значение поля РЕЖИМА — от курсора; остальные три интерполированы, а не взяты у соседа.
      const added = probe.points()[2]!
      expect(added.baseFreq).toBe(333)
      expect(added.beatFreqHalf).toBe(5)
      expect(probe.journalKinds().at(-1)).toBe('point-insert')

      // NP-D14: панель НЕ открывается, но выделение переезжает на добавленную точку.
      expect(inspector.inspectorMode.value).toBe('none')
      expect(gtracks.selection.value).toEqual({ laneId: probe.laneId, voiceId: probe.voiceId, pointIndex: 2 })
    } finally {
      probe.dispose()
    }
    expect(probeVoicesLeft()).toBe(0)
  })

  test('режим `volume` правит громкости, а не частоту: перевод один на всю программу', async () => {
    await ensureModel()
    const gtracks = gtracksRef()
    const probe = addProbeVoice([0, 10, 20])
    try {
      expect(gtracks.addFreeHandPoint(probe.laneId, probe.voiceId, 5, 0.4, 'volume')).toBe('added')
      const added = probe.points()[1]!
      expect([added.timeSec, added.volL, added.volR]).toEqual([5, 0.4, 0.4])
      // Частоту клик по полосе громкости не трогает — она интерполирована соседями (200 и 210).
      expect(added.baseFreq).toBe(205)
    } finally {
      probe.dispose()
    }
    expect(probeVoicesLeft()).toBe(0)
  })

  test('клик правее последней удлиняет голос, и это тот же шаг журнала', async () => {
    await ensureModel()
    const gtracks = gtracksRef()
    // Голос пробы обязан быть САМЫМ ДЛИННЫМ: длительность документа — максимум по голосам (NP-D25),
    // и на фоне чужого длинного голоса «голос удлиняется» не проверяло бы ничего. Число ВЫЧИСЛЯЕТСЯ.
    const tail = Math.max(40, Math.ceil(gtracks.model.value!.schedule.totalTimeSec) + 10)
    const probe = addProbeVoice([0, 10, 20, tail])
    try {
      expect(gtracks.model.value!.schedule.totalTimeSec).toBe(tail)
      expect(gtracks.addFreeHandPoint(probe.laneId, probe.voiceId, tail + 7, 321, 'base')).toBe('added')
      expect(probe.times()).toEqual([0, 10, 20, tail, tail + 7])
      expect(gtracks.model.value!.schedule.totalTimeSec).toBe(tail + 7)
      expect(probe.journalKinds().at(-1)).toBe('point-insert')

      // ЗНАЧЕНИЕ ПОСЛЕДНЕЙ ТОЧКИ ПРИНАДЛЕЖИТ НЕ ЖЕСТУ, А ФОРМАТУ (JF7.6): при cyclic=true .gnaural
      // хранит только НАЧАЛА сегментов, конец последнего заворачивается к первой точке, и commitEdit
      // приводит модель к этому инварианту (mirrorCyclicTail). Клик правее последней поэтому задаёт
      // ВРЕМЯ — ровно то, о чём требование владельца п.12, — а значения остаются хвостовыми.
      expect(gtracks.cyclic.value).toBe(true)
      const points = probe.points()
      expect(points.at(-1)!.baseFreq).toBe(points[0]!.baseFreq)
      expect(points.at(-1)!.baseFreq).not.toBe(321)
    } finally {
      probe.dispose()
    }
    expect(probeVoicesLeft()).toBe(0)
  })

  test('в ПУСТОЙ голос первая точка встаёт в нуль, со значением курсора и умолчаниями Настроек', async () => {
    await ensureModel()
    seedDefaults()
    const gtracks = gtracksRef()
    const probe = addProbeVoice([])
    try {
      expect(probe.times()).toEqual([])
      // Время клика (42) не при чём: первая точка формата стоит в нуле.
      expect(gtracks.addFreeHandPoint(probe.laneId, probe.voiceId, 42, 321, 'base')).toBe('added')
      const points = probe.points()
      expect(points.length).toBe(1)
      expect(points[0]!.timeSec).toBe(0)
      // Поле режима — от курсора, остальные три — из Настроек (единственный их источник, NP6.1).
      expect(points[0]!.baseFreq).toBe(321)
      expect(points[0]!.baseFreq).not.toBe(DEFAULTS.baseFreq)
      expect(points[0]!.beatFreqHalf).toBe(DEFAULTS.beatFreq / 2)
      expect(points[0]!.volL).toBe(DEFAULTS.volL)
      expect(points[0]!.volR).toBe(DEFAULTS.volR)
      expect(probe.journalKinds().at(-1)).toBe('point-insert')
    } finally {
      probe.dispose()
    }
    expect(probeVoicesLeft()).toBe(0)
  })

  test('левее первой и ровно на точке — отказ, и модель не тронута', async () => {
    await ensureModel()
    const gtracks = gtracksRef()
    // zero-anchor-chunks ZAC-D1: голоса с первой точкой не на 0 больше не бывает (addVoice такой отказывает),
    // поэтому «левее первой» — это левее нуля.
    const probe = addProbeVoice([0, 15, 25])
    try {
      const before = probe.journalKinds().length
      expect(gtracks.addFreeHandPoint(probe.laneId, probe.voiceId, -4, 300, 'base')).toBe('before-first')
      expect(gtracks.addFreeHandPoint(probe.laneId, probe.voiceId, 15, 300, 'base')).toBe('on-point')
      expect(probe.times()).toEqual([0, 15, 25])
      // Отказ — это НЕ шаг журнала: отменять владельцу нечего.
      expect(probe.journalKinds().length).toBe(before)
    } finally {
      probe.dispose()
    }
    expect(probeVoicesLeft()).toBe(0)
  })
})

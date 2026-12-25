// ЗАМОК NP7.11 (NP-D39, владелец на приёмке NP7.1, пункт 5: «В текущей реализации редактора не
// существует возможности добавить точку справа от последней точки»; выбран вариант «Запас справа в
// режиме») — ОСЬ ВРЕМЕНИ В РЕЖИМЕ FREE HAND.
//
// Маршрут клика по вершине (NP-D38) заперт в np62-free-hand.test.ts — там, где NP6.2 запирал
// обратное: переставленный замок стоит на месте старого, а не рядом с ним.
//
// ЗАМОК СОСТОИТ ИЗ ДВУХ ЧАСТЕЙ.
//
//   1. ЧИСТЫЕ ПРАВИЛА: `freeHandAxisSec` (докуда ось), `freeHandToggleView` (что с окном при входе и
//      выходе) и `audioSpanInWindow` (где у окна звук). Арифметика — проверяется значениями, и
//      главное здесь — СВОЙСТВА, ради которых правило выбрано, а не одно подогнанное число.
//
//   2. ПО ИСХОДНИКАМ: что ось ОДНА на все графики стопки и что каждый жест, двигающий окно, берёт
//      границу у неё. Компонентных тестов в репозитории нет, `bun test` не разбирает SFC — поэтому
//      текстом, тем же приёмом, что NP6.2 (np62-free-hand.test.ts, ЧАСТЬ 2). Это не доказательство
//      поведения, но разойтись незаметно графики уже не смогут; поведение запирает живая проба
//      `MindWaveCore/uitest/src/probe-free-hand.ts`.
//
// Синглтонов файл не трогает вовсе: ни pinia, ни слоя дорожек, ни fetch.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { freeHandAxisSec, freeHandToggleView } from './free-hand-point'
import {
  REVEAL_MARGIN_FRACTION,
  audioSpanInWindow,
  clampWindow,
  fullWindow,
  isFullWindow,
  timeToFraction,
} from './spectrogram-viewport'

// ---------------------------------------------------------------------------------------------
// ЧАСТЬ 1 — ЧИСТЫЕ ПРАВИЛА
// ---------------------------------------------------------------------------------------------

/** Длительности от секунды до десяти часов: правило обязано держать свои свойства на всех. */
const DURATIONS = [0.5, 1, 60, 1494, 3600, 36000]

describe('NP7.11: докуда тянется ось в режиме (freeHandAxisSec, NP-D39)', () => {
  // ОПРЕДЕЛЕНИЕ правила, а не его следствие: в полном виде режима конец расписания стоит там же, куда
  // revealSec ставит показанное время у края окна, — на REVEAL_MARGIN_FRACTION ширины от правого края.
  test('в полном виде режима конец расписания стоит на отступе показа от правого края', () => {
    for (const d of DURATIONS) {
      const axis = freeHandAxisSec(d)
      expect([d, timeToFraction(d, fullWindow(axis))]).toEqual([d, expect.closeTo(1 - REVEAL_MARGIN_FRACTION, 12)])
    }
  })

  // Требование брифа: «запас обязан быть видимым и кликабельным при любом масштабе». В полном виде —
  // одна и та же доля графика на ЛЮБОЙ длительности; на графике в тысячу пикселей это сто пикселей.
  test('в полном виде запас — одна и та же доля графика, какой бы ни была длительность', () => {
    const PLOT_PX = 1000
    for (const d of DURATIONS) {
      const axis = freeHandAxisSec(d)
      const marginPx = ((axis - d) / axis) * PLOT_PX
      expect([d, marginPx]).toEqual([d, expect.closeTo(REVEAL_MARGIN_FRACTION * PLOT_PX, 9)])
    }
  })

  // …а при увеличении запас в секундах тот же, окно уже — значит, в пикселях его только больше.
  test('при любом увеличении у конца оси запас занимает не меньше той же доли окна', () => {
    for (const d of DURATIONS) {
      const axis = freeHandAxisSec(d)
      for (const zoom of [1, 2, 10, 1000]) {
        const width = axis / zoom
        const win = clampWindow({ startSec: axis - width, endSec: axis }, axis)
        const share = Math.min(1, (axis - d) / (win.endSec - win.startSec))
        expect([d, zoom, share >= REVEAL_MARGIN_FRACTION - 1e-12]).toEqual([d, zoom, true])
      }
    }
  })

  // Отвергнутый кандидат «последний интервал», в худшем случае: на часовом расписании запас обязан
  // быть сотнями секунд, а не десятыми долями.
  test('на часовом расписании запас — D/9, а не доля секунды', () => {
    expect(freeHandAxisSec(3600) - 3600).toBeCloseTo(400, 9)
    expect(freeHandAxisSec(60) - 60).toBeCloseTo(60 / 9, 9)
  })

  test('непозитивная длительность — продолжать нечего, возвращается как есть', () => {
    expect(freeHandAxisSec(0)).toBe(0)
    expect(freeHandAxisSec(-5)).toBe(-5)
    expect(freeHandAxisSec(Number.NaN)).toBeNaN()
  })
})

describe('NP7.11: окно при входе в режим и выходе из него (freeHandToggleView)', () => {
  const D = 60
  const E = freeHandAxisSec(D)

  test('вход: окно на всё расписание становится окном на всю ось режима — запас сразу виден', () => {
    expect(freeHandToggleView(fullWindow(D), D, E)).toEqual(fullWindow(E))
  })

  // Полный вид ставят и кривые (по длительности расписания), и волна со спектром и «Вписать» (по
  // длине звука), а длины эти расходятся: замер NP7.11 — 60,09 с звука у 60-секундного points.gnaural.
  // Поэтому «всё» у входа — МЕНЬШАЯ из двух, и полный вид узнаётся, по которой бы его ни выставили.
  test('вход: полный вид узнаётся, выставлен ли он по расписанию или по звуку', () => {
    const audio = 60.09
    const whole = Math.min(D, audio)
    const axis = freeHandAxisSec(Math.max(D, audio))
    expect(freeHandToggleView(fullWindow(D), whole, axis)).toEqual(fullWindow(axis))
    expect(freeHandToggleView(fullWindow(audio), whole, axis)).toEqual(fullWindow(axis))
    // …а строгое сравнение с БОЛЬШЕЙ из них полный вид по меньшей пропускало бы — вот почему min.
    expect(isFullWindow(fullWindow(D), audio)).toBe(false)
  })

  test('вход: увеличенное окно остаётся где было — тем же объектом, чтобы не будить графики', () => {
    const zoomed = { startSec: 10, endSec: 20 }
    expect(freeHandToggleView(zoomed, D, E)).toBe(zoomed)
  })

  test('выход: полный вид режима становится полным видом без него', () => {
    expect(freeHandToggleView(fullWindow(E), E, D)).toEqual(fullWindow(D))
  })

  // Ответ на второй вопрос брифа: «что происходит при выходе, если окно было прокручено в запас».
  test('выход: окно, прокрученное в запас, зажимается в ось — масштаб сохранён, край на конце', () => {
    const inMargin = { startSec: 58, endSec: 64 }
    const back = freeHandToggleView(inMargin, E, D)
    expect(back).toEqual({ startSec: 54, endSec: 60 })
    expect(back).toEqual(clampWindow(inMargin, D))
  })

  test('выход: окно шире прежней оси сжимается до неё целиком', () => {
    expect(freeHandToggleView({ startSec: 0, endSec: 65 }, freeHandAxisSec(64), D)).toEqual(fullWindow(D))
  })

  test('выход: окно целиком внутри прежней оси не двигается — тот же объект', () => {
    const inside = { startSec: 5, endSec: 25 }
    expect(freeHandToggleView(inside, E, D)).toBe(inside)
  })

  test('вход и выход подряд возвращают полный вид к себе', () => {
    const there = freeHandToggleView(fullWindow(D), D, E)
    expect(freeHandToggleView(there, E, D)).toEqual(fullWindow(D))
  })

  // Живой случай пробы NP7.11 (до NP7.12 движок обрывал звук на самом коротком голосе: 24,056 с при
  // расписании в 60 с; звук отстаёт от расписания и сейчас — до перерисовки после правки). Окно на
  // открытии поставили кривые — по расписанию. Вход и выход обязаны вернуть ровно его, а не обрезать
  // до звука (так панель и зовёт правило: вход — «всё» по меньшей, выход — на конец нарисованного).
  test('звук короче расписания: вход и выход возвращают окно кривых, а не обрезают его до звука', () => {
    const audio = 24.056
    const drawnEnd = Math.max(audio, D)
    const axis = freeHandAxisSec(drawnEnd)
    const there = freeHandToggleView(fullWindow(D), Math.min(audio, D), axis)
    expect(there).toEqual(fullWindow(axis))
    expect(freeHandToggleView(there, axis, drawnEnd)).toEqual(fullWindow(D))
  })

  test('окна нет или оси нет — трогать нечего', () => {
    expect(freeHandToggleView(null, D, E)).toBeNull()
    const win = { startSec: 1, endSec: 2 }
    expect(freeHandToggleView(win, D, 0)).toBe(win)
  })
})

// NP7.13 (NP-D41, владелец: «если поставь новую точку в крайнее правое положение, то новое место не
// появляется, график продлить невозможно. При добавлении очередной точки правее от текущей последней
// нужно автоматически добавлять новое пустое место справа»). Ось режима растёт вместе с расписанием
// сама (`freeHandAxisSec` от нового конца), а окно переезжает на неё ТЕМ ЖЕ правилом, что при входе.
describe('NP7.13: окно при росте оси в режиме (freeHandToggleView, NP-D41)', () => {
  const D = 60
  const E = freeHandAxisSec(D)

  // Сценарий владельца дословно: раз за разом клик в самый правый пиксель. Удлинённое расписание
  // кончается там, где кончалось окно, — и правее места нет, пока окно не переедет. Эта ветка правила
  // («полный остаётся полным») была и в NP7.11; дефект был в том, что при росте оси её никто не
  // звал, — вызов заперт по исходнику ниже («окно переезжает на выросшую ось…»).
  test('клики подряд в крайнее правое положение: после каждого справа снова запас на отступе показа', () => {
    let axis = E
    let view = fullWindow(axis)
    for (let click = 1; click <= 5; click += 1) {
      const end = view.endSec // крайний правый пиксель — это конец окна
      const grown = freeHandAxisSec(end)
      view = freeHandToggleView(view, axis, grown)!
      axis = grown
      expect([click, view]).toEqual([click, fullWindow(grown)])
      expect([click, timeToFraction(end, view)]).toEqual([click, expect.closeTo(1 - REVEAL_MARGIN_FRACTION, 12)])
    }
  })

  // Два предложения решения — в шапке правила: окно у конца оси показывает запас и продолжает его
  // показывать; окно, до конца не достающее, выбрано владельцем и под рукой не двигается.
  test('увеличенное окно, достающее до конца оси, сдвигается вслед за концом, масштаб прежний', () => {
    const grown = freeHandAxisSec(64)
    expect(freeHandToggleView({ startSec: 50, endSec: E }, E, grown)).toEqual({ startSec: grown - (E - 50), endSec: grown })
  })

  test('увеличенное окно, не достающее до конца оси, остаётся тем же объектом', () => {
    const zoomed = { startSec: 10, endSec: 20 }
    expect(freeHandToggleView(zoomed, E, freeHandAxisSec(64))).toBe(zoomed)
  })

  test('отмена удлинения сжимает полный вид назад на всю прежнюю ось', () => {
    const grown = freeHandAxisSec(64)
    expect(freeHandToggleView(fullWindow(grown), grown, E)).toEqual(fullWindow(E))
  })

  test('вход: увеличенное окно у конца расписания показывает запас в том же масштабе', () => {
    expect(freeHandToggleView({ startSec: 50, endSec: D }, D, E)).toEqual({ startSec: E - 10, endSec: E })
  })
})

describe('NP7.11: где у окна звук (audioSpanInWindow) — волна не растягивается по запасу', () => {
  test('окно целиком внутри звука — ровно тот же запрос пиков, что и до NP7.11', () => {
    expect(audioSpanInWindow({ startSec: 10, endSec: 40 }, 60, 900)).toEqual({
      startSec: 10, endSec: 40, columns: 900, offset: 0, fraction: 1,
    })
    expect(audioSpanInWindow(fullWindow(60), 60, 900)).toEqual({
      startSec: 0, endSec: 60, columns: 900, offset: 0, fraction: 1,
    })
  })

  test('окно, заходящее за конец звука, спрашивает только его часть и столько колонок, сколько она занимает', () => {
    expect(audioSpanInWindow({ startSec: 30, endSec: 90 }, 60, 600)).toEqual({
      startSec: 30, endSec: 60, columns: 300, offset: 0, fraction: 0.5,
    })
  })

  // Суть исправления: время t нарисовано там же, где его рисуют кривые и тайлы спектра поверх того же
  // окна (timeToFraction), — а не растянуто на весь график.
  test('каждое время звука ложится на тот же x, что у всех остальных графиков этого окна', () => {
    const win = fullWindow(freeHandAxisSec(60))
    const span = audioSpanInWindow(win, 60, 1000)!
    for (const t of [0, 7.5, 30, 59.9, 60]) {
      const x = span.offset + ((t - span.startSec) / (span.endSec - span.startSec)) * span.fraction
      expect([t, x]).toEqual([t, expect.closeTo(timeToFraction(t, win), 12)])
    }
  })

  test('в окне нет звука вовсе — запроса нет', () => {
    expect(audioSpanInWindow({ startSec: 61, endSec: 66 }, 60, 500)).toBeNull()
    expect(audioSpanInWindow({ startSec: 60, endSec: 66 }, 60, 500)).toBeNull()
    expect(audioSpanInWindow({ startSec: 0, endSec: 10 }, 0, 500)).toBeNull()
    expect(audioSpanInWindow({ startSec: 0, endSec: 10 }, 60, 0)).toBeNull()
  })

  test('узкий хвост звука в широком окне — всё равно хотя бы одна колонка', () => {
    expect(audioSpanInWindow({ startSec: 0, endSec: 1000 }, 0.001, 100)?.columns).toBe(1)
  })
})

// ---------------------------------------------------------------------------------------------
// ЧАСТЬ 2 — ИСХОДНИКИ: одна ось на все графики, и каждый жест окна берёт границу у неё
// ---------------------------------------------------------------------------------------------

const UI_ROOT = resolve(import.meta.dir, '..')
/** Переводы строк — к `\n`: часть файлов CRLF, часть LF (приём np62). */
const readUi = (...aParts: string[]): string =>
  readFileSync(resolve(UI_ROOT, ...aParts), 'utf8').replace(/\r\n/gu, '\n')
/** Комментарии — вон: иначе проверка читала бы прозу (урок QA-I66, приём np62). */
const withoutComments = (aText: string): string =>
  aText
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')

/** Тело от сигнатуры до маркера конца — С ПРОВЕРКОЙ, что сигнатура есть (урок np62: иначе
 *  `indexOf` −1 и `slice(−1)` дали бы проверке отсутствия пустую строку, и она зеленела бы сама). */
const bodyFrom = (aText: string, aSignature: string, aEnd: string): string => {
  const start = aText.indexOf(aSignature)
  expect([aSignature, start >= 0]).toEqual([aSignature, true])
  const end = aText.indexOf(aEnd, start + aSignature.length)
  expect([aSignature, end > start]).toEqual([aSignature, true])
  return aText.slice(start, end)
}

const PANEL = withoutComments(readUi('components', 'TracksPanel.vue'))
const GRAPHS = {
  'GTrackView.vue': { text: withoutComments(readUi('components', 'GTrackView.vue')), own: 'props.durationSec' },
  'WaveformView.vue': { text: withoutComments(readUi('components', 'WaveformView.vue')), own: 'durationSec.value' },
  'SpectrogramView.vue': { text: withoutComments(readUi('components', 'SpectrogramView.vue')), own: 'duration.value' },
} as const

describe('NP7.11: ось режима — одна, в общем состоянии панели', () => {
  test('ось живёт в spectrogramShared и выводится ПРАВИЛОМ из конца нарисованного', () => {
    const shared = bodyFrom(PANEL, 'const spectrogramShared = {', '\n}\n')
    expect(shared).toContain('axisSec: computed<number | null>(() =>')
    expect(shared).toContain('freeHand.value && drawnEndSec.value > 0 ? freeHandAxisSec(drawnEndSec.value) : null')
    expect(PANEL).toContain("provide('spectrogramShared', spectrogramShared)")
  })

  // NP-D39 просит запас правее конца РАСПИСАНИЯ. Ось панели — длина звука, а она бывает короче
  // расписания (до NP7.12 движок обрывал звук на самом коротком голосе — замер NP7.11: 24,056 с при
  // 60 с; и сейчас звук отстаёт до перерисовки после правки), и от звука «запас» пришёлся бы на
  // середину кривых. Поэтому — большее из двух.
  //
  // NP7.13 (NP-D41): расписание — ЖИВОЕ, из модели (liveSchedule), а не дамп сервера
  // (gtracks.durationSec): дамп догоняет правку только после записи и передампа, и ось вырастала
  // на клик позже — после клика в крайний правый пиксель запас возвращался вполовину.
  test('ось режима продолжает большее из ЖИВОГО расписания и звука, а не один звук и не дамп', () => {
    expect(PANEL).toContain('const drawnEndSec = computed(() => Math.max(spectrogramDuration.value, gtracks.liveSchedule.value?.totalTimeSec ?? 0))')
  })

  // Ловушка порядка setup (память setup-order-tdz-in-composables): computed в литерале общего
  // состояния читает drawnEndSec, а та — spectrogramDuration: обе обязаны быть объявлены ВЫШЕ.
  test('длительности оси объявлены раньше общего состояния, которое из них выводит ось', () => {
    const duration = PANEL.indexOf('const spectrogramDuration = computed(')
    const drawn = PANEL.indexOf('const drawnEndSec = computed(')
    const shared = PANEL.indexOf('const spectrogramShared = {')
    expect({ duration: duration > 0, drawn: drawn > duration, shared: shared > drawn })
      .toEqual({ duration: true, drawn: true, shared: true })
  })

  test('команды окна самой панели работают по оси режима, а перемотка — по прежней', () => {
    expect(PANEL).toContain('const viewAxisSec = computed(() => spectrogramShared.axisSec.value ?? spectrogramDuration.value)')
    for (const fn of ['spectrogramZoomIn', 'spectrogramZoomOut', 'spectrogramFit', 'spectrogramZoomNormal', 'spectrogramZoomToSelection', 'spectrogramZoomToggle']) {
      const body = bodyFrom(PANEL, `function ${fn}(`, '\n}\n')
      expect([fn, body.includes('viewAxisSec.value'), body.includes('spectrogramDuration')]).toEqual([fn, true, false])
    }
    expect(bodyFrom(PANEL, 'const spectrogramIsFull = computed(', '\n)\n')).toContain('isFullWindow(spectrogramShared.view.value, viewAxisSec.value)')
    // «Показывать выбранную точку» двигает окно — значит, по оси режима.
    expect(bodyFrom(PANEL, 'watch(gtracks.selection, (sel, prevSel) => {', '\n})\n')).toContain('durationSec: viewAxisSec.value,')
    // Перемотка к концу проекта — к концу РАСПИСАНИЯ, не запаса: запас — место рисовать, а не время.
    expect(PANEL).toContain('handleSeek(seekTarget(playheadSec(), aDeltaSec, spectrogramDuration.value))')
  })

  test('минимапа показывает ось режима, статус-бар — длительность расписания', () => {
    const minimap = bodyFrom(PANEL, '<spectrogram-minimap', '/>')
    expect(minimap).toContain(':duration-sec="viewAxisSec"')
    const statusBar = bodyFrom(PANEL, '<track-status-bar', '>')
    // NP7.7 (NP-D31): поле показывает длину РАСПИСАНИЯ (statusBarDurationSec, заперто в
    // np77-status-bar.test.ts), а не звука. Предмет этого замка прежний — запас режима в длительность
    // не входит: ни оси режима, ни нарисованного конца со звуком там нет.
    expect(statusBar).toContain(':duration-sec="statusBarDurationSec"')
    expect(statusBar).not.toContain('viewAxisSec')
    expect(statusBar).not.toContain('drawnEndSec')
  })

  // NP7.13 (NP-D41): ось режима растёт вместе с расписанием, и окно обязано переезжать на неё — ТЕМ ЖЕ
  // правилом, без второй формулы запаса. До NP7.13 этого вызова не было: окно стояло на старой
  // правой границе, и после клика в крайнее правое положение места правее не оставалось.
  test('окно переезжает на выросшую ось режима тем же правилом — кроме входа, выхода и драга', () => {
    const body = bodyFrom(PANEL, 'watch(() => spectrogramShared.axisSec.value, (aNext, aPrev) => {', '\n})\n')
    expect(body).toContain('if (aNext === null || aPrev === null || aNext === aPrev || gtracks.isPointDragOpen()) return')
    expect(body).toContain('spectrogramShared.view.value = freeHandToggleView(spectrogramShared.view.value, aPrev, aNext)')
    // Правило одно: в панели два его вызова (переключение и рост) и ни одной своей арифметики запаса.
    expect(PANEL.split('freeHandToggleView(').length - 1).toBe(2) // импорт не в счёт: там без скобки
    expect(PANEL).not.toContain('REVEAL_MARGIN_FRACTION')
    expect(PANEL.indexOf('watch(() => spectrogramShared.axisSec.value')).toBeGreaterThan(PANEL.indexOf('const spectrogramShared = {'))
  })

  // Второй вопрос брифа — выход из режима с окном в запасе — решает правило, а не место вызова.
  test('вход и выход идут через одно правило окна, и «всё» прежней оси читается ДО переключения', () => {
    const body = bodyFrom(PANEL, 'function setFreeHand(', '\n}\n')
    const whole = body.indexOf('const wholeSec = aOn')
    const flip = body.indexOf('freeHand.value = aOn')
    const to = body.indexOf('const toSec = aOn ? viewAxisSec.value : drawnEndSec.value')
    const apply = body.indexOf('spectrogramShared.view.value = freeHandToggleView(spectrogramShared.view.value, wholeSec, toSec)')
    expect({ whole: whole > 0, flip: flip > whole, to: to > flip, apply: apply > to })
      .toEqual({ whole: true, flip: true, to: true, apply: true })
    expect(body).toContain('Math.min(spectrogramDuration.value, gtracks.durationSec.value || spectrogramDuration.value)')
  })
})

describe('NP7.11: каждый график двигает окно по общей оси, а перематывает — по своей длительности', () => {
  for (const [file, { text, own }] of Object.entries(GRAPHS)) {
    test(`${file}: граница окна — общая ось, если панель её дала, иначе своя длительность`, () => {
      expect(text).toContain('readonly axisSec?: { readonly value: number | null }')
      expect(bodyFrom(text, 'function viewAxisSec(', '\n}\n')).toContain(`return shared?.axisSec?.value ?? ${own}`)
    })

    // Каждый вызов, двигающий окно, — с границей по оси. Клавиши (Alt-сдвиг, Home/End, показ плейхеда) общие,
    // graph-key-nav.ts (GAF4.3): график отдаёт туда ту же границу, а сам модуль двигает окно только по ней. Вызов со своей длительностью зажал бы окно обратно
    // из запаса — ровно так графики и «разъезжаются».
    test(`${file}: каждый жест окна (колесо, Alt-сдвиг, Home/End, показ плейхеда) зажат по оси`, () => {
      const calls = [...text.matchAll(/\b(?:panWindow|zoomWindow|revealSec)\([^\n]*/gu)].map((aHit) => aHit[0])
      expect(calls.length).toBeGreaterThan(0)
      expect(calls.filter((aCall) => !/viewAxisSec\(\)\)$/u.test(aCall))).toEqual([])
      expect(bodyFrom(text, 'const handleNavKey = createGraphKeyNav({', '\n})\n')).toContain('\n  axisSec: viewAxisSec,\n')
    })

    test(`${file}: перемотка по-прежнему зажата своей длительностью`, () => {
      const seekClamp = file === 'GTrackView.vue' ? `Math.min(${own}, fractionToTime(` : `Math.min(${own}, `
      expect(text).toContain(seekClamp)
      expect(bodyFrom(text, 'const handleNavKey = createGraphKeyNav({', '\n})\n')).toContain(`\n  durationSec: () => ${own},\n`)
    })
  }

  test('клавиши трёх графиков (graph-key-nav.ts): окно — по оси, перемотка — по длительности', () => {
    const text = withoutComments(readUi('composables', 'graph-key-nav.ts'))
    const calls = [...text.matchAll(/\b(?:panWindow|zoomWindow|revealSec)\([^\n]*/gu)].map((aHit) => aHit[0])
    expect(calls.length).toBe(5)
    expect(calls.filter((aCall) => !/(?:aHost\.axisSec\(\)|, axis)\)$/u.test(aCall))).toEqual([])
    expect(text).toContain('const axis = aHost.axisSec()')
    expect(text).toContain('Math.min(aHost.durationSec(), ')
  })

  test('SpectrogramView: «вписать» двойным кликом и пресеты масштаба считают от оси', () => {
    const text = GRAPHS['SpectrogramView.vue'].text
    expect(bodyFrom(text, 'function onDoubleClick(', '\n}\n')).toContain('view.value = fullWindow(viewAxisSec())')
    expect(bodyFrom(text, 'function applyZoomFactor(', '\n}\n')).toContain('const dur = viewAxisSec()')
    expect(bodyFrom(text, 'const currentZoomPercent = computed(', '\n})\n')).toContain('const axis = viewAxisSec()')
  })

  test('волна (своя и наложенная на спектр) спрашивает пики только у той части окна, где есть звук', () => {
    for (const file of ['WaveformView.vue', 'SpectrogramView.vue'] as const) {
      const text = GRAPHS[file].text
      expect([file, text.includes('spec.getPeaks(span.startSec, span.endSec, span.columns)')]).toEqual([file, true])
      expect([file, text.includes('getPeaks(win.startSec')]).toEqual([file, false])
    }
    const minimap = withoutComments(readUi('components', 'SpectrogramMinimap.vue'))
    expect(minimap).toContain('audioSpanInWindow({ startSec: 0, endSec: Math.max(MIN_WINDOW_SEC, props.durationSec) }, analysis.durationSec, 1)')
    expect(minimap).toContain('const x = PAD + (i / n) * waveW + 0.5')
  })
})

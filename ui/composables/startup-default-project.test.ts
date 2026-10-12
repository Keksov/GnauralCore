// Замок NP3.2 (NP-D2) — ЧЕМ «ЗАПУСК ПРОГРАММЫ» ОТЛИЧАЕТСЯ ОТ «ВОЗВРАТА НА ВКЛАДКУ АУДИО».
//
// Это центральный вопрос шага, и здесь он заперт в самом дешёвом виде: правило чистое, у модуля нет
// ни одного импорта, поэтому замок не зависит ни от Pinia, ни от сети, ни от вёрстки.
//
// ПОЧЕМУ ЗАМОК ВООБЩЕ НУЖЕН. Вкладки хоста рендерятся голым `<router-view />` без `<keep-alive>`
// (голый макет оболочки HostKitCore/ui/shell/ShellLayout.vue, из которого с GCY1.5 собран MainLayout
// MindWave; до того — MindWaveCore/ui/layouts/MainLayout.vue:43), поэтому `setup`/`onMounted` страницы Аудио случаются
// столько раз, сколько раз владелец на неё зашёл. Правило, которое различает эти случаи ТОЛЬКО по
// признаку запуска, легко «упростить» до «открывать, если ничего не выбрано» — и тогда владелец,
// вернувшись на вкладку после `Проект → Закрыть`, молча получит поверх своей работы noname. Именно
// такое упрощение здесь и ловится (см. red-before в отчёте шага).
//
// ЧЕГО ЭТОТ ЗАМОК НЕ ПРОВЕРЯЕТ: что признак запуска действительно живёт один экземпляр Pinia — это
// свойство стора, и оно заперто соседним замком stores/startup-project.test.ts.
import { describe, expect, test } from 'bun:test'

import {
  decideEditorVacancy,
  decideStartupDefaultProject,
  type StartupDefaultProjectState,
} from './startup-default-project'

/** Состояние ЧИСТОГО ЗАПУСКА программы: попытки не было, SF20 держит выбор пустым, движок молчит —
 *  и это ИЗВЕСТНО: снимок текущего подключения пришёл (SLS-D2). */
const FRESH_START: StartupDefaultProjectState = {
  startupAttempted: false,
  selectedPath: null,
  playbackBusy: false,
  engineStateKnown: true,
}

describe('NP3.2: запуск программы против возврата на вкладку', () => {
  test('чистый запуск программы — noname открывают', () => {
    expect(decideStartupDefaultProject(FRESH_START)).toEqual({ kind: 'open' })
  })

  // РЕШАЮЩИЙ ТЕСТ ШАГА. Состояние отличается от FRESH_START РОВНО ОДНИМ полем — тем самым
  // признаком запуска. Всё остальное («ничего не выбрано», «ничего не играет») совпадает буква в
  // букву с чистым стартом, поэтому правило, которое смотрит только на редактор, здесь обязано
  // ответить `open` и провалиться.
  test('возврат на вкладку при ПУСТОМ редакторе — не открывают (это не запуск программы)', () => {
    expect(decideStartupDefaultProject({ ...FRESH_START, startupAttempted: true })).toEqual({
      kind: 'skip',
      reason: 'already-attempted',
    })
  })

  test('признак запуска сильнее всего остального: занятый редактор причины не меняет', () => {
    expect(
      decideStartupDefaultProject({
        startupAttempted: true,
        selectedPath: 'C:/docs/forest.gnaural',
        playbackBusy: true,
        engineStateKnown: true,
      }),
    ).toEqual({ kind: 'skip', reason: 'already-attempted' })
  })
})

describe('NP3.2: свобода редактора (та же проверка до запроса и перед применением ответа)', () => {
  test('владелец уже выбрал файл — noname поверх него не открывают (SF20 и FS-D4)', () => {
    expect(decideEditorVacancy({ selectedPath: 'C:/docs/forest.gnaural', playbackBusy: false, engineStateKnown: true })).toEqual({
      kind: 'skip',
      reason: 'selection-taken',
    })
  })

  // FSC-D6 назвал «запуск приложения при живой сессии» ЗАКОННЫМ восстановлением. Плюс механика:
  // `selectExternalPath` ведёт к `noteUserSelection`, а тот при играющем движке объявляет долг
  // остановки — то есть автоматика старта убила бы звук владельца.
  test('окно перезагрузили поверх играющего движка — noname не открывают', () => {
    expect(decideEditorVacancy({ selectedPath: null, playbackBusy: true, engineStateKnown: true })).toEqual({
      kind: 'skip',
      reason: 'playback-busy',
    })
  })

  test('порядок причин: выбор владельца называется раньше занятости проигрывателя', () => {
    expect(decideEditorVacancy({ selectedPath: 'C:/docs/forest.gnaural', playbackBusy: true, engineStateKnown: true })).toEqual({
      kind: 'skip',
      reason: 'selection-taken',
    })
  })

  test('редактор свободен — открывают', () => {
    expect(decideEditorVacancy({ selectedPath: null, playbackBusy: false, engineStateKnown: true })).toEqual({ kind: 'open' })
  })

  // Вторая сверка (перед применением ответа сервера) про признак запуска НЕ спрашивает: он к этому
  // мгновению уже взведён нами. Если бы `decideEditorVacancy` его читала, применить ответ не удалось
  // бы никогда, и шаг молча не делал бы ничего.
  test('проверка свободы редактора не знает про признак запуска', () => {
    const vacancy = decideEditorVacancy({ selectedPath: null, playbackBusy: false, engineStateKnown: true })
    const startup = decideStartupDefaultProject(FRESH_START)

    expect(vacancy).toEqual(startup)
  })
})

// SLS-D2 (startup-live-session, F-0091) — «СВОБОДНО» ЭТО ЗНАНИЕ, А НЕ ОТСУТСТВИЕ СВЕДЕНИЙ.
//
// Находка: после F5 при медленном подключении `canStop` до первого снимка ложен из незнания, правило
// отвечало `open`, и noname открывался поверх играющей сессии — окно само слало `audio_stop`.
// РЕШАЮЩИЙ ТЕСТ здесь — первый: состояние отличается от FRESH_START РОВНО ОДНИМ полем, и правило,
// не читающее его, ответит `open` и провалится.
describe('SLS-D2 (F-0091): без снимка движка noname не решают', () => {
  test('снимка текущего подключения ещё нет — не «открыть», а «ждать»', () => {
    expect(decideStartupDefaultProject({ ...FRESH_START, engineStateKnown: false })).toEqual({ kind: 'wait' })
    expect(decideEditorVacancy({ selectedPath: null, playbackBusy: false, engineStateKnown: false })).toEqual({
      kind: 'wait',
    })
  })

  // Ожидание заменяет только `open`: причины отказа достоверны и без снимка, и порядок причин прежний.
  test('выбор владельца сильнее незнания: selection-taken без ожидания', () => {
    expect(decideEditorVacancy({ selectedPath: 'C:/docs/forest.gnaural', playbackBusy: false, engineStateKnown: false })).toEqual({
      kind: 'skip',
      reason: 'selection-taken',
    })
  })

  test('занятость известна и без снимка (играет локальный wav) — playback-busy без ожидания', () => {
    expect(decideEditorVacancy({ selectedPath: null, playbackBusy: true, engineStateKnown: false })).toEqual({
      kind: 'skip',
      reason: 'playback-busy',
    })
  })

  test('признак запуска сильнее незнания: возврат на вкладку не ждёт', () => {
    expect(decideStartupDefaultProject({ ...FRESH_START, startupAttempted: true, engineStateKnown: false })).toEqual({
      kind: 'skip',
      reason: 'already-attempted',
    })
  })
})

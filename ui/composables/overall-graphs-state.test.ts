// ЗАМОК NP5.4 (NP-D9) — ПРАВИЛО «КАКОЕ СОСТОЯНИЕ ОБЩИХ ГРАФИКОВ ПОКАЗАТЬ».
//
// ПОЧЕМУ ЭТО ВООБЩЕ ЗАПИРАЕТСЯ ЮНИТОМ. Все три схода правила невидимы глазом: на экране одинаково
// выглядят «секция сказала: волна свёрнута», «секции нет, значение переехало из localStorage» и
// «это заготовка». Различает их только то, ОТКУДА взялось значение и ЧТО при этом записалось, — а
// ошибка здесь стоит владельцу его глобального предпочтения во ВСЕХ файлах сразу.
//
// Ни Vue, ни Pinia, ни сети: правило — чистый модуль, и замок берёт его как есть.
import { describe, expect, test } from 'bun:test'

import {
  OVERALL_GRAPHS_DEFAULT,
  OVERALL_GRAPHS_TEMPLATE,
  decideOverallGraphs,
  parseOverallGraphs,
  parseOverallGraphsJson,
  type OverallGraphsSnapshot,
} from './overall-graphs-state'

/** Предпочтение владельца, живущее сегодня в общем ключе localStorage: он свернул волну у себя. */
const OWNER_PREFERENCE: OverallGraphsSnapshot = {
  wave: true,
  spectrum: false,
  waveHidden: false,
  spectrumHidden: false,
}

/** Осознанный выбор в КОНКРЕТНОМ файле: всё развёрнуто. Это законное состояние, и его нельзя путать
 *  с «значения нет» — иначе файл владельца вечно переоткрывался бы по глобальному предпочтению. */
const ALL_OPEN: OverallGraphsSnapshot = {
  wave: false,
  spectrum: false,
  waveHidden: false,
  spectrumHidden: false,
}

describe('NP5.4 — раскладка общих блоков у заготовки (NP-D9)', () => {
  test('дословно: волна свёрнута, спектр открыт; НИ ОДИН из двух не скрыт', () => {
    expect(OVERALL_GRAPHS_TEMPLATE.wave).toBe(true)
    expect(OVERALL_GRAPHS_TEMPLATE.spectrum).toBe(false)
    // «Свёрнут» и «скрыт» — разные состояния (PW5.8): скрытый блок исчез бы вместе с шапкой, и
    // владелец нового проекта не увидел бы, чем он располагает.
    expect(OVERALL_GRAPHS_TEMPLATE.waveHidden).toBe(false)
    expect(OVERALL_GRAPHS_TEMPLATE.spectrumHidden).toBe(false)
  })

  test('умолчание — всё открыто и ничего не скрыто', () => {
    expect(OVERALL_GRAPHS_DEFAULT).toEqual(ALL_OPEN)
  })
})

describe('NP5.4 — порядок старшинства трёх входов', () => {
  test('ЗАГОТОВКА старше и секции, и localStorage — и сразу становится значением проекта', () => {
    const decision = decideOverallGraphs({
      section: ALL_OPEN,
      stored: OWNER_PREFERENCE,
      template: OVERALL_GRAPHS_TEMPLATE,
    })

    expect(decision.source).toBe('template')
    expect(decision.state).toEqual(OVERALL_GRAPHS_TEMPLATE)
    // Записывается ТА ЖЕ заготовка: с этой секунды свёрнутость принадлежит проекту, и обычное
    // восстановление найдёт её в секции, а не будет собирать из события, которого больше нет.
    expect(decision.persist).toEqual(OVERALL_GRAPHS_TEMPLATE)
  })

  test('СЕКЦИЯ побеждает localStorage и НИЧЕГО не записывает', () => {
    const decision = decideOverallGraphs({ section: ALL_OPEN, stored: OWNER_PREFERENCE, template: null })

    expect(decision.source).toBe('project')
    expect(decision.state).toEqual(ALL_OPEN)
    expect(decision.persist).toBeNull()
  })

  test('СЕКЦИЯ «всё открыто» — это ЗНАЧЕНИЕ, а не пустота: глобальное предпочтение её не перебивает', () => {
    // Ровно тот сход, ради которого шаг и делается: у владельца волна свёрнута глобально, а в ЭТОМ
    // файле он её развернул. Прочитать «всё false» как «данных нет» значило бы возвращать ему
    // свёрнутую волну при каждом открытии.
    const decision = decideOverallGraphs({ section: ALL_OPEN, stored: OWNER_PREFERENCE, template: null })

    expect(decision.state.wave).toBe(false)
  })

  test('СЕКЦИИ НЕТ — значение переезжает из localStorage И записывается в проект (одноразовая миграция)', () => {
    const decision = decideOverallGraphs({ section: null, stored: OWNER_PREFERENCE, template: null })

    expect(decision.source).toBe('migrated')
    expect(decision.state).toEqual(OWNER_PREFERENCE)
    expect(decision.persist).toEqual(OWNER_PREFERENCE)
  })

  test('НИ СЕКЦИИ, НИ ЗАПИСИ — умолчание, и писать НЕЧЕГО', () => {
    const decision = decideOverallGraphs({ section: null, stored: null, template: null })

    expect(decision.source).toBe('default')
    expect(decision.state).toEqual(OVERALL_GRAPHS_DEFAULT)
    // Пустая секция, засеянная выдуманным значением, стала бы неотличима от осознанного выбора
    // владельца — тот же довод, по которому `gtrackLanes` не пересевает пустой список.
    expect(decision.persist).toBeNull()
  })

  test('правило не умеет писать в localStorage: у ответа один адрес записи — секция', () => {
    // Структурная гарантия того, что заготовка не может стать глобальным умолчанием: в ответе
    // правила просто нет поля, которым это можно было бы сделать.
    const decision = decideOverallGraphs({ section: null, stored: null, template: OVERALL_GRAPHS_TEMPLATE })

    expect(Object.keys(decision).sort()).toEqual(['persist', 'source', 'state'])
  })
})

describe('NP5.4 — разбор хранимого значения', () => {
  test('запись PW5.4 знала только wave/spectrum: недостающие скрытости читаются как «не скрыт»', () => {
    expect(parseOverallGraphs({ wave: true, spectrum: true })).toEqual({
      wave: true,
      spectrum: true,
      waveHidden: false,
      spectrumHidden: false,
    })
  })

  test('не-булево значение поля — это «нет», а не правда', () => {
    expect(parseOverallGraphs({ wave: 1, spectrum: 'yes', waveHidden: {}, spectrumHidden: null })).toEqual(ALL_OPEN)
  })

  test('не-объект и массив отвергаются целиком', () => {
    // Массив без этой проверки прочитался бы как «всё открыто» — то есть как ЗАКОННОЕ состояние,
    // которое потом уехало бы в секцию проекта миграцией.
    expect(parseOverallGraphs([])).toBeNull()
    expect(parseOverallGraphs([{ wave: true }])).toBeNull()
    expect(parseOverallGraphs('wave')).toBeNull()
    expect(parseOverallGraphs(7)).toBeNull()
    expect(parseOverallGraphs(null)).toBeNull()
    expect(parseOverallGraphs(undefined)).toBeNull()
  })

  test('сырая строка localStorage: битый JSON и отсутствие записи одинаково значат «записи нет»', () => {
    expect(parseOverallGraphsJson(null)).toBeNull()
    expect(parseOverallGraphsJson('{не json')).toBeNull()
    expect(parseOverallGraphsJson(JSON.stringify(OWNER_PREFERENCE))).toEqual(OWNER_PREFERENCE)
  })

  test('битая секция не уносит документ в пустоту: решение съезжает на localStorage', () => {
    const decision = decideOverallGraphs({ section: 'мусор', stored: OWNER_PREFERENCE, template: null })

    expect(decision.source).toBe('migrated')
    expect(decision.state).toEqual(OWNER_PREFERENCE)
  })
})

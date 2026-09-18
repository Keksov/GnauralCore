// ЗАМОК NP5.2 (new-project) — «ДОБАВИТЬ ГОЛОС» И «УДАЛИТЬ ГОЛОС».
//
// Что здесь стережётся и почему именно это. Сам жест — разметка, а компонентных тестов в
// репозитории нет (@vue/test-utils/jsdom отсутствуют, Quasar не в devDependencies GnauralCore),
// поэтому в чистый модуль вынесено ровно то, ошибка в чём НЕ ВИДНА НА ГЛАЗ, и заперто здесь:
//
//   1. РАСКЛАДКА НОВОЙ ДОРОЖКИ (NP-D9). `use-gtrack-lanes.ts` нарочно не даёт умолчания и ждёт
//      значения от этого шага; значение, оказавшееся в двух местах или не тем, проявится не
//      падением, а «почему-то у нового голоса другие графики».
//   2. ГРАНИЦА ПОДТВЕРЖДЕНИЯ (NP-D13 дословно: «подтверждение только при наличии точек»). Промах
//      молчалив в обе стороны, и одна из сторон уносит кривую голоса без единого слова.
//   3. АДРЕСАТ «УДАЛИТЬ ГОЛОС» В ВЫПАДАШКЕ ДОРОЖКИ. Дорожка может показывать несколько голосов;
//      команда обязана называть один и тот же, что и остальная программа (NP-D12), а не свой.
//   4. MUTE ПОСЛЕ СМЕНЫ СОСТАВА (NP-D17/NP-D24). Именно этот шаг впервые даёт владельцу менять
//      состав голосов руками, то есть впервые делает достижимым расхождение «индекс в дампе ↔
//      голос»; проверяется ЖИВОЙ функцией, которой клиент шлёт приказы движку.
//   5. ПРОВОДКА ПОДПИСЕЙ. Выпадашка дорожки и единственное место вопроса — по исходникам, тем же
//      способом, каким editor-commands.test.ts (NP3.5) сверяет подпись «Свойств проекта».
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { resolveCurrentVoiceId } from './current-voice'
import { liveVoiceMuteItems } from './voice-state-model'
import { NEW_VOICE_LANE, laneRemovalVoiceId, planVoiceRemoval, type RemovableVoice } from './voice-actions'

/** Голос в терминах правила удаления: id, имя и СКОЛЬКО у него точек. Значения точек не важны —
 *  граница проведена по их наличию, и подсовывать сюда настоящие GTrackPoint значило бы утверждать
 *  обратное. */
const voice = (aId: number, aDescription: string, aPointCount: number): RemovableVoice => ({
  id: aId,
  description: aDescription,
  points: Array.from({ length: aPointCount }, () => ({
    id: 0, serial: 0, timeSec: 0, baseFreq: 100, beatFreqHalf: 5, volL: 0.5, volR: 0.5,
  })),
})

describe('NP-D9: раскладка дорожки нового голоса', () => {
  test('дорожка нового голоса — base+beat, соло выключено', () => {
    expect(NEW_VOICE_LANE.modes).toEqual(['base', 'beat'])
    expect(NEW_VOICE_LANE.soloMode).toBe('off')
  })

  test('громкость и баланс «свёрнуты» — их нет в modes, а не выключены чем-то ещё', () => {
    // Слово владельца (план п. 9): «"Свёрнуты" для кривых громкость/баланс = выключены глазом,
    // включаются из выпадашки дорожки». Выключенность глазом — это и есть отсутствие режима в
    // `modes`: вернуть его можно галочкой в выпадашке (LaneViewDropdown, блок «Gnaural расписание»).
    expect(NEW_VOICE_LANE.modes.includes('volume')).toBe(false)
    expect(NEW_VOICE_LANE.modes.includes('balance')).toBe(false)
  })

  test('порядок режимов канонический — тот же, в каком их рисует стек', () => {
    // planNewLane пропускает конфигурацию через GTRACK_MODES.filter, поэтому порядок здесь ни на
    // что не влияет; утверждение стоит затем, чтобы значение читалось так же, как выглядит.
    expect([...NEW_VOICE_LANE.modes]).toEqual(['base', 'beat'])
  })
})

describe('NP-D13: подтверждение удаления — ТОЛЬКО при наличии точек', () => {
  test('ноль точек — не спрашиваем: терять нечего', () => {
    // Голос с нулём точек создаётся штатно с NP5.1 (владелец: «две/одну/ноль»), и по NP-D19 он
    // молчит. Вопрос о нём был бы обрядом.
    const plan = planVoiceRemoval(voice(7, 'пустой', 0))
    expect(plan).toEqual({ voiceId: 7, name: 'пустой', pointCount: 0, needsConfirm: false })
  })

  test('одна точка — уже спрашиваем', () => {
    expect(planVoiceRemoval(voice(7, 'ровный тон', 1))?.needsConfirm).toBe(true)
  })

  test('обычный голос — спрашиваем, и в вопросе есть чем назвать потерю', () => {
    const plan = planVoiceRemoval(voice(3, 'бинаурал', 12))
    expect(plan).toEqual({ voiceId: 3, name: 'бинаурал', pointCount: 12, needsConfirm: true })
  })

  test('имя — общее правило TE2.2: без имени голос зовут «#id»', () => {
    expect(planVoiceRemoval(voice(4, '', 2))?.name).toBe('#4')
    expect(planVoiceRemoval(voice(4, '   ', 2))?.name).toBe('#4')
    // Голос с id 0 — настоящий первый голос корпуса, а не «нет голоса».
    expect(planVoiceRemoval(voice(0, '', 2))?.name).toBe('#0')
    expect(planVoiceRemoval(voice(0, '', 2))?.voiceId).toBe(0)
  })

  test('голоса нет — плана нет (а не план с выдуманным адресатом)', () => {
    expect(planVoiceRemoval(null)).toBeNull()
    expect(planVoiceRemoval(undefined)).toBeNull()
  })
})

describe('NP-D12/NP-D13: кого удаляет «Удалить голос» ВЫПАДАШКИ ДОРОЖКИ', () => {
  test('пустая дорожка — некого: правило НЕ падает на выбранную точку чужой дорожки', () => {
    // Ловушка шага. Для МЕНЮ пустая сфокусированная дорожка законно уступает выбранной точке
    // (current-voice.test.ts стережёт это), а здесь тот же ответ означал бы «Удалить голос» в
    // дорожке, в которой голосов нет, — и унёс бы голос из другой.
    expect(laneRemovalVoiceId([], 3)).toBeNull()
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: [], selectedVoiceId: 3 })).toBe(3)
  })

  test('один голос в дорожке — он, даже когда выбрана точка в другой', () => {
    expect(laneRemovalVoiceId([7], 3)).toBe(7)
    expect(laneRemovalVoiceId([7], null)).toBe(7)
  })

  test('несколько голосов — правило NP-D12, применённое к ЭТОЙ дорожке', () => {
    // Второго правила не заводится: ответы обязаны совпадать с resolveCurrentVoiceId буква в букву.
    for (const selected of [6, 9, null]) {
      expect({ selected, id: laneRemovalVoiceId([4, 5, 6], selected) })
        .toEqual({ selected, id: resolveCurrentVoiceId({ focusedLaneVoiceIds: [4, 5, 6], selectedVoiceId: selected }) })
    }
    // …и ответы при этом РАЗНЫЕ — иначе совпадение выше ничего не значило бы.
    expect([laneRemovalVoiceId([4, 5, 6], 6), laneRemovalVoiceId([4, 5, 6], 9), laneRemovalVoiceId([4, 5, 6], null)])
      .toEqual([6, 4, 4])
  })
})

// NP-D17/NP-D24. Смена состава голосов руками появляется ИМЕННО на этом шаге, и вместе с ней —
// расхождение «индекс в дампе ↔ голос, который играет движок». Правило живёт в
// voice-state-model.ts и заперто там; здесь проверяется то, чего тот замок не знает: что после
// УДАЛЕНИЯ и ДОБАВЛЕНИЯ голоса приказы остаются про тех, кого назвали.
describe('NP-D24: mute после смены состава голосов', () => {
  const before = [{ id: 10 }, { id: 20 }, { id: 30 }]

  test('после удаления соседа приказ уезжает на НОВЫЙ индекс, но с прежним id', () => {
    expect(liveVoiceMuteItems(before, [{ voiceId: 30, muted: true }]))
      .toEqual([{ voiceIndex: 2, voiceId: 30, muted: true }])
    const after = before.filter((aVoice) => aVoice.id !== 20)
    expect(liveVoiceMuteItems(after, [{ voiceId: 30, muted: true }]))
      .toEqual([{ voiceIndex: 1, voiceId: 30, muted: true }])
    // Индекс сдвинулся, id — нет: по нему сервер и переадресует приказ на состав, который ЗАГРУЗИЛ
    // движок (resolveVoiceMuteTargets), а не на дамп файла, который уже другой.
  })

  test('приказ УДАЛЁННОМУ голосу не отправляется вовсе — ни с чужим индексом, ни с -1', () => {
    const after = before.filter((aVoice) => aVoice.id !== 20)
    expect(liveVoiceMuteItems(after, [{ voiceId: 20, muted: true }])).toEqual([])
    // И здоровых соседей он с собой не уносит: сервер отверг бы ПАЧКУ на voiceIndex < 0.
    expect(liveVoiceMuteItems(after, [{ voiceId: 20, muted: true }, { voiceId: 10, muted: true }]))
      .toEqual([{ voiceIndex: 0, voiceId: 10, muted: true }])
  })

  test('добавленный голос адресуется сразу, по своему месту в дампе', () => {
    // `addVoice` кладёт голос в конец (index по умолчанию) и чеканит id max+1.
    const after = [...before, { id: 31 }]
    expect(liveVoiceMuteItems(after, [{ voiceId: 31, muted: true }]))
      .toEqual([{ voiceIndex: 3, voiceId: 31, muted: true }])
  })
})

// ПРОВОДКА ПОДПИСЕЙ — по исходникам, приёмом NP3.5/NP3.2: копия факта обязана краснеть, а не
// расходиться молча. Здесь стерегутся две связи, которых не видит ни один другой замок:
//   * «Удалить голос» выпадашки дорожки произносит ключ `audio.voiceRemove` (и подписью, и
//     aria-label — вторую адресуют пробы uitest);
//   * вопрос задаётся РОВНО В ОДНОМ месте (AudioPage.vue). Вторая копия подтверждения — это второй
//     набор условий, и один из них однажды перестанет спрашивать.
describe('NP5.2: подписи и единственность вопроса (по исходникам)', () => {
  const UI_DIR = resolve(import.meta.dir, '..')
  const readUi = (...aParts: string[]): string => readFileSync(resolve(UI_DIR, ...aParts), 'utf8')

  /** Все прод-исходники модуля (.ts/.vue, без node_modules и без самих тестов). */
  function uiSources(aDir: string = UI_DIR, aAcc: string[] = []): string[] {
    for (const entry of readdirSync(aDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(aDir, entry.name)
      if (entry.isDirectory()) uiSources(full, aAcc)
      else if (entry.name.endsWith('.test.ts')) continue
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.vue')) aAcc.push(full)
    }
    return aAcc
  }

  test('обе подписи живут в обеих локалях и не спорят со словарём NP-D11', () => {
    expect(ru.audio.voiceRemove).toBe('Удалить голос')
    expect(en.audio.voiceRemove).toBe('Remove voice')
    expect(ru.audio.voiceRemove.toLowerCase()).not.toContain('трек')
    // Вопрос обязан называть И голос, И цену: без подстановок он превратился бы в «точно удалить?».
    for (const value of [ru.audio.voiceRemoveConfirm, en.audio.voiceRemoveConfirm]) {
      expect(value.includes('{name}')).toBe(true)
      expect(value.includes('{count}')).toBe(true)
    }
    // …и про отмену через журнал (NP-D13) в нём сказано вслух, а не подразумевается.
    expect(ru.audio.voiceRemoveConfirm.toLowerCase()).toContain('журнал')
    expect(en.audio.voiceRemoveConfirm.toLowerCase()).toContain('journal')
  })

  test('выпадашка дорожки произносит ключ подписью И aria-label', () => {
    const dropdown = readUi('components', 'LaneViewDropdown.vue')
    expect(dropdown.match(/t\('audio\.voiceRemove'\)/g)).toHaveLength(2)
    expect(dropdown.includes(':aria-label="t(\'audio.voiceRemove\')"')).toBe(true)
    // И это НЕ «Удалить дорожку»: соседний ключ живёт в другом файле и означает другое.
    expect(dropdown.includes('audio.gtrackRemoveLane')).toBe(false)
  })

  test('вопрос задаётся ровно в ОДНОМ месте программы', () => {
    const askers = uiSources()
      .filter((aPath) => readFileSync(aPath, 'utf8').includes("t('audio.voiceRemoveConfirm'"))
      .map((aPath) => aPath.slice(UI_DIR.length + 1).replace(/\\/gu, '/'))
    expect(askers).toEqual(['pages/AudioPage.vue'])
  })

  test('у скана есть зубы: он вправду читает исходники модуля', () => {
    // Память «Assertions that pass by themselves»: пустой список файлов сделал бы тест выше
    // зелёной пустотой («ни одного нарушителя»), ничего при этом не проверив.
    const sources = uiSources()
    expect(sources.length).toBeGreaterThan(100)
    expect(sources.some((aPath) => aPath.endsWith('AudioPage.vue'))).toBe(true)
    expect(sources.some((aPath) => aPath.endsWith('LaneViewDropdown.vue'))).toBe(true)
  })
})

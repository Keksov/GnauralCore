// ЗАМОК NP5.6 (NP-D9) — МЕТКА «РОДИЛСЯ ИЗ ЗАГОТОВКИ» ЖИВЁТ РОВНО ОДНО ВОССТАНОВЛЕНИЕ.
//
// Правило целиком: метка ставится тем, кто дёргал ручку, снимается ПЕРВЫМ ЖЕ восстановлением (чьим
// бы файлом оно ни было) и отдаёт раскладку только при совпадении пути. Ошибка в любой из трёх
// частей молчалива и разрушительна по-своему:
//   * не снялась — раскладка заготовки однажды перекроит ЧУЖОЙ документ владельца;
//   * снялась не тем — новый проект открылся с умолчанием, и сказать об этом некому;
//   * путь сверяется наивно — `D:\music` и `d:/music` разъедутся, и заготовка потеряется на
//     ровном месте.
//
// Модуль чистый (ни Vue, ни хранилища, ни сети), поэтому все три части запираются здесь без единой
// оснастки. Связку «метка дошла до дорожек» стережёт np56-noname-lanes.test.ts.
//
// QF10 (F-0076): «снята чужой перестройкой» больше не значит «noname получил умолчание» — раскладка
// заготовки пишется в хранилища noname в момент рождения, и метка отвечает только за гонку на экране.
// Поэтому её срок здесь прежний; что noname при любом порядке получает заготовку, стережёт
// np56-noname-lanes.test.ts (describe «QF10 (F-0076)»).
import { beforeEach, describe, expect, test } from 'bun:test'

import { applyGtrackLanesTemplate, isGtrackLanesTemplatePending, takeGtrackLanesTemplate } from './gtrack-lanes-template'
import { NEW_VOICE_LANE } from './voice-actions'
import type { GTrackNewLaneConfig } from './use-gtrack-lanes'

const NONAME = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\noname.gnaural'
const FOREIGN = 'D:\\music\\Лес.gnaural'

/** Своя конфигурация, НЕ равная NEW_VOICE_LANE: правило «что доехало, то и отдали» проверяется
 *  различимым значением, иначе подмена на «умолчание, придуманное модулем» была бы невидима. */
const MARKER_LANE: GTrackNewLaneConfig = { modes: ['volume'], soloMode: 'wave' }

beforeEach(() => {
  // Метка — переменная МОДУЛЯ, а модули в одном прогоне `bun test` общие: соседний замок мог
  // оставить свою. Сбрасываем явно (память «Assertions that pass by themselves»).
  takeGtrackLanesTemplate(null)
})

describe('NP5.6: метка заготовки для слоя дорожек', () => {
  test('метки нет — снимать нечего', () => {
    expect(takeGtrackLanesTemplate(NONAME)).toBeNull()
  })

  test('поставленная метка отдаётся ОДИН раз и по своему пути', () => {
    applyGtrackLanesTemplate(NONAME, MARKER_LANE)

    expect(takeGtrackLanesTemplate(NONAME)).toBe(MARKER_LANE)
    // Второе восстановление того же файла — это уже обычное открытие, а не рождение.
    expect(takeGtrackLanesTemplate(NONAME)).toBeNull()
  })

  test('ЧУЖОЙ файл метку не получает — и гасит её НАВСЕГДА', () => {
    applyGtrackLanesTemplate(NONAME, MARKER_LANE)

    // Восстановление чужого документа: раскладки заготовки ему не положено…
    expect(takeGtrackLanesTemplate(FOREIGN)).toBeNull()
    // …и метка при этом СНЯТА: пережившая своё открытие, она перекроила бы noname при следующем
    // обычном заходе в него — поверх того, что владелец там уже наладил.
    expect(takeGtrackLanesTemplate(NONAME)).toBeNull()
  })

  test('перестройка без файла (`null`) тоже гасит метку', () => {
    applyGtrackLanesTemplate(NONAME, MARKER_LANE)

    expect(takeGtrackLanesTemplate(null)).toBeNull()
    expect(takeGtrackLanesTemplate(NONAME)).toBeNull()
  })

  test('путь сверяется как везде: разделитель и регистр буквы диска не решают ничего', () => {
    applyGtrackLanesTemplate(FOREIGN, MARKER_LANE)

    expect(takeGtrackLanesTemplate('d:/music/Лес.gnaural')).toBe(MARKER_LANE)
  })

  test('вторая метка поверх непрочитанной первой — просто «случилось ещё раз»', () => {
    applyGtrackLanesTemplate(FOREIGN, MARKER_LANE)
    applyGtrackLanesTemplate(NONAME, NEW_VOICE_LANE)

    expect(takeGtrackLanesTemplate(FOREIGN)).toBeNull()
  })

  // NP7.4 (NP-D30): воротам buildModel нужно СПРОСИТЬ, не снимая, — снимает по-прежнему одна
  // перестройка. Спросивший и снявший — разные места, и путаница между ними вернула бы находку NP5.6.
  test('вопрос «метка стоит на этот путь?» метку НЕ снимает и сверяет путь как везде', () => {
    expect(isGtrackLanesTemplatePending(NONAME)).toBe(false)

    applyGtrackLanesTemplate(NONAME, MARKER_LANE)

    expect(isGtrackLanesTemplatePending(FOREIGN)).toBe(false)
    expect(isGtrackLanesTemplatePending(null)).toBe(false)
    expect(isGtrackLanesTemplatePending(NONAME.replace(/\\/g, '/').toLowerCase())).toBe(true)
    // Спросили трижды — метка на месте и отдаётся своему пути.
    expect(takeGtrackLanesTemplate(NONAME)).toBe(MARKER_LANE)
    expect(isGtrackLanesTemplatePending(NONAME)).toBe(false)
  })

  test('значение проходит НАСКВОЗЬ: своих умолчаний модуль не выдумывает', () => {
    applyGtrackLanesTemplate(NONAME, NEW_VOICE_LANE)

    // Тот же объект, а не похожий: правило NP-D9 существует одним экземпляром (voice-actions.ts), и
    // копия, слепленная по дороге, разошлась бы с ним на первом же изменении решения.
    expect(takeGtrackLanesTemplate(NONAME)).toBe(NEW_VOICE_LANE)
  })
})

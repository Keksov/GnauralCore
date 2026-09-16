// ЗАМОК NP4.1 (new-project, NP-D12) — ТЕКУЩИЙ ГОЛОС.
//
// Решение владельца дословно: «голос сфокусированной дорожки (если в дорожке один голос — он; если
// несколько — selection.voiceId, когда он в этой дорожке, иначе первый); без фокуса —
// selection.voiceId; иначе null, разделы Голос/Точка серые».
//
// Правило стоит запирать целиком, а не «в общих чертах»: каждая его ветка отвечает на вопрос «кого
// правит команда», и подмена одной ветки другой не видна на глаз — меню остаётся живым и называет
// имя, просто не то. Ветку «несколько голосов, выбор В ЭТОЙ дорожке» ловит только случай, где ответ
// «первый» и ответ «selection» РАЗЛИЧАЮТСЯ, поэтому выбранным здесь всюду берётся не первый голос.
import { describe, expect, test } from 'bun:test'
import { resolveCurrentVoiceId } from './current-voice'

describe('resolveCurrentVoiceId (NP-D12)', () => {
  test('дорожка с одним голосом — он, даже когда выбрана точка в ДРУГОЙ дорожке', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: [7], selectedVoiceId: 3 })).toBe(7)
  })

  test('дорожка с одним голосом без выбора — он же', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: [7], selectedVoiceId: null })).toBe(7)
  })

  test('несколько голосов, выбор внутри этой дорожки — голос выбора, а не первый', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: [4, 5, 6], selectedVoiceId: 6 })).toBe(6)
  })

  test('несколько голосов, выбор В ДРУГОЙ дорожке — первый голос этой', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: [4, 5, 6], selectedVoiceId: 9 })).toBe(4)
  })

  test('несколько голосов, выбора нет — первый голос', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: [4, 5, 6], selectedVoiceId: null })).toBe(4)
  })

  test('без фокуса, но с выбором — голос выбранной точки', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: null, selectedVoiceId: 3 })).toBe(3)
  })

  test('без фокуса и без выбора — null (разделы Голос/Точка серые)', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: null, selectedVoiceId: null })).toBeNull()
  })

  // Случай, которого текст решения не называет: сфокусирована ПУСТАЯ дорожка (именно такую заводит
  // addLane, GT10.14). Прочтение — по слову владельца «голос сфокусированной дорожки, ИНАЧЕ голос
  // выбранной точки»: голоса у дорожки нет, значит работает запасной путь. Обратное прочтение
  // отняло бы у владельца весь раздел «Голос» из-за клика по пустой дорожке.
  test('пустая сфокусированная дорожка не гасит выбранную точку', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: [], selectedVoiceId: 3 })).toBe(3)
  })

  test('пустая сфокусированная дорожка без выбора — null', () => {
    expect(resolveCurrentVoiceId({ focusedLaneVoiceIds: [], selectedVoiceId: null })).toBeNull()
  })
})

// IW2.4 (IW-D5, F-0026) — отказ записи обязан быть ВИДИМЫМ.
//
// Суть находки была не в том, что запрос завис, а в том, что программа при этом вела себя как ни в
// чём не бывало: на экране правильное значение, в журнале запись, а на диске — прежний файл. Узнать
// о потере можно было только при следующем открытии. Поэтому у обёртки пути правки (resilient-request)
// есть свидетель отказа, и здесь он превращается в сообщение на экране.
//
// Сообщение НЕ ИСЧЕЗАЕТ само (timeout: 0): исчезающий тост на секунду — это почти то же молчание,
// а речь о потерянной работе. Закрыть его должен человек, прочитав.
//
// Схлопывание по имени запроса: путь правки бьётся об одну и ту же беду сразу несколькими запросами
// (документ, сохранение, журнал, секции), и восемь одинаковых тостов подряд сказали бы ровно то же,
// что один.
import { Notify } from 'quasar'

import { onRequestFailure, type RequestFailure } from '../resilient-request'

const NOTICE_COOLDOWN_MS = 5_000

let installed = false
const lastShownAt = new Map<string, number>()

const describe = (aFailure: RequestFailure): string => {
  const seconds = Math.round(aFailure.elapsedMs / 100) / 10
  return aFailure.reason === 'network'
    ? `Сервер не отвечает: правка не записана (${aFailure.label}).`
    : `Правка не записана: сервер молчал ${seconds} с, ${aFailure.attempts} попыток (${aFailure.label}).`
}

/**
 * Ставится один раз при старте приложения. Возвращает отписку — она нужна тестам, а не приложению:
 * в приложении признак живёт столько же, сколько окно.
 */
export function installRequestFailureNotice(): () => void {
  if (installed) {
    return () => undefined
  }
  installed = true
  const off = onRequestFailure((aFailure) => {
    const now = Date.now()
    const previous = lastShownAt.get(aFailure.label) ?? 0
    if (now - previous < NOTICE_COOLDOWN_MS) {
      return
    }
    lastShownAt.set(aFailure.label, now)
    Notify.create({
      type: 'negative',
      message: describe(aFailure),
      caption: 'Повторите правку; если не помогает — перезапустите программу.',
      timeout: 0,
      multiLine: true,
      position: 'top',
      actions: [{ label: 'Понятно', color: 'white' }],
      // Признак ищется пробой по этому классу: приёмка IW2.4 обязана видеть его в DOM, а не верить
      // на слово, что «где-то показалось».
      classes: 'request-failure-notice',
    })
  })
  return () => {
    off()
    installed = false
    lastShownAt.clear()
  }
}

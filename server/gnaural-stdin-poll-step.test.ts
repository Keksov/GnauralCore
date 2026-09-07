// Замок решения QA-I49 (2026-09-07): шаг опроса stdin движка — 100 мс — это размен владельца
// (F-0047, 2026-08-29: «оставляем Sleep(100)»), а не забытая константа. Здесь ничего не измеряется:
// тест на «задержку ≈ 100 мс» был бы тестом на фиксированную паузу (класс F-0001). Стережётся
// БУКВА решения — как validate-qa.js читает night-run.ts (F-0059): машинная связь с записанным
// решением, чтобы следующая сессия не «оптимизировала» константу вслепую.
//
// Что именно заперто (по QA-I49):
//   1. командный цикл зовёт tryReadStdinLineWithTimeout с таймаутом 100 мс — ровно один вызов;
//   2. в ветке «труба сообщила о готовности, а байтов нет» стоит Sleep(aTimeoutMs) — анти-костёр:
//      WaitForSingleObject на handle анонимной трубы возвращается сразу, PeekNamedPipe даёт 0,
//      без паузы цикл крутился бы на 100 % ядра.
// Поведенческая половина замка — случай «QA-I49» в gnaural-start-cancel.test.ts (T-70).
//
// Менять константу можно — но только вместе с перепрогоном T-70, повторным замером ESC3.1 и словом
// владельца: сообщение об ошибке ниже говорит ровно это.
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, test } from "bun:test"

const PAS = resolve(import.meta.dir, "..", "cli", "core", "GnauralApp.pas")
const WHY =
  "QA-I49: шаг опроса stdin (100 мс) — размен владельца (F-0047, 2026-08-29): широкая полоса отмены запуска " +
  "ценой задержки ответа до 100 мс. Менять только вместе с перепрогоном T-70, повторным замером ESC3.1 и " +
  "словом владельца — см. docs/qa/qa-knowledge.md, QA-I49."

describe("QA-I49: шаг опроса stdin движка — решение владельца, не константа", () => {
  const src = readFileSync(PAS, "utf8")

  test("командный цикл зовёт tryReadStdinLineWithTimeout с таймаутом 100 мс, и ровно один раз", () => {
    const calls = [...src.matchAll(/tryReadStdinLineWithTimeout\(\s*line\s*,\s*(\d+)\s*,\s*eofReached\s*\)/g)]
    expect(calls.length, `вызовов tryReadStdinLineWithTimeout(line, N, eofReached) ожидался ровно один. ${WHY}`).toBe(1)
    expect(Number(calls[0]![1]), `таймаут опроса stdin изменён: ${calls[0]![1]} вместо 100. ${WHY}`).toBe(100)
  })

  test("в ветке bytesAvail = 0 стоит Sleep(aTimeoutMs) — анти-костёр, а не пустой Exit", () => {
    const fnStart = src.indexOf("function tryReadStdinLineWithTimeout(")
    expect(fnStart, "функция tryReadStdinLineWithTimeout не найдена в GnauralApp.pas").toBeGreaterThan(-1)
    const fnEnd = src.indexOf("\nend;", fnStart)
    const body = src.slice(fnStart, fnEnd)
    const branch = /if\s+bytesAvail\s*=\s*0\s+then\s*begin([\s\S]*?)\bend;/i.exec(body)
    expect(branch, "ветка «if bytesAvail = 0 then begin … end;» не найдена — опрос трубы перестроен, замок QA-I49 надо перечитать вместе с инвариантом").not.toBeNull()
    expect(/\bSleep\s*\(\s*aTimeoutMs\s*\)/.test(branch![1]!), `в ветке bytesAvail = 0 нет Sleep(aTimeoutMs): без паузы цикл опроса крутится на 100 % ядра. ${WHY}`).toBe(true)
  })
})

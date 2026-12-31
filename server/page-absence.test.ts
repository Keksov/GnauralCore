// F-0186: НАСТОЯЩИЕ часы ожидания страницы. Правила «кто попрощался» — в server-ws.test.ts на подставных часах.
import { afterEach, expect, test } from "bun:test"

import { FAST_CLOCK_TEST_MS, installFastClock } from "../../HostKitCore/ui/app/fast-clock.testing"
import { createPageAbsenceWatch, PAGE_ABSENCE_MS } from "./page-absence"

let restore: (() => void) | null = null
afterEach(() => { restore?.(); restore = null })

test("срок — от закрытия последней страницы; вернулась до него — не наступает вовсе", async () => {
  const clock = installFastClock()
  restore = clock.restore
  let absent = 0
  const watch = createPageAbsenceWatch<string>(() => { absent += 1 })
  const leave = (aPage: string): void => { watch.closing(aPage); watch.closed(aPage) }

  watch.opened("A")
  leave("A")
  await clock.sleep(PAGE_ABSENCE_MS - 2_000)
  expect(absent).toBe(0)
  watch.opened("B") // перезагрузка
  await clock.sleep(PAGE_ABSENCE_MS * 2)
  expect(absent).toBe(0)

  leave("B")
  await clock.sleep(PAGE_ABSENCE_MS - 2_000)
  expect(absent).toBe(0)
  while (absent === 0) await clock.sleep(1_000)
  await clock.sleep(PAGE_ABSENCE_MS * 2)
  expect(absent).toBe(1)
}, FAST_CLOCK_TEST_MS)

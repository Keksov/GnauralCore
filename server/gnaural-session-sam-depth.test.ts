// sam-voice SAM2.2 (SAM-D7): СЕССИЯ ПРОПУСКАЕТ ГЛУБИНУ SAM ИЗ СОБЫТИЯ `loaded` И НЕ ТРЕБУЕТ ЕЁ.
//
// Разбор расписания в сессии собирает каждый отрезок заново из известных полей: незнакомое поле
// молча пропадает, а отрезок без обязательного поля выбрасывается целиком. Поэтому у глубины две
// половины замка: она доходит до клиента, и её отсутствие у остальных голосов отрезков не роняет.
import { afterEach, expect, test } from "bun:test"

import { EXAMPLES_ROOT, FIXTURE_A, makeHarness, restoreInstalledEngine, waitFor } from "./gnaural-fake-engine"

afterEach(restoreInstalledEngine)

const ENTRY = {
  startSec: 0,
  endSec: 10,
  durationSec: 10,
  baseFreqStart: 200,
  baseFreqEnd: 200,
  beatFreqHalfStart: 2,
  beatFreqHalfEnd: 2,
  volLStart: 0.5,
  volLEnd: 0.5,
  volRStart: 0.5,
  volREnd: 0.5,
}

const voice = (aId: number, aType: string, aTypeIndex: number, aEntries: readonly unknown[]): unknown => ({
  id: aId,
  type: aType,
  typeIndex: aTypeIndex,
  description: `v${aId}`,
  hidden: false,
  muted: false,
  mono: false,
  color: null,
  audioFilePath: "",
  totalDurationSec: 10,
  entryCount: aEntries.length,
  entries: aEntries,
})

test("глубина доходит до клиента; без неё отрезок цел и ключа нет; не число — отрезок отброшен", async () => {
  const harness = makeHarness()
  harness.engine.openAckGate()
  await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])

  const sam = { ...ENTRY, samDepthStart: 90, samDepthEnd: 45 }
  harness.engine.emitLoadedSchedule(FIXTURE_A, {
    title: "sam",
    author: "",
    description: "",
    totalTimeSec: 10,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 3,
    voices: [
      voice(0, "sam", 7, [sam]),
      voice(1, "binaural", 0, [ENTRY]),
      voice(2, "sam", 7, [{ ...ENTRY, samDepthStart: "90" }]),
    ],
  })
  await waitFor(() => harness.session.getLoadedSchedule()?.title === "sam", "расписание разобрано")

  const voices = harness.session.getLoadedSchedule()!.voices
  // toEqual у bun не различает «ключа нет» и «ключ с undefined», поэтому сверяется JSON.
  expect(voices.map((aVoice) => JSON.stringify(aVoice.entries))).toEqual([
    JSON.stringify([sam]),
    JSON.stringify([ENTRY]),
    "[]",
  ])
})

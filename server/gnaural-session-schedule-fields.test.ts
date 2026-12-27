// F-0179 (QA-I130): РАСПИСАНИЕ ИЗ СОБЫТИЯ `loaded` НЕ ТЕРЯЕТ ПОЛЕЙ — В ПЕРВУЮ ОЧЕРЕДЬ «НЕ ЦИКЛИЧЕСКОЕ».
//
// Владелец, 2026-12-27: «Почему нельзя изменить базовую частоту у второй точки в SAM графике? Она всегда
// возврщается в прежнее значение». Движок присылает расписание на каждое воспроизведение, сессия собирает его заново
// из известных полей, а поля `cyclic` среди них не было. Редактор получал нециклическое расписание как циклическое:
// лишняя точка в конце, последняя точка — копия первой, а следующая запись стирала `<mindwave_cyclic>` из файла.
//
// Первый тест держит само поле. Второй — весь класс: дамп НАСТОЯЩЕГО движка обязан пройти сессию без потерь, так что
// новое поле, забытое в разборе, красит его само.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GTrackModel } from "../ui/composables/gtrack-model"
import type { GnauralScheduleData } from "../ui/protocol"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { EXAMPLES_ROOT, FIXTURE_A, makeHarness, restoreInstalledEngine, waitFor } from "./gnaural-fake-engine"
import { resolveGnauralExecutablePath } from "./gnaural-path"

afterEach(restoreInstalledEngine)

/** Что сессия отдаёт клиенту, получив от движка `aSchedule` (как JSON — так оно и едет). Один раз на тест: второй
 *  `makeHarness` подменил бы уже подменённый `Bun.spawn`, и подделка досталась бы соседним файлам. */
const throughSession = async (aSchedule: GnauralScheduleData): Promise<GnauralScheduleData> => {
  const harness = makeHarness()
  harness.engine.openAckGate()
  await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
  harness.engine.emitLoadedSchedule(FIXTURE_A, aSchedule)
  await waitFor(() => harness.session.getLoadedSchedule()?.title === aSchedule.title, "расписание разобрано")
  return JSON.parse(JSON.stringify(harness.session.getLoadedSchedule())) as GnauralScheduleData
}

/** Поля дампа, которых протокол клиента не знает намеренно: их сессия не передаёт. */
const ENGINE_ONLY = new Set(["isExternalStdin"])

const schedule = (aCyclic: Partial<Pick<GnauralScheduleData, "cyclic">>): GnauralScheduleData => ({
  title: "fields",
  author: "",
  description: "",
  totalTimeSec: 0,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  ...aCyclic,
  voiceCount: 0,
  voices: [],
})

test("«не циклическое» доходит до клиента", async () => {
  expect((await throughSession(schedule({ cyclic: false }))).cyclic).toBe(false)
})

test("поля нет в событии (расписание циклическое) — нет и у клиента", async () => {
  expect("cyclic" in (await throughSession(schedule({})))).toBe(false)
})

// noise-voice NV-D14: the session rebuilds the schedule from the fields it knows, so the fields of «Шум» are named here.
// The engine learns the type at NV3.1; until then the event is written by hand.
const noiseSchedule = (aTitle: string, aNoise: object): GnauralScheduleData => {
  const entry = {
    startSec: 0, endSec: 30, durationSec: 30, baseFreqStart: 0, baseFreqEnd: 0, beatFreqHalfStart: 0, beatFreqHalfEnd: 0,
    volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
  }
  const voice = {
    id: 0, type: "binaural", typeIndex: 0, description: "", hidden: false, muted: false, mono: false, color: null, audioFilePath: "",
    totalDurationSec: 30, entryCount: 1, entries: [entry],
  }
  const noise = {
    ...voice, id: 1, type: "noise", typeIndex: 8, noiseColor: "brown", noiseFlowKind: "loudness", noiseFlowEars: "separate",
    entries: [{ ...entry, noiseFlowStart: 10, noiseFlowEnd: 40, noiseFlowRateStart: 2, noiseFlowRateEnd: 12, noiseWidthStart: 20, noiseWidthEnd: 60 }],
    ...aNoise,
  }
  return { ...schedule({}), title: aTitle, totalTimeSec: 30, voiceCount: 2, voices: [voice, noise] } as unknown as GnauralScheduleData
}

test("голос «Шум»: кривые и свойства доходят до клиента, у соседнего голоса их нет и они не требуются", async () => {
  const sent = noiseSchedule("noise", {})
  expect(await throughSession(sent)).toEqual(sent)
})

test("свойство не того рода — голос негоден, как и с любым другим полем", async () => {
  expect((await throughSession(noiseSchedule("broken", { noiseColor: 5 }))).voices.map((v) => v.id)).toEqual([0])
})

const XML = (aFlag: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>real</title>
  <loops>1</loops>
  <stereoswap>0</stereoswap>${aFlag}
  <voice>
    <id>0</id>
    <type>7</type>
    <description>v</description>
    <entries>
      <entry duration="30" basefreq="200" beatfreq="1" volume_left="0.5" volume_right="0.5" mindwave_sam_depth="180"/>
      <entry duration="30" basefreq="250" beatfreq="2" volume_left="0.4" volume_right="0.6" mindwave_sam_depth="60"/>
      <entry duration="0" basefreq="300" beatfreq="3" volume_left="0" volume_right="0" mindwave_sam_depth="0"/>
    </entries>
  </voice>
</gnaural>
`

describe.if(gnauralExeLocksEnabled("gnaural-session-schedule-fields.test.ts"))("дамп настоящего движка", () => {
  for (const [name, flag, lastBase] of [
    ["не циклическое", "\n  <mindwave_cyclic>0</mindwave_cyclic>", 300],
    ["циклическое", "", 200],
  ] as const) {
    test(`${name}: сессия отдаёт его без потерь, последняя точка та же`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "gnaural-fields-"))
      try {
        const file = join(dir, "real.gnaural")
        writeFileSync(file, XML(flag))
        const dump = JSON.parse(Bun.spawnSync([resolveGnauralExecutablePath().gnauralExePath, "--dump-schedule", file]).stdout.toString(), (aKey, aValue) => (ENGINE_ONLY.has(aKey) ? undefined : aValue)) as GnauralScheduleData
        const seen = await throughSession(dump)
        expect(seen).toEqual(dump)
        const points = new GTrackModel(seen).schedule.voices[0]!.points
        expect(points.at(-1)!.baseFreq).toBe(lastBase)
        expect(points).toHaveLength(flag === "" ? 4 : 3)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }, 60_000)
  }
})

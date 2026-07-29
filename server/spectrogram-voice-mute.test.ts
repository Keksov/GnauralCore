// voice-mute-graph-sync VM1.1/VM1.2: the graphs must read the SAME mute state playback reads.
//
// PR2.4 moved voice mute out of the .gnaural and into the project (owner req 9), and the spectrogram
// path was the one place still trusting the file's own `<voice_mute>` tags. The owner hit it as
// "alert перестал проигрываться совсем": the file carried a stale mute on every voice, so the graph
// showed silence no matter what was un-muted, while playback (which does apply the project's map)
// disagreed.
//
// Two properties, and the second is the one that is easy to forget:
//   - the render input must carry the project's mutes;
//   - the cache key must move with them. Mute changes nothing in the FILE, so an mtime-keyed cache
//     would have answered from the warm analysis and never shown the change.

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { SpectrogramAudioSource } from "./spectrogram-audio-source"

const schedule = (aFileMuted: readonly boolean[]): string => {
  const voice = (id: number, muted: boolean): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description>` +
    `<voice_mute>${muted ? 1 : 0}</voice_mute><voice_mono>0</voice_mono><entries>` +
    `<entry duration="10" basefreq="${200 + id * 10}" beatfreq="5" volume_left="0.5" volume_right="0.5"/>` +
    "</entries></voice>"
  return (
    "<gnaural><title>mute</title><loops>1</loops>" +
    "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
    `<stereoswap>0</stereoswap>${aFileMuted.map((m, i) => voice(i, m)).join("")}</gnaural>`
  )
}

/** Renders are captured, not run: what matters is the TEXT the renderer would have been handed. */
const makeSource = (
  aFilePath: string,
  aMuteMap: ReadonlyMap<number, boolean>,
  aRendered: string[],
) =>
  new SpectrogramAudioSource({
    projectMuteMap: async () => aMuteMap,
    statFile: async () => ({ mtimeMs: 1000 }),
    renderGnaural: async (aInputPath, aOutWavPath) => {
      aRendered.push(await Bun.file(aInputPath).text())
      await Bun.write(aOutWavPath, "RIFF")
    },
  })

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

/** Fixtures go to a temp dir — never next to the sources, and never in the workspace root. */
const writeFixture = async (aName: string, aXml: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "vm-fixture-"))
  dirs.push(dir)
  const path = join(dir, aName)
  await Bun.write(path, aXml)
  return path
}

const mutesOf = (aXml: string): string =>
  (aXml.match(/<voice_mute>[01]<\/voice_mute>/g) ?? []).join(" ")

describe("the graphs honour the project's voice mutes (VM1.1)", () => {
  test("a project un-mute overrides the file's stale muted flag", async () => {
    const dir = await writeFixture("stale.gnaural", schedule([true, true]))
    const rendered: string[] = []
    // Exactly the owner's case: BOTH voices muted in the file, the project un-mutes voice 1.
    const source = makeSource(dir, new Map([[0, true], [1, false]]), rendered)
    const handle = await source.acquire(dir, "gnaural")
    try {
      expect(mutesOf(handle.renderInputXml ?? "")).toBe(
        "<voice_mute>1</voice_mute> <voice_mute>0</voice_mute>",
      )
      // The RENDER must have been fed the same thing the hash was computed from — the bug class this
      // whole module keeps hitting is the two drifting apart.
      expect(rendered.length).toBe(1)
      expect(mutesOf(rendered[0]!)).toBe(mutesOf(handle.renderInputXml ?? ""))
    } finally {
      await handle.release()
      await source.dispose()
    }
  })

  test("VM1.2: changing only the project's mutes changes the content hash", async () => {
    // Mute leaves the FILE untouched, so nothing else in the identity moves. If the hash did not
    // move either, every cache between here and the screen would keep serving the old audio.
    const path = await writeFixture("hash.gnaural", schedule([false, false]))
    const hashFor = async (aMap: ReadonlyMap<number, boolean>): Promise<string> => {
      const rendered: string[] = []
      const source = makeSource(path, aMap, rendered)
      const handle = await source.acquire(path, "gnaural")
      const hash = handle.contentHash
      await handle.release()
      await source.dispose()
      return hash
    }
    const unmuted = await hashFor(new Map([[0, false], [1, false]]))
    const muted = await hashFor(new Map([[0, true], [1, false]]))
    const again = await hashFor(new Map([[0, false], [1, false]]))
    expect(muted).not.toBe(unmuted)
    expect(again).toBe(unmuted) // and it is a function of the state, not of history
  })
})

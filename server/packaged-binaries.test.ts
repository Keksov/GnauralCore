// GRL2.1 (gnauralcity-release, GRL-D7): while the host has named the package's folder of programs, both resolvers look
// only there. The whole package is checked by Gnauralcity/server/installed-package.test.ts.

import { join, resolve } from "node:path"
import { afterEach, expect, test } from "bun:test"

import { gnauralExecutableName, resolveGnauralExecutablePath } from "./gnaural-path"
import { configurePackagedBinDir } from "./packaged-binaries"
import { resolveSpectrogramWorkerExe } from "./spectrogram-bridge"

const BIN = resolve("/opt/gnauralcity/server/bin")

afterEach(() => configurePackagedBinDir(null))

test("the package's programs win over the workspace, the variables included", () => {
  const workspaceEngine = resolveGnauralExecutablePath().gnauralExePath
  const worker = { platformDir: "win64", env: "C:/custom/worker.exe", fileExists: () => true }
  expect(resolveSpectrogramWorkerExe(worker)).toBe("C:/custom/worker.exe")

  configurePackagedBinDir(BIN)
  expect(resolveGnauralExecutablePath()).toEqual({
    gnauralCwd: join(BIN, "gnaural"),
    gnauralExePath: join(BIN, "gnaural", gnauralExecutableName()),
  })
  expect(resolveSpectrogramWorkerExe(worker)).toBe(join(BIN, "spectrumcore", "SpectrumCoreFftwWorkerProbe.exe"))

  configurePackagedBinDir(null)
  expect(resolveGnauralExecutablePath().gnauralExePath).toBe(workspaceEngine)
})

test("a relative folder is refused", () => {
  expect(() => configurePackagedBinDir("bin")).toThrow("absolute")
})

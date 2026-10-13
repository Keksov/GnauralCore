// ЗАМКИ НА ЖИВОМ ВОРКЕРЕ СПЕКТРА — БЕЗ ВОРКЕРА КРАСНОЕ, ПРОПУСК ТОЛЬКО ЯВНЫМ ВЫКЛЮЧАТЕЛЕМ
// (GCY3.3, GCY-D34; решение владельца 2026-10-13 «Красное, выключатель»).
//
// НЕ `*.test.ts` НАМЕРЕННО. Устройство и доводы — в gnaural-exe-locks.ts; отдельным файлом только
// потому, что резолвер воркера живёт в мосте спектрограммы, а gnaural-exe-locks.ts импортируют и
// UI-тесты GnauralCore, которые типизируются программами хостов: мост им ни к чему. Выключатель свой —
// SPECTRUMCORE_WORKER_LOCKS=skip: бутстрап собирает Gnaural.exe, но не воркер, и машина с одним
// без другого не должна гасить оба набора замков сразу.
import { builtExecutableLocksEnabled, type BuiltExecutable } from "./gnaural-exe-locks"
import { resolveSpectrogramWorkerExe } from "./spectrogram-bridge"

/** Воркер спектра, как его находит сервер (вшитая копия vendor/, иначе сборка соседнего SpectrumCore). */
export const spectrogramWorkerExecutable = (): BuiltExecutable => ({
  what: "воркер спектра (SpectrumCoreFftwWorkerProbe)",
  path: resolveSpectrogramWorkerExe(),
  howToGet: "Собрать: SpectrumCore\\scripts\\build_fftw_worker_probe_x64.bat, иной путь — SPECTRUMCORE_WORKER_EXE",
  skipEnv: "SPECTRUMCORE_WORKER_LOCKS",
})

/** Идти ли замкам файла aFile на живом воркере спектра (см. builtExecutableLocksEnabled). */
export const spectrogramWorkerLocksEnabled = (aFile: string): boolean =>
  builtExecutableLocksEnabled(aFile, spectrogramWorkerExecutable())

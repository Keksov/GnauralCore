// ЗАМКИ НА СОБРАННЫХ EXE И НА ФИКСТУРАХ ИЗ GIT — БЕЗ EXE КРАСНОЕ, ПРОПУСК ТОЛЬКО ЯВНЫМ ВЫКЛЮЧАТЕЛЕМ
// (GCY3.3, GCY-D34; план MindWaveCore/docs/gnauralcity).
//
// НЕ `*.test.ts` НАМЕРЕННО: раннер не должен подбирать этот файл как набор тестов.
//
// ЗАЧЕМ. Тесты на живом Gnaural.exe (и на воркере спектра) шли под `describe.if(existsSync(exe))`, и
// путь к exe каждый строил сам — от своего каталога. Нет exe — блоки молча пропускались: под Claude
// Code (CLAUDECODE=1) bun не печатает строк `(skip)` вовсе, остаётся счётчик, которого никто не
// сверяет. Переезд теста на другую глубину каталогов делал то же самое навсегда: самодельный путь
// `..\..\GnauralCore\cli\…` из GnauralCore/server указывает в `GnauralCore\GnauralCore\cli\…`.
// Теперь:
//   * путь к Gnaural.exe — только `resolveGnauralExecutablePath()` (gnaural-path.ts; там же
//     переопределение GNAURAL_EXE), путь к воркеру — только `resolveSpectrogramWorkerExe()`;
//   * нет собранного exe — КРАСНОЕ: в файле теста регистрируется ОДИН падающий тест, который
//     называет, что не найдено, где искали, как собрать и как выключить. Остальные тесты файла,
//     которым exe не нужен, идут как шли; блоки на exe пропускаются (без exe им нечего проверять),
//     но прогон красный — одна строка `(fail)` на файл, а не сотня одинаковых;
//   * машина без сборки (бутстрап с `--skip-build`; воркер спектра бутстрап не строит вовсе)
//     выключает это ЯВНО: `GNAURAL_EXE_LOCKS=skip` для Gnaural.exe, `SPECTRUMCORE_WORKER_LOCKS=skip`
//     для воркера (по образцу переменных пути GNAURAL_EXE / SPECTRUMCORE_WORKER_EXE). Тогда — громкий
//     пропуск: одна строка в stderr на файл, и в ней сказано, что пропуск включён переменной (образец
//     — gnaural-audio-locks.ts: вывод консоли bun не глушит ни в каком режиме). Значение ровно одно —
//     `skip`; любое другое — тоже красное, а не тихое «включено»;
//   * фикстура, лежащая в git (examples/, SpectrumCore/tests/fixtures), — не «нет сборки», а
//     переезд или поломка: её отсутствие — отказ сразу, при загрузке файла теста.
//
// РЕШЕНИЕ ВЛАДЕЛЬЦА 2026-10-13 (вопрос GCY3.3, вариант Б): «Красное, выключатель». Exe — продукт
// сборки и в git не лежит, но тест, который без него молча зеленеет, хуже красного: машина без сборки
// говорит об этом сама, переменной окружения, и это видно в выводе. Правило — AGENTS.md п. 6b.
//
// Регистрировать падающий тест модуль может потому, что его зовут на ВЕРХНЕМ уровне файла теста во
// время загрузки (`const canRun = gnauralExeLocksEnabled("…")`): bun относит такой `test()` к
// загружаемому файлу. Звать функции отсюда внутри describe/test нельзя.
import { existsSync } from "node:fs"

import { test } from "bun:test"

import { resolveGnauralExecutablePath } from "./gnaural-path"

/** Единственное значение выключателя, при котором отсутствие exe — пропуск, а не отказ. */
export const BUILT_EXE_SKIP_VALUE = "skip"

/** Собранный исполняемый, без которого замки файла не имеют предмета. */
export interface BuiltExecutable {
  /** Что это, в именительном падеже, — для строки отказа или пропуска. */
  readonly what: string
  /** Куда смотрели — как его разрешил единственный резолвер. */
  readonly path: string
  /** Как получить: сборка и переменная переопределения пути. */
  readonly howToGet: string
  /** Переменная окружения, которая на машине без сборки делает отсутствие exe пропуском. */
  readonly skipEnv: string
}

/** Падающий тест файла: красное с объяснением, по одному на причину. */
const registerRefusal = (aTitle: string, aMessage: string): void => {
  test(aTitle, () => {
    throw new Error(aMessage)
  })
}

/**
 * Идти ли замкам файла aFile, которым нужен aExe. Зовётся на верхнем уровне файла теста.
 *   * exe есть — true;
 *   * exe нет, выключателя нет — false и ОДИН падающий тест в файле (красное);
 *   * exe нет, `<skipEnv>=skip` — false и одна строка в stderr (громкий пропуск);
 *   * у выключателя любое другое значение — падающий тест в файле при любом наличии exe.
 */
export const builtExecutableLocksEnabled = (aFile: string, aExe: BuiltExecutable): boolean => {
  const switchValue = process.env[aExe.skipEnv]
  if (switchValue !== undefined && switchValue !== BUILT_EXE_SKIP_VALUE) {
    registerRefusal(
      `${aFile}: неизвестное значение ${aExe.skipEnv}`,
      `${aExe.skipEnv}=${JSON.stringify(switchValue)} — у выключателя одно значение, ` +
        `"${BUILT_EXE_SKIP_VALUE}" (пропуск замков, которым нужен ${aExe.what}, там, где его не собирали); ` +
        `любое другое — ошибка настройки, а не «включено». Убери переменную или поставь ` +
        `${aExe.skipEnv}=${BUILT_EXE_SKIP_VALUE} (GCY-D34, AGENTS.md п. 6b)`,
    )
  }
  const present = existsSync(aExe.path)
  if (present) return true
  if (switchValue === BUILT_EXE_SKIP_VALUE) {
    console.warn(
      `  · ${aFile}: замки, которым нужен ${aExe.what}, ПРОПУЩЕНЫ по ${aExe.skipEnv}=${BUILT_EXE_SKIP_VALUE} — ` +
        `нет ${aExe.path}. ${aExe.howToGet} (GCY-D34)`,
    )
    return false
  }
  if (switchValue === undefined) {
    registerRefusal(
      `${aFile}: ${aExe.what} не найден — замки на нём не идут`,
      `${aExe.what} не найден: ${aExe.path}. Без него замки этого файла нечем проверить, и прогон ` +
        `не имеет права быть зелёным. ${aExe.howToGet}. На машине без сборки — явно: ` +
        `${aExe.skipEnv}=${BUILT_EXE_SKIP_VALUE} (громкий пропуск; GCY-D34, AGENTS.md п. 6b)`,
    )
  }
  return false
}

/** Gnaural.exe, как его находит сервер (gnaural-path.ts). */
export const gnauralExecutable = (): BuiltExecutable => ({
  what: "Gnaural.exe",
  path: resolveGnauralExecutablePath().gnauralExePath,
  howToGet: "Собрать: GnauralCore\\cli\\build_x64.bat (бутстрап без --skip-build), иной путь — GNAURAL_EXE",
  skipEnv: "GNAURAL_EXE_LOCKS",
})

/** Идти ли замкам файла aFile на живом Gnaural.exe (см. builtExecutableLocksEnabled). */
export const gnauralExeLocksEnabled = (aFile: string): boolean =>
  builtExecutableLocksEnabled(aFile, gnauralExecutable())

/**
 * Файл из корпуса владельца (MindWaveCore/uitest/corpus — в git его нет и быть не должно). Нет файла — красное, как и с exe;
 * машина, на которую корпус не едет (мак, CI — LMX-D19), говорит об этом сама: `GNAURAL_CORPUS_LOCKS=skip`. null — пропуск
 * или отказ. Звать на верхнем уровне файла теста.
 */
export const ownerCorpusFile = (aFile: string, aPath: string): string | null =>
  builtExecutableLocksEnabled(aFile, {
    what: "файл корпуса владельца",
    path: aPath,
    howToGet: "Корпус не в git: он есть на машине владельца и на стенде, куда его доставили",
    skipEnv: "GNAURAL_CORPUS_LOCKS",
  }) ? aPath : null

/**
 * Фикстура, которая лежит в git. Её нет — путь устарел после переезда или файл потерян: отказ при
 * загрузке файла теста, а не пропуск. Возвращает тот же путь.
 */
export const requireTrackedFixture = (aPath: string): string => {
  if (!existsSync(aPath)) {
    throw new Error(
      `фикстура из git не найдена: ${aPath}. Её не «не собрали» — путь устарел (переезд?) или файл ` +
        "потерян; без неё замок проверял бы пустоту — это отказ, а не пропуск (GCY-D34)",
    )
  }
  return aPath
}

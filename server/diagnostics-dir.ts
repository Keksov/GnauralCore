// GCY3.5 (план gnauralcity, GCY-D26): КАТАЛОГ ДИАГНОСТИЧЕСКИХ ЛОГОВ — ПАРАМЕТР ХОСТА.
//
// Три лога компонента — журнальный след `ui-diag.log` (ui-diag-log.ts), `fs-browser.log`
// (fs-browser-log.ts) и `undo-log-perf.log` (undo-log-perf-log.ts) — до переезда в GnauralCore писали в
// `join(import.meta.dir, "var")`, то есть в `MindWaveCore/server/var`. Здесь `import.meta.dir` —
// `GnauralCore/server`, и тот же приём молча увёл бы логи в чужой каталог: читатели следа (uitest,
// `uiDiagTrail` в `MindWaveCore/uitest/src/sandbox.ts`) смотрели бы в прежний файл, замерший, и проверки,
// построенные на следе, проходили бы сами собой. Поэтому модуль путей от `import.meta.dir` не строит:
// каталог задаёт хост при старте, ДО первого запроса — MindWave передаёт свой `server/var`.
//
// Отдельным параметром, а не `var/` каталога рантайма: песочница uitest подменяет каталог рантайма
// (`MW_RUNTIME_DIR`), а след обязан остаться там, где его ждут читатели. Пошёл бы за рантаймом —
// песочница писала бы его в свой каталог, и читатели молча потеряли бы трассу (GCY-D26).
//
// НЕ ЗАДАН — ГРОМКИЙ ОТКАЗ, А НЕ УМОЛЧАНИЕ. Запись в лог без заданного каталога бросает исключение с
// объяснением в момент вызова (синхронно, до цепочки записи, которая глотает ошибки ввода-вывода).
// Любое умолчание было бы тем самым тихим уходом: «от import.meta.dir» — лог в чужом репо, «никуда» —
// пропавший след. Хост, забывший настройку, узнаёт об этом на первой же записи: у MindWave это
// отказ ручки `POST /api/ui-diag` (исключение уходит в Bun.serve — 500), и песочница uitest на старте
// (`proveWired`) не поднимается.
//
// Сами логи по-прежнему чистая инструментовка: ошибки ввода-вывода (нет прав, диск) глотаются, как и
// раньше, — громким сделан только отсутствующий параметр, то есть ошибка программиста, а не среды.
import { mkdir } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"

interface DiagnosticsDirState {
  readonly dir: string
  /** Однократное создание каталога, как прежде при загрузке модуля: сбой глотается (логи — инструментовка). */
  readonly ready: Promise<unknown>
}

let state: DiagnosticsDirState | null = null

/** Задать каталог диагностических логов модуля. Хост зовёт один раз при старте (у MindWave — server.ts,
 *  свой `server/var`); повторный вызов переставляет каталог (последний выигрывает). Путь — абсолютный. */
export const configureDiagnosticsDir = (aDir: string): void => {
  const dir = aDir.trim()
  if (dir === "" || !isAbsolute(dir)) {
    throw new Error(`configureDiagnosticsDir: нужен абсолютный путь каталога диагностики, получено ${JSON.stringify(aDir)} (GCY-D26)`)
  }
  const resolved = resolve(dir)
  state = { dir: resolved, ready: mkdir(resolved, { recursive: true }).catch(() => undefined) }
}

/** Куда писать лог `aFileName`: путь и обещание готового каталога. Не задан каталог — исключение. */
export const diagnosticsLogTarget = (aFileName: string): { readonly path: string; readonly ready: Promise<unknown> } => {
  if (state === null) {
    throw new Error(
      `GnauralCore/server: каталог диагностики не задан — лог ${aFileName} писать некуда. Хост обязан ` +
        "вызвать configureDiagnosticsDir(<абсолютный путь>) при старте, до первого запроса (GCY-D26); " +
        "умолчания нет намеренно: любое увело бы след молча.",
    )
  }
  return { path: join(state.dir, aFileName), ready: state.ready }
}

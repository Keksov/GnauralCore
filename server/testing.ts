// gnauralcity GCY4.1 (GCY-D14): ТОЧКА ВХОДА `testing` серверного пакета — `@gnauralcore/server/testing`.
// Только для ТЕСТОВ хостов: их замки строятся на частях модуля, которых в публичном API нет и быть не
// должно — ws-часть модуля без всего модуля (стенд каркаса с ws-частью: T-69, T-86, разрез ws), поддельный
// движок, выключатели замков на собранных exe, правило имени папки проекта (сцепка с uitest). До GCY4.1
// тесты MindWave брали эти файлы глубокими путями; теперь связь объявлена здесь и видна замку контракта
// (GCY4.2): продакшен-код хоста или модуля этот вход не импортирует никогда.
//
// Список — ровно то, чем пользуются тесты хостов; новое имя сюда — только под новый замок хоста.

// Сессия движка — стенды ws-диспетчера (`audio-start-cancel`, `ui-ws-dispatch`).
export { createGnauralSession, type GnauralSession } from './gnaural-session'
// ws-часть модуля и её заявка — стенды каркаса и корпус гардов (`browser-message-guards`).
export { createGnauralWsHandler, createTransportCommandHub, isGnauralWsMessage } from './server-ws'
// Поддельный движок — замки, которым настоящий звук не нужен (`replay-temp-cleanup`).
export { makeHarness, restoreInstalledEngine, type Harness } from './gnaural-fake-engine'
// Собранный Gnaural.exe: путь и выключатель его замков (`new-project-defaults`).
export { resolveGnauralExecutablePath } from './gnaural-path'
export { gnauralExeLocksEnabled } from './gnaural-exe-locks'
// То же у воркера спектра (`installed-package` Gnauralcity).
export { resolveSpectrogramWorkerExe } from './spectrogram-bridge'
export { spectrogramWorkerLocksEnabled } from './spectrogram-worker-locks'
export { fallbackDurationArgs, fallbackDurationDiscriminator } from './gnaural-fallback-duration'
// Файл настроек компонента и его отказ — замки переноса настроек хоста (`gnaural-settings-migration`,
// `new-project-defaults`): имя файла, который перенос создаёт, и гард ошибки битого файла. Продакшен-коду
// хоста они не нужны — он только создаёт хранилище (`createGnauralSettingsStore` из основного входа).
export { GNAURAL_SETTINGS_FILE_NAME, isGnauralSettingsError } from './gnaural-settings'
// Папка проекта по пути источника — сцепка с копией правила в uitest (`uitest-project-dir`).
export {
  PROJECT_FILE_NAME,
  createProjectFileData,
  projectDirName,
  projectIdentityKey,
  resolveProjectDir,
  writeProjectFile,
} from './project-store'

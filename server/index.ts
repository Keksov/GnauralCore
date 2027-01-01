// gnauralcity GCY4.1 (GCY-D14): ТОЧКА ВХОДА серверного пакета — `@gnauralcore/server` (`exports` в
// package.json). Список ЯВНЫЙ: ровно то, что берёт продакшен-код хостов (сверено по импортам
// MindWaveCore/server и Gnauralcity/server). До GCY4.1 здесь стояли `export *` десяти файлов — вход
// отдавал всё, что в них лежало, и контракта не было видно. Новое имя сюда — только под нужду
// продакшен-кода хоста; нужды тестов хостов — `testing.ts` (`@gnauralcore/server/testing`). Код самого
// GnauralCore этот файл не импортирует: внутри компонента — относительные пути к своим файлам.

// Монтирование модуля и его публичный API (GCY-D25): хост зовёт createGnauralServerModule, монтирует
// результат в каркас HostKitCore и пользуется `api` (транспорт, статус, события расписания и команд).
export {
  createGnauralServerModule,
  type GnauralServerApi,
  type GnauralServerHost,
  type GnauralServerModule,
  type GnauralTransportCommand,
} from './server-module'
// Хранилище настроек компонента (GCY-D24): MindWave создаёт его сам — после однократного переноса
// настроек из своей базы журнала — и отдаёт модулю параметром `settings`.
export { createGnauralSettingsStore, type GnauralSettings, type GnauralSettingsStore } from './gnaural-settings'
// Правило формы умолчаний нового проекта: хост отдаёт его хранилищу настроек
// (`createGnauralSettingsStore({ checkNewProjectDefaults })`) и проверяет им перенос из своей старой базы.
export { checkNewProjectDefaults, type NewProjectDefaults } from './noname-template'
// Папка данных пользователя (GCY-D27): хост установленного пакета держит в ней же настройки и логи (GRL-D8).
export { defaultUserDataRoot } from './project-store'


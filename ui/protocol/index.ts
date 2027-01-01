// gnauralcity GCY3.1 (GCY-D23): ПРОТОКОЛ GnauralCore — точка входа `protocol` (`exports` в
// ui/package.json). До GCY3.1 всё это лежало в общем `SharedPasCore/ts/protocol.ts` (+ его
// `spectrogram-protocol.ts`) и приходило через алиас `@protocol`; разрез по владельцам перенёс сюда то,
// чем владеет аудио-модуль: аудио (ws-команды и события, расписание), редактор, проекты, журнал
// правок, файловый браузер и спектрограмму (`spectrogram.ts` — тот файл целиком, sha256 сверен).
//
// Объединения `BrowserMessage`/`ServerEvent` и их гард собирает хост из частей модулей (MindWave —
// `MindWaveCore/server/protocol.ts`); части GnauralCore — `AudioBrowserMessage`/`AudioServerEvent`
// с гардом `isValidAudioBrowserMessage` и `SpectrogramClientMessage`/`SpectrogramServerMessage`.
//
// Кто как импортирует: код GnauralCore/ui — относительным путём к этому каталогу (его разрешают и
// Vite, и vue-tsc, и `bun test` — бывший алиас `bun test` не разрешал); сервер GnauralCore — через
// `GnauralCore/server/protocol.ts`; хосты и другие модули — с GCY4.1 по имени пакета,
// `@gnauralcore/ui/protocol` (и браузер, и сервер, GCY-D14). GnauralCore не импортирует ни другие
// модули, ни хосты.
export * from './audio'
export * from './schedule'
export * from './editor'
export * from './projects'
export * from './undo-log'
export * from './fs-browser'
export * from './spectrogram'
export * from './diagnostics'
export * from './ui-profiles'

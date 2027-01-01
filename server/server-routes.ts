// HTTP-РУЧКИ АУДИО-КОМПОНЕНТА (GCY-D25): `/api/audio/*`, `/api/project-settings`, `/api/new-project-defaults`,
// `/api/analysis-memory`, `/api/projects*`, `/api/ui-profiles*`, `/api/ui-diag`. Здесь — только сборка таблицы (GAF2.2); сами ручки
// — по темам в `routes/`, общие проверки запроса — `routes/route-kit.ts` и `route-files.ts`, сбой хранилища в ответ —
// `routes/route-errors.ts`. Ответы каждой ручки стережёт `server-routes.test.ts`.
//
// «Не моя ручка» — `null`: хвост `404 «API route not found»` стоит у каркаса (HostKitCore/server/start.ts)
// после ВСЕХ модулей, иначе он съел бы ручки хоста, стоящие рядом. `/api/fs/info` и loopback-охранник
// ручек с байтами файлов — в `fetch` модуля (`server-module.ts`). Без побочных эффектов при импорте.
import { createAudioRoutes, type AudioRoutesDeps } from "./routes/audio"
import { createDiagnosticsRoutes, type DiagnosticsRoutesDeps } from "./routes/diagnostics"
import { createEditorRoutes, type EditorRoutesDeps } from "./routes/editor"
import { createProjectRoutes, type ProjectRoutesDeps } from "./routes/projects"
import { createRouteHandler } from "./routes/route-kit"
import { createSettingsRoutes, type SettingsRoutesDeps } from "./routes/settings"
import { createUiProfileRoutes, type UiProfileRoutesDeps } from "./routes/ui-profiles"
import { createUndoLogRoutes, type UndoLogRoutesDeps } from "./routes/undo-log"

/** Что ручки получают от модуля: у каждой темы — своё. */
export type GnauralApiHandlerDeps = SettingsRoutesDeps & ProjectRoutesDeps & UndoLogRoutesDeps & AudioRoutesDeps & EditorRoutesDeps & DiagnosticsRoutesDeps & UiProfileRoutesDeps

export const createGnauralApiHandler = (aDeps: GnauralApiHandlerDeps): ((aRequest: Request) => Promise<Response | null>) =>
  createRouteHandler([
    ...createSettingsRoutes(aDeps),
    ...createProjectRoutes(aDeps),
    ...createUndoLogRoutes(aDeps),
    ...createAudioRoutes(aDeps),
    ...createEditorRoutes(aDeps),
    ...createDiagnosticsRoutes(aDeps),
    ...createUiProfileRoutes(aDeps),
  ])

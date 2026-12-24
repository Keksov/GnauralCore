// GAF2.2 (gnauralcore-audit-fixes): общее у HTTP-ручек компонента — таблица маршрутов и проверки запроса.
//
// Ручка — функция «запрос → ответ» в файле своей темы (projects.ts, undo-log.ts, audio.ts, editor.ts,
// settings.ts, diagnostics.ts); таблицу собирает `server-routes.ts`. Здесь то, что прежде повторялось в каждой:
// узнать путь и метод, прочитать тело, назвать ошибку словами. Проверки файла из запроса — `route-files.ts`.
//
// Негодный запрос — это `refuse(код, текст)`: исключение с готовым ответом, которое ловит только таблица.
// Поэтому проверку можно вынести в функцию, а обёртка `withErrors` её отказ своим кодом не подменит.
import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { errorResponse, parseJsonBody } from "../../../HostKitCore/server/http"

export interface RouteRequest {
  readonly request: Request
  readonly url: URL
}

export type RouteHandler = (aRoute: RouteRequest) => Promise<Response>
export type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"

/** Строка таблицы. `path` — после `/api/`; последний сегмент `*` — любой, если точного пути в таблице нет. */
export interface Route {
  readonly path: string
  readonly methods: Partial<Readonly<Record<RouteMethod, RouteHandler>>>
}

/** Отказ с готовым ответом. */
class RouteRefusal extends Error {
  constructor(readonly response: Response) {
    super("route refusal")
    this.name = "RouteRefusal"
  }
}

export function refuse(aStatus: number, aMessage: string): never {
  throw new RouteRefusal(errorResponse(aStatus, aMessage))
}

/**
 * Путь запроса в сегменты — ЕДИНСТВЕННЫЙ разбор, по которому модуль узнаёт ручку: его зовут и таблица
 * ниже, и loopback-охранники модуля (`server-module.ts`). Пустые сегменты отброшены, поэтому лишний слэш
 * (`/api/audio/file/`, `//api/audio/file`) ведёт к той же ручке — и обязан вести к тому же охраннику
 * (F-0099, QA-I80, LGT-D2: охранник, сравнивавший строку, пропускал такие написания к байтам файла).
 */
export const requestPathSegments = (aUrl: URL): string[] => aUrl.pathname.split("/").filter(Boolean)

/** Разбор `/api/*` по таблице: ответ — или `null`, «не моя ручка» (дальше — другие модули, хвост каркаса). */
export const createRouteHandler = (aRoutes: readonly Route[]): ((aRequest: Request) => Promise<Response | null>) => {
  const table = new Map<string, Map<string, RouteHandler>>()
  for (const route of aRoutes) {
    if (table.has(route.path)) throw new Error(`Route is declared twice: ${route.path}`)
    table.set(route.path, new Map(Object.entries(route.methods)))
  }

  return async (aRequest) => {
    const url = new URL(aRequest.url)
    const [api, ...path] = requestPathSegments(url)
    if (api !== "api") return null

    const methods = table.get(path.join("/")) ?? table.get([...path.slice(0, -1), "*"].join("/"))
    if (methods === undefined) return null

    const handler = methods.get(aRequest.method)
    if (handler === undefined) return errorResponse(405, "Method not allowed")
    try {
      return await handler({ request: aRequest, url })
    } catch (error) {
      if (error instanceof RouteRefusal) return error.response
      throw error
    }
  }
}

/** Ручка, чьи сбои отвечает `aMap`; отказ `refuse` проходит мимо неё. */
export const withErrors = (aMap: (aError: unknown) => Response, aHandler: RouteHandler): RouteHandler => async (aRoute) => {
  try {
    return await aHandler(aRoute)
  } catch (error) {
    if (error instanceof RouteRefusal) throw error
    return aMap(error)
  }
}

export const errorText = (aError: unknown, aFallback: string): string => (aError instanceof Error ? aError.message : aFallback)

/** Тело запроса со строковыми полями `aKeys`; нет хотя бы одного — 400 `aMessage`. */
export const readStringFields = async <K extends string>(
  aRequest: Request,
  aKeys: readonly K[],
  aMessage: string,
): Promise<Record<string, unknown> & Readonly<Record<K, string>>> => {
  const body = await parseJsonBody(aRequest)
  if (!isRecord(body) || aKeys.some((aKey) => typeof body[aKey] !== "string")) refuse(400, aMessage)
  return body as Record<string, unknown> & Record<K, string>
}

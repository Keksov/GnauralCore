// linux-macos LMX6.4, LMX6.5 (LMX-D17, LMX-D14): ПУТИ ДОКУМЕНТОВ — ЭТО ПУТИ СЕРВЕРА, и правила у них сервера, а не
// браузера: клиент на Windows открывает документы сервера на Linux. Платформу называет `/api/fs/info`.
//
// Хост зовёт `loadServerPlatform` в своём boot-файле и ЖДЁТ ответа до монтирования страницы: ключами путей помечены
// вкладки, раскладки и ряды журнала, и правило, сменившееся после первого ключа, разорвало бы их пополам. Хост, который
// не зовёт, сервер старой сборки, молчащий сервер — правила Windows, как до этого шага.
import { fsBrowserApi } from '../fs-browser-api'

export type ServerPlatform = 'win32' | 'darwin' | 'linux'

/** Сколько ждать ответа до первого кадра: страницу только что отдал тот же сервер. */
const LOAD_TIMEOUT_MS = 5_000

let platform: ServerPlatform = 'win32'

export const serverPlatform = (): ServerPlatform => platform

export function setServerPlatform(aValue: unknown): void {
  platform = aValue === 'darwin' || aValue === 'linux' ? aValue : 'win32'
}

export async function loadServerPlatform(): Promise<void> {
  // Срок — своим таймером: `AbortSignal.timeout` не держит цикл событий (bun test).
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS)
  try {
    setServerPlatform((await fsBrowserApi.fetchInfo(controller.signal)).platform)
  } catch {
    setServerPlatform(null)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Ключ «тот же файл». Windows: разделители и регистр не значат ничего; macOS: не значит регистр; Linux: путь как есть.
 * Тот же смысл, что у `projectIdentityKey` сервера.
 */
export function pathIdentityKey(aPath: string): string {
  if (platform === 'linux') return aPath
  return (platform === 'win32' ? aPath.replace(/\//g, '\\') : aPath).toLowerCase()
}

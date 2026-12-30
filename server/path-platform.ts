// Правила путей той ОС, которой путь принадлежит (план linux-macos, LMX-D14 и LMX-D17). Сервер разбирает пути своей
// машины, поэтому умолчание — её платформа; параметром платформа приходит, чтобы замки всех трёх форм шли под Windows.
import { posix, win32 } from "node:path"

export interface PathPlatform {
  readonly windows: boolean
  /** path.win32 или path.posix — разбор и склейка по правилам этой ОС, а не той, где идёт код. */
  readonly path: typeof posix
  /** Один ли файл «A» и «a» — по умолчанию ФС этой ОС: Windows и macOS — да, Linux — нет (LMX-D14). */
  readonly foldsCase: boolean
  /** В чём считается предел длины имени: на Linux 255 байт UTF-8 (кириллица — вдвое короче), на Windows и macOS — знаки. */
  readonly nameLengthInBytes: boolean
}

export const pathPlatformOf = (aPlatform: string): PathPlatform => ({
  windows: aPlatform === "win32",
  path: aPlatform === "win32" ? win32 : posix,
  foldsCase: aPlatform === "win32" || aPlatform === "darwin",
  nameLengthInBytes: aPlatform === "linux",
})

export const HOST_PATHS: PathPlatform = pathPlatformOf(process.platform)

/** Ключ «тот же файл» для пути, уже приведённого к абсолютному. */
export const pathCaseKey = (aPath: string, aPaths: PathPlatform = HOST_PATHS): string => aPaths.foldsCase ? aPath.toLowerCase() : aPath

// QF9 (замечание 2 критика, review-f0074-f0075.md) — ОТКАЗ ОТКРЫТИЯ ПРОЕКТА ФАЙЛА ОБЯЗАН БЫТЬ ВИДИМЫМ.
//
// Проект файла (`openProjectForFile`, use-project.ts) — это место, куда уходят история правок
// (журнал) и вид (секции). Если он не открылся, `openProjectForFile` кэширует «проекта нет», и до
// переоткрытия файла КАЖДАЯ запись журнала и секций выбрасывается без единого запроса — то есть и
// без тоста. Раньше об этом не говорил никто: `projectOpenError` не читал ни один компонент.
//
// Здесь — только канал «открытие не удалось» (без Vue и Quasar): use-project сообщает, слой UI
// (request-failure-notice.ts, `installProjectOpenFailureNotice`) показывает ОДНО сообщение на
// неудачное открытие — а не по сообщению на каждую выброшенную запись. Отдельным модулем, а не внутри
// use-project, — чтобы слою UI не тянуть за собой очередь журнала, а замку — подменять его целиком.
import type { ProjectApiFailure } from '../project-api'

export interface ProjectOpenFailure {
  /** Путь файла, чей проект не открылся. */
  readonly path: string
  /** Вид отказа (`describeProjectApiFailure`) — по нему показчик называет причину словами. */
  readonly failure: ProjectApiFailure
}

type ProjectOpenFailureListener = (aFailure: ProjectOpenFailure) => void

const listeners = new Set<ProjectOpenFailureListener>()

export function onProjectOpenFailure(aListener: ProjectOpenFailureListener): () => void {
  listeners.add(aListener)
  return () => listeners.delete(aListener)
}

export function reportProjectOpenFailure(aFailure: ProjectOpenFailure): void {
  for (const listener of listeners) {
    try {
      listener(aFailure)
    } catch (error) {
      console.warn('[project-open-failure] слушатель отказа сам упал:', error)
    }
  }
}

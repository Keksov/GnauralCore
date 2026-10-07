// QF9 (замечание 2 критика, review-f0074-f0075.md) — ОТКАЗ ОТКРЫТИЯ ПРОЕКТА ФАЙЛА ОБЯЗАН БЫТЬ ВИДИМЫМ.
//
// Проект файла (`openProjectForFile`, use-project.ts) — это место, куда уходят история правок
// (журнал) и вид (секции). Если он не открылся, `openProjectForFile` кэширует «проекта нет», и до
// переоткрытия файла КАЖДАЯ запись журнала и секций выбрасывается без единого запроса — то есть и
// без тоста. Раньше об этом не говорил никто: `projectOpenError` не читал ни один компонент.
//
// QF13 (F-0085): так — только при отказе НЕ «занят». «Занят» (держатель файла в папке проектов)
// открытие повторяет само по правилу QF1: сообщение тогда говорит «повторяю» (`retrying`) и снимается,
// когда проект открылся или открытие сменили (`reportProjectOpenNoticeWithdrawn`); изменения вида,
// пришедшие за это время, ждут открытия (use-project.ts, `CurrentOpen.waiting`), а не выбрасываются.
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
  /**
   * QF13 (F-0085): отказ «занят» (держатель файла проекта), и открытие повторяется само по правилу QF1 —
   * сообщение говорит «повторяю» и снимется, когда проект откроется (`reportProjectOpenNoticeWithdrawn`).
   */
  readonly retrying?: boolean
}

/** QF13 (F-0085): сообщение об отказе открытия проекта этого файла больше не правда — проект открылся
 *  (или открытие, которое повторялось, сменили другим файлом либо закрыли: такое открытие молчит, QF9). */
export interface ProjectOpenNoticeWithdrawal {
  readonly path: string
}

type ProjectOpenFailureListener = (aFailure: ProjectOpenFailure) => void
type ProjectOpenWithdrawalListener = (aWithdrawal: ProjectOpenNoticeWithdrawal) => void

const listeners = new Set<ProjectOpenFailureListener>()
const withdrawalListeners = new Set<ProjectOpenWithdrawalListener>()

export function onProjectOpenFailure(aListener: ProjectOpenFailureListener): () => void {
  listeners.add(aListener)
  return () => listeners.delete(aListener)
}

export function onProjectOpenNoticeWithdrawn(aListener: ProjectOpenWithdrawalListener): () => void {
  withdrawalListeners.add(aListener)
  return () => withdrawalListeners.delete(aListener)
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

export function reportProjectOpenNoticeWithdrawn(aWithdrawal: ProjectOpenNoticeWithdrawal): void {
  for (const listener of withdrawalListeners) {
    try {
      listener(aWithdrawal)
    } catch (error) {
      console.warn('[project-open-failure] слушатель снятия сообщения сам упал:', error)
    }
  }
}

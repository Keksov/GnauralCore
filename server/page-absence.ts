// F-0186: звук не играет, когда последнюю страницу закрыли. «Выход» останавливает сервер сам, а закрытая крестиком вкладка
// оставляла движок играть без единого окна, в котором его можно остановить.
//
// Уход — это СЛОВО СТРАНИЦЫ (`audio_page_closing`), а не разрыв сокета. Вкладку может выгрузить и сам браузер (Chrome
// «Экономия памяти», сбой вкладки); сеанс, который слушают часами, от этого прерываться не должен, а код закрытия сокета у
// выгрузки тот же, что у закрытия, — 1001 (замер 2026-12-31). Слово относится к своему сокету: закрытое окно
// отсоединённой панели ничего не говорит о главной странице. Любое следующее сообщение того же сокета слово снимает:
// `beforeunload` приходит и тогда, когда человек в ответ на вопрос браузера остался на странице.
//
// Срок — на возвращение: перезагрузка страницы прощается так же. Он считается терпеливыми часами (LAD-D1): пока
// процессора нет ни у кого, страница и не могла бы открыться.
import { createNoIdleProbe } from "../../HostKitCore/server/cpu-idle-watch"
import { startProcessDeadline } from "../../HostKitCore/server/process-deadline"

/** Сколько ждать возвращения страницы; предложено владельцу и принято им 2026-12-31. */
export const PAGE_ABSENCE_MS = 30_000

/** Завести срок; возвращает снятие. */
export type StartAbsenceClock = (aOnExpired: () => void) => () => void

const startAbsenceClock: StartAbsenceClock = (aOnExpired) =>
  startProcessDeadline({ pid: null, timeoutMs: PAGE_ABSENCE_MS, starved: createNoIdleProbe(), onExpired: aOnExpired })

export interface PageAbsenceWatch<TSocket> {
  readonly opened: (aSocket: TSocket) => void
  /** Страница сказала, что закрывается. */
  readonly closing: (aSocket: TSocket) => void
  /** Любое другое сообщение страницы: она никуда не ушла. */
  readonly spoke: (aSocket: TSocket) => void
  readonly closed: (aSocket: TSocket) => void
}

/** `aOnAbsent` — все страницы закрыты, последняя — людьми, и за срок не открылась ни одна. */
export const createPageAbsenceWatch = <TSocket>(
  aOnAbsent: () => void,
  aStartClock: StartAbsenceClock = startAbsenceClock,
): PageAbsenceWatch<TSocket> => {
  const pages = new Set<TSocket>()
  const leaving = new Set<TSocket>()
  let cancelClock: (() => void) | null = null

  return {
    opened: (aSocket) => {
      pages.add(aSocket)
      cancelClock?.()
      cancelClock = null
    },
    closing: (aSocket) => {
      leaving.add(aSocket)
    },
    spoke: (aSocket) => {
      leaving.delete(aSocket)
    },
    closed: (aSocket) => {
      const saidGoodbye = leaving.delete(aSocket)
      if (!pages.delete(aSocket) || pages.size > 0 || !saidGoodbye) return
      cancelClock = aStartClock(() => {
        cancelClock = null
        aOnAbsent()
      })
    },
  }
}

// F-0186: страница сама говорит серверу, что закрывается; по одному разрыву сокета сервер звук не останавливает.
import { describe, expect, test } from 'bun:test'

import { isValidAudioBrowserMessage, type AudioBrowserMessage } from './protocol'
import { announcePageClosing } from './ws-routes'

describe('F-0186: прощание страницы', () => {
  test('до события — молчание; и beforeunload, и pagehide дают по слову, которое сервер принимает', () => {
    const page = new EventTarget()
    const sent: AudioBrowserMessage[] = []
    announcePageClosing(page, (aMessage) => sent.push(aMessage))
    expect(sent).toEqual([])
    for (const [index, type] of ['beforeunload', 'pagehide'].entries()) {
      page.dispatchEvent(new Event(type))
      expect(sent.length).toBe(index + 1)
      expect(isValidAudioBrowserMessage(sent[index])).toBe(true)
      expect(sent[index]?.type).toBe('audio_page_closing')
    }
  })
})

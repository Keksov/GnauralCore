// ЗАМОК score-levels-wait SLW1.6 (SLW-D13, D15, D18; F-0144) — СОСТОЯНИЕ ЗАВИСШИХ РЕНДЕРОВ, ЕДИНЫЙ ДИАЛОГ, МЕСТА ПОКАЗА.
//
// Настоящие модули: render-stall-state.ts (состояние, управление диалогом, вид, текст диагностики, место показа
// потребителя) и use-spectrogram.ts (код и ключ `spectrogram:error`) — на фальшивом вебсокете, как srd-cancel-open.test.ts.
// Подставлены только зависимости плагина: показ диалога (счётчик показов и снятий), отправка команды, окно, активный
// файл. Отрисовку самого диалога (persistent, кнопки, щелчки) держит render-stall-dialog.test.ts.
import { afterEach, describe, expect, test } from 'bun:test'
import { createApp, effectScope, ref } from 'vue'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { GNAURAL_WS_KEY } from '../plugin'
import type { RenderStallDiagnostics, RenderStatusEvent, SpectrogramClientMessage, SpectrogramServerMessage } from '../protocol'
import { RENDER_STOPPED_CODE } from '../protocol/audio'
import {
  applyRenderStatus,
  installRenderStallDialog,
  isPanelWindowHash,
  NO_RENDER_FAILURE,
  openRenderStallDialog,
  renderStallClose,
  renderStallDialogHidden,
  renderStallDialogShown,
  renderStallDiagnosticsText,
  renderStallFor,
  renderStallRedrawAll,
  renderStallRestartAll,
  renderStallRows,
  renderStallRowText,
  renderStallStopAll,
  renderStallView,
  resetRenderStall,
  resetRenderStallForTests,
  useRenderStallPlace,
  type RenderFailure,
  type RenderStallCommand,
} from './render-stall-state'
import { useSpectrogram, type UseSpectrogram } from './use-spectrogram'

type Translate = (aKey: string, aParams?: Record<string, unknown>) => string
function makeTranslate(aLocale: 'ru' | 'en'): Translate {
  const i18n = createI18n({ locale: aLocale, legacy: false, missingWarn: false, fallbackWarn: false, messages: { en, ru } as Record<string, any> })
  const g = i18n.global as unknown as { t: Translate }
  return (aKey, aParams) => (aParams === undefined ? g.t(aKey) : g.t(aKey, aParams))
}
const T = { ru: makeTranslate('ru'), en: makeTranslate('en') }

const FILE = 'C:\\slw16\\Forest.gnaural'

function stall(aKey: string, aOver: Partial<RenderStallDiagnostics> = {}): RenderStatusEvent {
  return {
    type: 'render_status', state: 'retrying', key: aKey, filePath: FILE, set: 'mix', kind: 'full', rangeSec: null,
    stage: 'synth', what: 'voice #25 id=25 24Nature.wav', attempt: 1, stalledSec: 12.4, elapsedSec: 41.6,
    pid: 4242, serial: 12345, done: 1000, total: 4000, atMs: 1, ...aOver,
  }
}
const stopped = (aKey: string, aOver: Partial<RenderStallDiagnostics> = {}): RenderStatusEvent =>
  ({ ...stall(aKey, aOver), state: 'stopped' }) as RenderStatusEvent
const cleared = (aKeys: readonly string[], aRedraw = false, aFile = FILE): RenderStatusEvent =>
  ({ type: 'render_status', state: 'cleared', filePath: aFile, keys: aKeys, redraw: aRedraw })

function makeDeps(aOptions: { panel?: boolean; active?: string | null } = {}) {
  const sent: RenderStallCommand[] = []
  let shows = 0
  let hides = 0
  installRenderStallDialog({
    isPanelWindow: () => aOptions.panel === true,
    show: () => {
      shows += 1
      return () => { hides += 1 }
    },
    send: (aCommand) => { sent.push(aCommand) },
    activeFilePath: () => (aOptions.active === undefined ? FILE : aOptions.active),
  })
  return { sent, shows: () => shows, hides: () => hides }
}

afterEach(() => {
  resetRenderStallForTests()
})

describe('SLW-D15: состояние и единый диалог', () => {
  test('retrying двух ключей — один диалог, две строки со всеми четырьмя группами диагностики', () => {
    const d = makeDeps()
    applyRenderStatus(stall('k1'))
    applyRenderStatus(stall('k2', { kind: 'chunk', set: 'solo:1,2', rangeSec: [120, 180], pid: 777 }))
    expect(d.shows()).toBe(1)
    expect(renderStallDialogShown()).toBe(true)
    expect(renderStallRows().map((aRow) => aRow.key)).toEqual(['k1', 'k2'])
    const second = renderStallRowText(renderStallRows()[1]!, T.ru)
    expect(second.what).toBe('Forest.gnaural — кусок 120.0–180.0\u00a0с, голоса 1,2')
    expect(second.where).toBe('Где: synth — voice #25 id=25 24Nature.wav')
    expect(second.progress).toBe('Попытка 1; без движения 12\u00a0с; с начала 42\u00a0с')
    expect(second.tech).toBe('PID 777 · serial 12345 · кадров 1000 / 4000')
    expect(renderStallRowText(renderStallRows()[0]!, T.en).what).toBe('Forest.gnaural — full render, mix')
  })

  test('повторный retrying того же ключа обновляет строку, а не добавляет', () => {
    makeDeps()
    applyRenderStatus(stall('k1'))
    applyRenderStatus(stall('k1', { attempt: 2, pid: 5151 }))
    expect(renderStallRows()).toHaveLength(1)
    expect(renderStallRows()[0]!.attempt).toBe(2)
    expect(renderStallRows()[0]!.pid).toBe(5151)
  })

  test('cleared убирает строку; строк не осталось — диалог закрыт', () => {
    const d = makeDeps()
    applyRenderStatus(stall('k1'))
    applyRenderStatus(stall('k2'))
    applyRenderStatus(cleared(['k1']))
    expect(renderStallRows().map((aRow) => aRow.key)).toEqual(['k2'])
    expect(d.hides()).toBe(0)
    applyRenderStatus(cleared(['k2']))
    expect(renderStallRows()).toHaveLength(0)
    expect(d.hides()).toBe(1)
    expect(renderStallDialogShown()).toBe(false)
  })

  test('вид: при retrying — «Остановить всё» и «Перерисовать всё», «Закрыть» нет, не закрывается; одни stopped — «Запустить снова», «Перерисовать всё», «Закрыть»', () => {
    expect(renderStallView([])).toMatchObject({ mode: 'none' })
    makeDeps()
    applyRenderStatus(stall('k1'))
    applyRenderStatus(stopped('k2'))
    expect(renderStallView(renderStallRows())).toEqual({ mode: 'retrying', count: 2, persistent: true, stopAll: true, restartAll: false, redrawAll: true, close: false })
    applyRenderStatus(stopped('k1'))
    expect(renderStallView(renderStallRows())).toEqual({ mode: 'stopped', count: 2, persistent: false, stopAll: false, restartAll: true, redrawAll: true, close: true })
  })

  test('«Остановить всё» — одна команда render_stop_all; «Запустить снова» — render_restart_all; «Перерисовать всё» — render_redraw с путём активного файла', () => {
    const d = makeDeps({ active: 'C:\\slw16\\Active.gnaural' })
    applyRenderStatus(stall('k1'))
    renderStallStopAll()
    expect(d.sent).toEqual([{ type: 'render_stop_all' }])
    renderStallRestartAll()
    expect(renderStallRedrawAll()).toBe(true)
    expect(d.sent).toEqual([
      { type: 'render_stop_all' },
      { type: 'render_restart_all' },
      { type: 'render_redraw', filePath: 'C:\\slw16\\Active.gnaural' },
    ])
  })

  test('«Перерисовать всё» без активного файла — команды нет', () => {
    const d = makeDeps({ active: null })
    applyRenderStatus(stall('k1'))
    expect(renderStallRedrawAll()).toBe(false)
    expect(d.sent).toEqual([])
  })

  test('при retrying «Закрыть» не действует; при одних stopped — диалог убран, команды нет, отметки (строки) остаются', () => {
    const d = makeDeps()
    applyRenderStatus(stall('k1'))
    renderStallClose()
    expect(renderStallDialogShown()).toBe(true)
    applyRenderStatus(stopped('k1'))
    renderStallClose()
    expect(renderStallDialogShown()).toBe(false)
    expect(d.hides()).toBe(1)
    expect(d.sent).toEqual([])
    expect(renderStallRows()).toHaveLength(1)
  })

  test('после «Закрыть» новые stopped диалог не открывают; новое зависание — открывает; надпись «остановлено» — открывает', () => {
    const d = makeDeps()
    applyRenderStatus(stall('k1'))
    applyRenderStatus(stopped('k1'))
    renderStallClose()
    applyRenderStatus(stopped('k2'))
    expect(d.shows()).toBe(1)
    openRenderStallDialog()
    expect(d.shows()).toBe(2)
    renderStallClose()
    applyRenderStatus(stall('k3'))
    expect(d.shows()).toBe(3)
  })

  test('Esc / щелчок мимо у одних остановленных (диалог ушёл сам) — как «Закрыть»: сам не открывается', () => {
    const d = makeDeps()
    applyRenderStatus(stall('k1'))
    applyRenderStatus(stopped('k1'))
    renderStallDialogHidden()
    expect(renderStallDialogShown()).toBe(false)
    applyRenderStatus(stopped('k1', { attempt: 3 }))
    expect(d.shows()).toBe(1)
  })

  test('окно панели (#/panel/<id>, panelHostRoute) диалог не ставит', () => {
    expect(isPanelWindowHash('#/panel/tracks')).toBe(true)
    expect(isPanelWindowHash('#/audio')).toBe(false)
    expect(isPanelWindowHash('')).toBe(false)
    const d = makeDeps({ panel: true })
    applyRenderStatus(stall('k1'))
    openRenderStallDialog()
    expect(d.shows()).toBe(0)
    expect(renderStallRows()).toHaveLength(1)
  })

  test('до установки плагином состояние копится; установка открывает диалог по уже пришедшему снимку', () => {
    applyRenderStatus(stall('k1'))
    expect(renderStallDialogShown()).toBe(false)
    const d = makeDeps()
    expect(d.shows()).toBe(1)
  })

  test('новое подключение — строки прежнего сокета сброшены, диалог закрыт', () => {
    const d = makeDeps()
    applyRenderStatus(stall('k1'))
    resetRenderStall()
    expect(renderStallRows()).toHaveLength(0)
    expect(d.hides()).toBe(1)
  })

  test('«Скопировать»: вся диагностика текстом — полный путь, четыре группы, ключ (ru и en)', () => {
    makeDeps()
    applyRenderStatus(stall('k1'))
    applyRenderStatus(stopped('k2', { kind: 'export', pid: null, serial: null, done: null, total: null }))
    const ru = renderStallDiagnosticsText(renderStallRows(), T.ru)
    expect(ru).toContain(FILE)
    expect(ru).toContain('Forest.gnaural — полный рендер, микс — завис, повтор идёт')
    expect(ru).toContain('Forest.gnaural — экспорт, микс — остановлено')
    expect(ru).toContain('PID — · serial — · кадров — / —')
    expect(ru).toContain('key=k1')
    expect(ru).toContain('key=k2')
    expect(renderStallDiagnosticsText(renderStallRows(), T.en)).toContain('Where: synth — voice #25 id=25 24Nature.wav')
  })
})

describe('SLW-D13/D15: место показа потребителя', () => {
  function makePlace(aFailure: { value: RenderFailure }, aOptions: { solo?: readonly number[] | null; loading?: boolean; file?: string } = {}) {
    let reopens = 0
    const scope = effectScope()
    const place = scope.run(() => useRenderStallPlace({
      filePath: () => aOptions.file ?? FILE,
      soloVoiceIds: () => aOptions.solo ?? null,
      failure: () => aFailure.value,
      loading: () => aOptions.loading === true,
      reopen: () => { reopens += 1 },
    }))!
    return { place, scope, reopens: () => reopens }
  }

  test('отказ render-stopped — «остановлено»; щелчок открывает диалог', () => {
    const d = makeDeps()
    applyRenderStatus(stopped('k1'))
    const p = makePlace({ value: { code: RENDER_STOPPED_CODE, key: 'k1' } })
    expect(p.place.state.value).toBe('stopped')
    expect(d.shows()).toBe(0)
    p.place.open()
    expect(d.shows()).toBe(1)
    expect(T.ru('audio.renderStallPlaceStopped')).toBe('Рендер остановлен — открыть')
    expect(T.en('audio.renderStallPlaceStopped')).toBe('Render stopped — open')
    p.scope.stop()
  })

  test('ждёт рендер своего файла и набора, а тот завис — «рендер завис»; чужой набор — ничего; микс узнаёт «mix|…»', () => {
    makeDeps()
    applyRenderStatus(stall('k1', { set: 'solo:2,7' }))
    applyRenderStatus(stall('k2', { set: 'mix|m=3' }))
    const none = { value: NO_RENDER_FAILURE }
    expect(makePlace(none, { solo: [7, 2, 7], loading: true }).place.state.value).toBe('retrying')
    expect(makePlace(none, { solo: [7], loading: true }).place.state.value).toBe(null)
    expect(makePlace(none, { solo: null, loading: true }).place.state.value).toBe('retrying')
    expect(makePlace(none, { solo: null, loading: false }).place.state.value).toBe(null)
    expect(makePlace(none, { solo: null, loading: true, file: 'c:/slw16/forest.gnaural' }).place.state.value).toBe('retrying')
    expect(renderStallFor('C:\\other.gnaural', 'mix')).toBe(null)
  })

  test('cleared своего ключа — одно повторное открытие (не два); чужой ключ — ничего; после снятия области — ничего', () => {
    makeDeps()
    const failure = { value: { code: RENDER_STOPPED_CODE, key: 'k1' } as RenderFailure }
    const p = makePlace(failure)
    applyRenderStatus(cleared(['k9']))
    expect(p.reopens()).toBe(0)
    applyRenderStatus(cleared(['k1', 'k2']))
    expect(p.reopens()).toBe(1)
    p.scope.stop()
    applyRenderStatus(cleared(['k1']))
    expect(p.reopens()).toBe(1)
  })

  test('«Перерисовать всё» своего файла — одно повторное открытие и у здорового; чужой файл — ничего', () => {
    makeDeps()
    const p = makePlace({ value: NO_RENDER_FAILURE })
    applyRenderStatus(cleared([], true, 'C:\\other.gnaural'))
    expect(p.reopens()).toBe(0)
    applyRenderStatus(cleared(['k1'], true, 'c:/slw16/FOREST.gnaural'))
    expect(p.reopens()).toBe(1)
    p.scope.stop()
  })

  test('прочий отказ (без кода) — не «остановлено», и cleared его не переоткрывает', () => {
    makeDeps()
    const p = makePlace({ value: { code: null, key: null } })
    expect(p.place.state.value).toBe(null)
    applyRenderStatus(cleared(['k1']))
    expect(p.reopens()).toBe(0)
    p.scope.stop()
  })
})

describe('SLW-D13: use-spectrogram хранит код и ключ отказа', () => {
  function makeHarness() {
    let handler: ((aMessage: SpectrogramServerMessage) => void) | null = null
    const opens: string[] = []
    const ws = {
      connectionState: { value: 'open' },
      send: () => true,
      sendSpectrogram: (aMessage: SpectrogramClientMessage): boolean => {
        if (aMessage.type === 'spectrogram:open') opens.push(aMessage.requestId)
        return true
      },
      onSpectrogram: (aHandler: (aMessage: SpectrogramServerMessage) => void): (() => void) => {
        handler = aHandler
        return () => { handler = null }
      },
    }
    const app = createApp({})
    app.provide(GNAURAL_WS_KEY, ws as never)
    let spec = null as unknown as UseSpectrogram
    const scope = effectScope()
    scope.run(() => app.runWithContext(() => { spec = useSpectrogram({ refetchDebounceMs: 0, diagLabel: 'slw16', active: ref(true) }) }))
    const reply = (aIndex: number, aReply: Record<string, unknown>): void => {
      handler?.({ requestId: opens[aIndex]!, ...aReply } as SpectrogramServerMessage)
    }
    return { spec, scope, reply, opens }
  }
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
  }
  const params = { filePath: 'C:/slw16/a.gnaural', window: 2048, hop: 512 } as never

  test('spectrogram:error render-stopped — текст как прежде, код и ключ сохранены; следующее открытие их сбрасывает', async () => {
    const h = makeHarness()
    const first = h.spec.open(params).catch((aError: unknown) => aError)
    await settle()
    h.reply(0, { type: 'spectrogram:error', error: 'render stopped by the user', code: RENDER_STOPPED_CODE, key: 'C:/cache/a-mix.wav' })
    expect(await first).toBeInstanceOf(Error)
    expect(h.spec.error.value).toBe('render stopped by the user')
    expect(h.spec.errorFailure.value).toEqual({ code: RENDER_STOPPED_CODE, key: 'C:/cache/a-mix.wav' })
    const second = h.spec.open(params).catch((aError: unknown) => aError)
    await settle()
    expect(h.spec.errorFailure.value).toEqual(NO_RENDER_FAILURE)
    h.reply(1, { type: 'spectrogram:error', error: 'decode failed' })
    await second
    expect(h.spec.errorFailure.value).toEqual({ code: null, key: null })
    h.scope.stop()
  })
})

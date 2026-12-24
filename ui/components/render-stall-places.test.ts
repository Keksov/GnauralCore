// ЗАМОК score-levels-wait SLW1.6 (SLW-D13, D15; решение владельца 2026-12-17 «In the graph's own frame») — МЕСТА ПОКАЗА
// ПОТРЕБИТЕЛЕЙ И ЭКСПОРТ.
//
// Поведение места показа (состояние, щелчок, одно повторное открытие на cleared) держит render-stall-state.test.ts на
// настоящем модуле. Здесь — что каждый потребитель его ПОДКЛЮЧИЛ: опись по исходникам (приём QF9 request-failure-voice:
// комментарии вон, иначе опись читала бы прозу). До SLW1.6 у волн, миникарты и общих стопок места не было вовсе (отказ
// глотал catch), а спектр показывал сырой текст сервера. И экспорт — на настоящем `audioApi` с подменённым fetch: отказ
// «остановлено» несёт код и ключ (до SLW1.6 — только текст), место показа экспорта пишет его словами и открывает диалог,
// а по `cleared` экспорт НЕ повторяется (SLW-D15).
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { AudioApiError, audioApi } from '../audio-api'
import { isRenderStoppedError } from '../composables/solo-levels-store'
import { RENDER_STOPPED_CODE } from '../protocol/audio'

const UI = resolve(import.meta.dir, '..')
const source = (aRel: string): string => readFileSync(resolve(UI, aRel), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//gu, ' ')
  .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')
  .replace(/<!--[\s\S]*?-->/gu, ' ')
const squeeze = (aText: string): string => aText.replace(/\s+/gu, ' ')

describe('SLW1.6: каждый потребитель показывает «рендер завис» / «остановлено» в рамке своего графика', () => {
  const VIEWS: ReadonlyArray<{ readonly file: string; readonly spec: string; readonly reopen: string }> = [
    { file: 'components/SpectrogramView.vue', spec: 'spec', reopen: 'void openForPath(props.filePath, true)' },
    { file: 'components/WaveformView.vue', spec: 'spec', reopen: 'void openForFile(props.filePath, true)' },
    { file: 'components/SpectrogramMinimap.vue', spec: 'spec', reopen: 'void openForPath(props.filePath, true)' },
    { file: 'components/TracksPanel.vue', spec: 'metaSpec', reopen: 'void openMetaAnalysis(panelFilePath.value, true)' },
  ]
  for (const view of VIEWS) {
    test(`${view.file}: место на отказе своего анализа, повторное открытие — тем же путём, что перезагрузка`, () => {
      const text = squeeze(source(view.file))
      expect(text).toContain('useRenderStallPlace({')
      expect(text).toContain(`failure: () => ${view.spec}.errorFailure.value`)
      expect(text).toContain(`reopen: () => { ${view.reopen} }`)
      expect(text).toContain(':data-render-stall-place=')
      expect(text).toContain("t('audio.renderStallPlaceStopped')")
    })
  }

  test('спектр: строка состояния — первой в цепочке (песочные часы рендера иначе закрыли бы её)', () => {
    const text = squeeze(source('components/SpectrogramView.vue'))
    const stallAt = text.indexOf('v-if="stallState !== null"')
    const preparingAt = text.indexOf('v-else-if="isPreparing"')
    expect(stallAt).toBeGreaterThan(-1)
    expect(preparingAt).toBeGreaterThan(stallAt)
    expect(text).not.toContain('v-if="isPreparing"')
  })

  test('общие стопки: текст на месте песочных часов — только пока кадра нет (иначе стопки смонтированы и говорят сами)', () => {
    const text = squeeze(source('components/TracksPanel.vue'))
    expect(text).toContain('const metaStallVisible = computed(() => metaStallState.value !== null && !hasSpectrogramData.value)')
    expect(text.split('v-if="(renderPending || metaStallVisible || metaRefusalText !== null) &&').length - 1).toBe(2)
  })

  test('партитура: «остановлено» строки уровней открывает диалог', () => {
    expect(squeeze(source('components/OverallScoreView.vue'))).toContain("@click=\"notice.kind === 'stopped' && openRenderStallDialog()\"")
  })

  test('экспорт: «остановлено» словами и кнопка диалога; по cleared не повторяется', () => {
    const page = squeeze(source('pages/AudioPage.vue'))
    const start = page.indexOf('async function downloadSelectedAudio(')
    const body = page.slice(start, page.indexOf('function openExportDialog(', start))
    expect(body).toContain('if (isRenderStoppedError(error)) {')
    expect(body).toContain("t('audio.renderStoppedExport')")
    expect(body).toContain('handler: openRenderStallDialog')
    expect(page).not.toContain('onRenderCleared(')
    expect(page).not.toContain('useRenderStallPlace(')
  })

  test('плагин ставит диалог динамическим импортом (юниты импортируют plugin.ts, а bun не грузит .vue)', () => {
    const plugin = squeeze(source('plugin.ts'))
    expect(plugin).toContain("void import('./composables/render-stall-dialog-install')")
    expect(plugin).toContain('aModule.installRenderStallDialogUi({')
    const staticImports = source('plugin.ts').split(/\r?\n/u).filter((aLine) => /^import\b/u.test(aLine) && aLine.includes('render-stall-dialog-install'))
    expect(staticImports).toEqual([])
    expect(plugin).not.toContain('RenderStallDialog.vue')
  })
})

describe('SLW-D13: отказ экспорта несёт код и ключ', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })
  const answer = (aStatus: number, aBody: unknown): void => {
    globalThis.fetch = (async () => new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch
  }

  test('409 render-stopped — AudioApiError с кодом и ключом, «остановлено» узнаётся', async () => {
    answer(409, { error: 'render stopped by the user', code: RENDER_STOPPED_CODE, key: 'C:/cache/export-a.wav' })
    const error = await audioApi.fetchAudioFileBlob('C:\\slw16\\a.gnaural', undefined, { format: 'wav' }).catch((aError: unknown) => aError)
    expect(error).toBeInstanceOf(AudioApiError)
    expect((error as AudioApiError).message).toBe('render stopped by the user')
    expect((error as AudioApiError).code).toBe(RENDER_STOPPED_CODE)
    expect((error as AudioApiError).key).toBe('C:/cache/export-a.wav')
    expect(isRenderStoppedError(error)).toBe(true)
  })

  test('прочий отказ — текст как прежде, без кода: не «остановлено»', async () => {
    answer(500, { error: 'render failed' })
    const error = await audioApi.fetchAudioFileBlob('C:\\slw16\\a.gnaural').catch((aError: unknown) => aError)
    expect((error as Error).message).toBe('render failed')
    expect(isRenderStoppedError(error)).toBe(false)
  })
})

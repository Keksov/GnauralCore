// VSF4.1 (voice-state-followup): цвет голоса считается ОДНИМ местом.
//
// До 2026-08-22 одна и та же реализация жила в трёх копиях — здесь, в TracksPanel.vue и в
// GTrackView.vue (там под именем colorForVoice), с побайтово совпадающими телом, регекспом и
// палитрой. Шапка этого модуля при этом объявляла инвариант словами: «Fallback palette matches
// GTrackView so the panel dots line up with the lane curves». Копии не ломаются вместе — они
// расходятся молча, и тогда точка в панели перестаёт совпадать с кривой дорожки, а сказать об этом
// некому: тесты у каждой копии свои или, как было здесь, никаких.
//
// Поэтому блоков два. Первый закрепляет ПОВЕДЕНИЕ единственной реализации. Второй стережёт саму
// единственность, и он единственный, кто может поймать возврат копии.
import { describe, expect, test } from 'bun:test'
import { Glob } from 'bun'
import { join, resolve } from 'node:path'

import { voiceDotColor, voiceOwnColor, voicePaletteColor } from './gtrack-voice-color'
import type { GTrackVoice } from './gtrack-model'

/** Корень исходников модуля: .../GnauralCore/ui (этот файл лежит в .../GnauralCore/ui/composables). */
const UI_ROOT = resolve(import.meta.dir, '..')

const voice = (color: string | null): GTrackVoice =>
  ({ id: 0, type: 'binaural', typeIndex: 0, description: '', mono: false, color,
     audioFilePath: '', points: [], preparse: false }) as GTrackVoice

/** Палитра, как её видит потребитель: шесть цветов, по индексу голоса, с заворотом. */
const PALETTE = ['#67e8f9', '#fbbf24', '#a3be8c', '#f472b6', '#c084fc', '#f87171']

describe('voiceDotColor (VSF4.1)', () => {
  test('свой цвет голоса возвращается как есть, регистр не трогается', () => {
    expect(voiceDotColor(voice('#AbCdEf'), 0)).toBe('#AbCdEf')
  })

  test('нет цвета — цвет из палитры по индексу, с заворотом', () => {
    for (const [index, expected] of PALETTE.entries()) {
      expect(voiceDotColor(voice(null), index)).toBe(expected)
    }
    expect(voiceDotColor(voice(null), PALETTE.length)).toBe(PALETTE[0]!)
    expect(voiceDotColor(voice(null), PALETTE.length * 3 + 2)).toBe(PALETTE[2]!)
  })

  test('значение не по форме — тоже палитра, а не оно само', () => {
    // Секция voiceState — пользовательский JSON, и до экрана может доехать что угодно.
    for (const bad of ['', 'red', '#abc', '#12345', '#1234567', '#GGGGGG', ' #abcdef']) {
      expect(voiceDotColor(voice(bad), 1)).toBe(PALETTE[1]!)
    }
  })
})

// LCL1.3/LCL1.4 (план lane-color): точка голоса в форме полосы — пикер; «сбросить» пишет цвет палитры по ТЕКУЩЕМУ индексу
// (LCL-D6), новый голос закрепляет цвет палитры по индексу вставки (LCL-D5). Обоим нужны части правила по отдельности.
describe('LCL1.3: свой цвет голоса и цвет палитры по индексу', () => {
  test('voicePaletteColor — тот же цвет, что voiceDotColor дал бы голосу без своего цвета', () => {
    for (let index = 0; index < PALETTE.length * 2 + 1; index += 1) {
      expect(voicePaletteColor(index)).toBe(voiceDotColor(voice(null), index))
    }
  })
  test('voiceOwnColor — свой по форме, иначе null', () => {
    expect(voiceOwnColor('#AbCdEf')).toBe('#AbCdEf')
    for (const bad of [null, undefined, '', 'red', '#abc', '#GGGGGG', 7]) expect(voiceOwnColor(bad)).toBeNull()
  })
})

describe('единственность реализации (VSF-D5)', () => {
  // Ищем два следа: цвет палитры, который больше нигде в проекте не встречается, и hex-регексп
  // цвета голоса. Оба обязаны жить ТОЛЬКО в gtrack-voice-color.ts. Тест красен на коде до VSF4.1
  // (две лишние копии) — иначе он стерёг бы воздух.
  const MARKERS: readonly (readonly [string, string])[] = [
    ['цвет палитры', '#a3be8c'],
    ['hex-регексп цвета голоса', '[0-9a-fA-F]{6}'],
    // LCL-D2: нейтральная полоска многоголосой полосы — константа правила цвета полосы. В кавычках: CSS-цвет `#64748b;`
    // в стилях компонентов — не правило, а оформление текста.
    ['нейтральная полоска полосы (LCL-D2)', "'#64748b'"],
  ]

  test('палитра и hex-правило цвета голоса объявлены ровно один раз', async () => {
    const offenders: string[] = []
    // GCY3.3 (GCY-D34): корень обхода — от этого файла, а не `cwd: 'ui'` от каталога запуска. Прежний
    // запуск из MindWaveCore обходил ЧУЖОЙ ui/ (хоста) и зеленел, ни разу не заглянув в GnauralCore.
    // Предпосылка ниже — обход видел саму реализацию: иначе пустой обход сошёл бы за «копий нет».
    let sawImplementation = false
    for await (const rel of new Glob('**/*.{ts,vue}').scan({ cwd: UI_ROOT })) {
      const path = rel.replace(/\\/gu, '/')
      if (path === 'composables/gtrack-voice-color.ts') sawImplementation = true
      if (path.endsWith('.test.ts') || path === 'composables/gtrack-voice-color.ts') continue
      const text = await Bun.file(join(UI_ROOT, rel)).text()
      for (const [what, marker] of MARKERS) {
        if (text.includes(marker)) offenders.push(`${path}: ${what}`)
      }
    }
    expect(`обход видел composables/gtrack-voice-color.ts: ${sawImplementation}`).toBe(
      'обход видел composables/gtrack-voice-color.ts: true',
    )
    expect(offenders).toEqual([])
  })
})

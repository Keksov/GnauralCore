// PW5.6c / VSF4.1: цвет голоса — свой, если он задан и по форме, иначе из палитры по индексу.
//
// ЕДИНСТВЕННАЯ реализация: её зовут и точки «Списка треков» (use-track-list-snapshot), и точки
// панели дорожек (TracksPanel), и кривые самой дорожки (GTrackView). Поэтому «точка в панели того
// же цвета, что кривая этой дорожки» — свойство кода, а не совпадение, за которым надо следить.
//
// Чем оплачено (VSF4.1, 2026-08-22): до этого дня реализаций было ТРИ, побайтово одинаковых, а
// шапка этого файла объявляла инвариант словами — «Fallback palette matches GTrackView», — то есть
// про две другие копии знала и всё равно их терпела. Копии не ломаются вместе, они расходятся
// молча. Единственность стережёт gtrack-voice-color.test.ts: он ищет по исходникам палитру и
// hex-правило и падает, если они снова объявлены где-то ещё.
//
// Формат цвета решается ЗДЕСЬ и только здесь: сервер, подмешивая voiceState в дамп
// (MindWaveCore/server/project-voice-state.ts), проверяет `color` лишь по типу — до экрана может
// доехать любая строка из секции, и разбираться с ней этому правилу.
import type { GTrackVoice } from './gtrack-model'

const VOICE_FALLBACK_COLORS = ['#67e8f9', '#fbbf24', '#a3be8c', '#f472b6', '#c084fc', '#f87171']
const VOICE_HEX = /^#[0-9a-fA-F]{6}$/

export function voiceDotColor(voice: GTrackVoice, index: number): string {
  return voiceOwnColor(voice.color) ?? voicePaletteColor(index)
}

/** LCL1.3: свой цвет голоса, если он по форме, иначе `null` (до экрана может доехать любая строка секции). */
export function voiceOwnColor(raw: unknown): string | null {
  return typeof raw === 'string' && VOICE_HEX.test(raw) ? raw : null
}

/** LCL-D5/LCL-D6: цвет палитры для голоса с индексом `index` — его закрепляют при создании голоса и пишет «сбросить» у
 *  точки голоса в форме полосы. */
export function voicePaletteColor(index: number): string {
  return VOICE_FALLBACK_COLORS[index % VOICE_FALLBACK_COLORS.length]!
}

// LCL-D1/LCL-D2 (план lane-color): цвет ПОЛОСЫ — тоже здесь и только здесь. До LCL1.1 своего цвета у полосы не было, а
// заимствованный жил в двух копиях (TracksPanel — полоска, подпись, ручки; lane-panel-model — строка панели). Теперь у
// полосы есть необязательный свой цвет, и правило одно: свой по форме — он; иначе одноголосая — цвет голоса, многоголосая
// — без акцента (полоска нейтральная). Кривые, точки и клипы голосов этим правилом не красятся — они цвета голосов.

/** Нейтральная полоска: многоголосая полоса без своего цвета и стек общего спектра (GD-D5). */
export const LANE_NEUTRAL_STRIPE = '#64748b'

/** Свой цвет полосы, если он по форме (`#RRGGBB`), иначе `null` — «не задан». Раскладка — пользовательский JSON. */
export function laneOwnColor(raw: unknown): string | null {
  return voiceOwnColor(raw)
}

/** Акцент полосы (подпись, строка панели): свой цвет; не задан — цвет единственного голоса; иначе `null`.
 *  `voiceColors` — уже разрешённые цвета её голосов (`voiceDotColor`), по порядку. */
export function laneAccentColor(own: string | null | undefined, voiceColors: readonly string[]): string | null {
  return laneOwnColor(own) ?? (voiceColors.length === 1 ? voiceColors[0]! : null)
}

/** Полоска полосы и ручки её графиков: акцент, а без него — нейтральная. */
export function laneStripeColor(own: string | null | undefined, voiceColors: readonly string[]): string {
  return laneAccentColor(own, voiceColors) ?? LANE_NEUTRAL_STRIPE
}

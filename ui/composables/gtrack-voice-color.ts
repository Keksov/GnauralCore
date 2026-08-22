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
  return voice.color !== null && VOICE_HEX.test(voice.color)
    ? voice.color
    : VOICE_FALLBACK_COLORS[index % VOICE_FALLBACK_COLORS.length]!
}

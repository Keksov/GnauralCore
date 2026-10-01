// new-project NP5.6 (NP-D9) — ВИД ДОКУМЕНТА, РОДИВШЕГОСЯ ИЗ ЗАГОТОВКИ: ОДНА ТОЧКА ВХОДА.
//
// ЧТО ГОВОРИТ РЕШЕНИЕ (NP-D9, дословно): «дорожка на голос с `modes: ['base','beat']`,
// `soloMode: 'off'`; общие блоки: волна свёрнута, спектр открыт». Это ОДНО правило про ОДИН
// документ, а хранится оно в двух разных слоях: дорожки — в секции `gtrackLanes` слоя
// `use-gtrack-lanes`, свёрнутость общих блоков — в секции `overallGraphs` слоя
// `use-overall-graphs`. Отсюда и этот модуль.
//
// ПОЧЕМУ ОДНОЙ ФУНКЦИЕЙ, А НЕ ДВУМЯ ВЫЗОВАМИ У КАЖДОГО ПОТРЕБИТЕЛЯ. Потребителей ДВА (старт
// программы при `created === true` и «Очистить»), и оба они — те, кто дёргал ручку. Список из двух
// действий, переписанный дважды, — ровно та пара, которая расходится молча: поставить половину вида
// значит «новый проект открылся», но раскладка у него чужая, и сказать об этом некому. Тот же довод
// и то же устройство, что у `applyLifecycleStep` (NP5.5).
//
// ГРАНИЦА ШАГА, НАЗВАННАЯ ЯВНО. Это вид ЗАГОТОВКИ, а не всякого нового документа: последняя фраза
// NP-D9 — «GT-D13 для открываемых чужих файлов не меняется». Чужой файл сюда не попадает никогда —
// ни один из двух потребителей о нём не знает, а метка дорожек гаснет при несовпадении пути.
//
// СВОИХ ЗНАЧЕНИЙ ЗДЕСЬ НЕТ. Раскладка дорожки — `NEW_VOICE_LANE` (`voice-actions.ts`, единственный
// экземпляр правила NP-D9), раскладка общих блоков — `OVERALL_GRAPHS_TEMPLATE`
// (`overall-graphs-state.ts`). Здесь только сборка.
//
// NP7.15 (NP-D44) — ТРЕТИЙ ПОТРЕБИТЕЛЬ И ОДНА ДОРОГА СБРОСА. Решение владельца: «Проект → Сохранить
// как…» из noname сбрасывает noname ЦЕЛИКОМ — и файл, и раскладку графиков, как «Очистить» (NP-D30).
// Отличие этого входа одно: редактор к моменту сброса уже в КОПИИ, noname не на экране и не
// перечитывается. Поэтому у вида заготовки два исполнения — «на экран» (метка + общие блоки) и «в
// хранилища» (`storeNonameViewTemplate`), — а сам сброс с видом сведён в ОДНУ функцию
// (`resetNonameWithView`): через неё идут и «Очистить», и «Сохранить как»/«Переименовать» у noname,
// так что сбросить noname, забыв про его вид, больше негде.
import { projectApi } from '../project-api'
import { applyGtrackLanesTemplate } from './gtrack-lanes-template'
import { buildNonameTemplateSchedule, type NewProjectDefaults } from './noname-template'
import { storeTemplateLanesFor } from './use-gtrack-lanes'
import { applyOverallGraphsTemplate, storeOverallGraphsTemplate } from './use-overall-graphs'
import { NEW_VOICE_LANE } from './voice-actions'

/**
 * NP-D9: документ по этому пути РОВНО СЕЙЧАС написан заготовкой — показать её вид и сделать его
 * принадлежностью проекта.
 *
 * Наружу не летит ничего: `applyOverallGraphsTemplate` ловит своё сам (бросок у старта оборвал бы
 * инициализацию страницы, память «Новая ручка ломает mounted»), а вторая половина — присваивание
 * одной переменной, которому бросать нечем.
 */
export function applyNonameViewTemplate(aPath: string): void {
  // Дорожки — ПЕРВЫМИ: метка обязана стоять до того, как расписание заготовки доедет до редактора и
  // слой дорожек перестроит модель. Общие блоки своей гонки не боятся — они накладываются сразу.
  applyGtrackLanesTemplate(aPath, NEW_VOICE_LANE)
  applyOverallGraphsTemplate(aPath)
}

/**
 * NP7.15 (NP-D44): вид заготовки для документа, который НЕ на экране, — записью в его хранилища:
 * дорожки (per-path запись localStorage и секция) и общие блоки (секция). Ни экрана, ни меток: на
 * экране чужой документ (копия), и метку сняла бы его перестройка — а следующее открытие этого пути
 * (в сеансе или после перезапуска с `created: false`) найдёт заготовку там, откуда читает всегда.
 *
 * Голоса заготовки берутся из ТОГО ЖЕ описания, по которому сервер только что написал файл
 * (`buildNonameTemplateSchedule` с теми же умолчаниями): своего представления о нём здесь нет.
 * Наружу не летит ничего — по той же причине, что у `applyOverallGraphsTemplate`: сброс файла уже
 * состоялся, и раскладка не стоит того, чтобы выдать его за отказ.
 */
export function storeNonameViewTemplate(aPath: string, aDefaults: NewProjectDefaults): void {
  try {
    const voiceIds = buildNonameTemplateSchedule(aDefaults).voices.map((aVoice) => aVoice.id)
    storeTemplateLanesFor(aPath, voiceIds, NEW_VOICE_LANE)
  } catch (error) {
    console.warn('[noname-view-template] раскладка дорожек заготовки не записана:', error)
  }
  storeOverallGraphsTemplate(aPath)
}

/** Где сейчас noname: на экране (его перечитают — «Очистить») или нет (редактор ушёл в копию). */
export type NonameViewTarget = 'on-screen' | 'stored'

/**
 * СБРОС noname К ЗАГОТОВКЕ — ФАЙЛ И ВИД ОДНИМ ХОДОМ (NP-D3, NP-D30, NP-D44). `reset-default` с
 * умолчаниями Настроек; при успехе — вид заготовки тем исполнением, которое годится для `aTarget`.
 * Отказ ручки летит наружу как есть (разбирают вызывающие — у каждого своя форма), и вид при этом
 * не ставится: файл на диске остался прежним.
 *
 * Возвращает путь, который назвал сервер (NP-D3: «путь и id остаются прежними»).
 */
export async function resetNonameWithView(aDefaults: NewProjectDefaults, aTarget: NonameViewTarget): Promise<string> {
  const path = (await projectApi.resetDefaultProject({ ...aDefaults })).path
  if (aTarget === 'on-screen') applyNonameViewTemplate(path)
  else storeNonameViewTemplate(path, aDefaults)

  return path
}

// new-project NP5.4 (NP-D9) — ЧТО ПОКАЗАТЬ У ОБЩИХ ГРАФИКОВ: ОДНО ПРАВИЛО, ТРИ ВХОДА.
//
// ЗАЧЕМ ЭТОТ МОДУЛЬ ВООБЩЕ ЕСТЬ. До NP5.4 свёрнутость общей волны и общего спектра была ОДНА НА ВСЕ
// ФАЙЛЫ: единственный ключ localStorage без пути внутри. NP-D9 требует, чтобы заготовка noname
// открывалась со свёрнутой волной, — и наивная правка «свернуть волну по умолчанию» свернула бы её
// владельцу во всех его файлах сразу. Поэтому шаг не сворачивает волну, а делает свёрнутость
// ПРИНАДЛЕЖНОСТЬЮ ПРОЕКТА (секция `overallGraphs`), и уже потому у заготовки она своя.
//
// ПОЧЕМУ ПРАВИЛО ОТДЕЛЬНЫМ ЧИСТЫМ МОДУЛЕМ. Три источника сходятся в один ответ, и ни один из трёх
// сходов нельзя увидеть глазами: «секция победила localStorage», «секции нет — значение переехало из
// localStorage И записалось в проект», «заготовка победила и то и другое». Здесь нет ни Vue, ни
// сети, ни хранилища — только данные, поэтому каждый сход запирается юнитом.
//
// ГРАНИЦА, РАДИ КОТОРОЙ ВСЁ ЭТО. localStorage после NP5.4 — не состояние документа, а УМОЛЧАНИЕ
// РЕДАКТОРА: сид одноразовой миграции для файла, у которого секции ещё нет, и страховка первой
// отрисовки. Ровно тот же порядок, что у `gtrackLanes` (PR-D11/PR-D13, `use-gtrack-lanes.ts:1360`).

/**
 * Состояние двух общих блоков. Имена полей — ТЕ ЖЕ, что лежат в localStorage с PW5.4/PW5.8
 * (`wave`/`spectrum` — свёрнут; `waveHidden`/`spectrumHidden` — убран целиком, вместе с шапкой):
 * миграция обязана читать вчерашнюю запись владельца как есть, а переименование полей превратило бы
 * её в «данных нет».
 */
export interface OverallGraphsSnapshot {
  /** Общая ВОЛНА свёрнута в полоску заголовка. */
  readonly wave: boolean
  /** Общий СПЕКТР свёрнут в полоску заголовка. */
  readonly spectrum: boolean
  /** Общая волна убрана целиком (возврат — из выпадашки скрытых). */
  readonly waveHidden: boolean
  /** Общий спектр убран целиком. */
  readonly spectrumHidden: boolean
  /**
   * pcm-viz PCV3.1 (PCV-D9): флаги ПРОЧИХ общих графиков реестра (`overall-graph-registry.ts`) по их
   * id. Волна и спектр сюда не входят — их четыре поля выше остаются как есть, поэтому вчерашняя
   * запись читается без перевода. Поля нет — прочих графиков в записи нет (у каждого умолчание его
   * записи реестра); запись без них остаётся побайтно прежней.
   */
  readonly graphs?: Readonly<Record<string, OverallGraphFlags>>
}

/** PCV-D9: состояние одного общего графика. */
export interface OverallGraphFlags {
  /** Свёрнут в полоску заголовка. */
  readonly folded: boolean
  /** Убран целиком (возврат — из выпадашки скрытых). */
  readonly hidden: boolean
}

/** Всё открыто и ничего не скрыто — состояние документа, о котором не известно ничего. */
export const OVERALL_GRAPHS_DEFAULT: OverallGraphsSnapshot = {
  wave: false,
  spectrum: false,
  waveHidden: false,
  spectrumHidden: false,
}

/**
 * NP-D9, вторая половина, ДОСЛОВНО: «общие блоки: волна свёрнута, спектр открыт».
 *
 * Скрытости здесь нет ни у одного из двух: «свёрнута» и «убрана» — разные состояния (PW5.8), и
 * заготовка требует первого. Убранный блок исчез бы вместе с шапкой, и владелец нового проекта не
 * увидел бы, чем он вообще располагает.
 */
export const OVERALL_GRAPHS_TEMPLATE: OverallGraphsSnapshot = {
  wave: true,
  spectrum: false,
  waveHidden: false,
  spectrumHidden: false,
}

/**
 * Разобрать хранимое значение (секцию проекта ИЛИ разобранный JSON из localStorage).
 *
 * `=== true` у каждого поля, а не `Boolean(...)`, и это ровно прежнее поведение композабла
 * (`use-overall-graphs.ts` до NP5.4): запись PW5.4 знала только `wave`/`spectrum`, и у неё
 * отсутствующие `waveHidden`/`spectrumHidden` обязаны читаться как «не скрыт», а не как мусор.
 *
 * Массив отвергается наравне с числом и строкой: `typeof [] === 'object'`, и без этой проверки
 * любой список молча прочитался бы как «всё открыто» — то есть как ЗАКОННОЕ состояние, которое
 * потом уехало бы в секцию проекта миграцией.
 */
export function parseOverallGraphs(aRaw: unknown): OverallGraphsSnapshot | null {
  if (typeof aRaw !== 'object' || aRaw === null || Array.isArray(aRaw)) {
    return null
  }

  const raw = aRaw as Record<string, unknown>
  const graphs = parseOverallGraphMap(raw.graphs)

  return {
    wave: raw.wave === true,
    spectrum: raw.spectrum === true,
    waveHidden: raw.waveHidden === true,
    spectrumHidden: raw.spectrumHidden === true,
    ...(graphs === null ? {} : { graphs }),
  }
}

/**
 * PCV-D9: карта `graphs`. Неизвестные id сохраняются — их могла записать более новая сборка, и
 * выбросить их значило бы потерять чужое состояние на первой же записи. Запись, которая не похожа на
 * флаги (не объект, массив), пропускается одна: из-за неё не пропадает ни карта, ни весь снимок.
 * Пустая карта читается как «карты нет» — так снимок без прочих графиков не отличается от прежнего.
 */
function parseOverallGraphMap(aRaw: unknown): Record<string, OverallGraphFlags> | null {
  if (typeof aRaw !== 'object' || aRaw === null || Array.isArray(aRaw)) return null
  const out: Record<string, OverallGraphFlags> = {}
  for (const [id, value] of Object.entries(aRaw as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const flags = value as Record<string, unknown>
    out[id] = { folded: flags.folded === true, hidden: flags.hidden === true }
  }
  return Object.keys(out).length === 0 ? null : out
}

/** То же для СЫРОЙ строки localStorage. Битый JSON — это «записи нет», а не отказ: композабл уже
 *  жил по этому правилу, и потеря сломанной страховки не должна стоить владельцу восстановления. */
export function parseOverallGraphsJson(aRaw: string | null): OverallGraphsSnapshot | null {
  if (aRaw === null) {
    return null
  }

  try {
    return parseOverallGraphs(JSON.parse(aRaw) as unknown)
  } catch {
    return null
  }
}

/** Откуда взялся ответ. Не косметика: по этому полю юнит отличает «секция» от «миграции», а обе — от
 *  «заготовки», и именно на этих трёх сходах строится весь шаг. */
export type OverallGraphsSource = 'template' | 'project' | 'migrated' | 'default' | 'unread'

export interface OverallGraphsDecision {
  /** Что показать. */
  readonly state: OverallGraphsSnapshot
  /** Что записать в секцию проекта ПРЯМО СЕЙЧАС; `null` — писать нечего. */
  readonly persist: OverallGraphsSnapshot | null
  readonly source: OverallGraphsSource
}

/** Три входа правила. Все три — ДАННЫЕ: ни хранилища, ни сети сюда не приходит. */
export interface OverallGraphsInputs {
  /** Значение секции `overallGraphs` этого проекта; `null` — секции нет. */
  readonly section: unknown
  /** GAF1.1 (F-0167): секция НЕ ПРОЧИТАЛАСЬ — есть ли она, неизвестно (`section` тогда ничего не значит). */
  readonly sectionUnread?: boolean
  /** Разобранное значение общего ключа localStorage; `null` — записи нет. */
  readonly stored: unknown
  /** Заготовка, если документ РОВНО СЕЙЧАС из неё родился (`create-default` создал файл или
   *  «Очистить» переписал его); иначе `null`. Это СОБЫТИЕ, а не состояние: оно известно ровно тому,
   *  кто звал ручку, и живёт одно восстановление. */
  readonly template: OverallGraphsSnapshot | null
}

/**
 * ПОРЯДОК СТАРШИНСТВА И ГДЕ ПРОХОДИТ ГРАНИЦА.
 *
 *  1. ЗАГОТОВКА — старше всего. Документ, который сервер только что записал заново, не имеет
 *     прошлого: ни его собственная старая секция (файл могли удалить мимо нас, а папка проекта
 *     осталась), ни глобальное предпочтение владельца не описывают то, что сейчас лежит на диске.
 *     Она же сразу и ЗАПИСЫВАЕТСЯ: с этой секунды свёрнутость принадлежит проекту, и первое же
 *     обычное восстановление найдёт её на своём месте, а не соберёт заново из события, которого
 *     больше нет.
 *  2. СЕКЦИЯ ПРОЕКТА — источник правды для всех остальных случаев (PR-D11/PR-D13).
 *  3. localStorage — ГРАНИЦА. Секции нет: это либо файл, который владелец открывал до NP5.4, либо
 *     тот, которого он не открывал никогда. В обоих случаях единственное, что о нём известно, —
 *     глобальное предпочтение, и оно ПОКАЗЫВАЕТСЯ и тут же СТАНОВИТСЯ значением проекта
 *     (одноразовая миграция, канон `gtrackLanes`). Дальше файл отвечает сам за себя, и правка в нём
 *     больше не трогает соседние документы.
 *     Секция НЕ ПРОЧИТАЛАСЬ (GAF1.1, F-0167) — показывается то же, но не становится значением проекта:
 *     своё у файла, может быть, есть, и засев лёг бы поверх него.
 *  4. Ни секции, ни записи — умолчание, и писать НЕЧЕГО: пустая секция, засеянная выдуманным
 *     значением, стала бы неотличима от осознанного выбора владельца (тот же довод, по которому
 *     `gtrackLanes` не пересевает пустой список).
 */
export function decideOverallGraphs(aInputs: OverallGraphsInputs): OverallGraphsDecision {
  if (aInputs.template !== null) {
    return { state: aInputs.template, persist: aInputs.template, source: 'template' }
  }

  if (aInputs.sectionUnread === true) {
    return { state: parseOverallGraphs(aInputs.stored) ?? OVERALL_GRAPHS_DEFAULT, persist: null, source: 'unread' }
  }

  const section = parseOverallGraphs(aInputs.section)
  if (section !== null) {
    return { state: section, persist: null, source: 'project' }
  }

  const stored = parseOverallGraphs(aInputs.stored)
  if (stored !== null) {
    return { state: stored, persist: stored, source: 'migrated' }
  }

  return { state: OVERALL_GRAPHS_DEFAULT, persist: null, source: 'default' }
}

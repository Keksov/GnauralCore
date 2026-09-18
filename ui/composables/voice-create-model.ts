// new-project NP5.1 (NP-D8) — ЧЕРНОВИК НОВОГО ГОЛОСА: чистая модель «Диалога создания голоса».
//
// ТРЕБОВАНИЕ ВЛАДЕЛЬЦА (план п. 7, дословно): «при добавлении голоса нужно спросить у пользователя,
// хочет ли он сразу добавить две/одну/ноль точек и предложить ему форму для заполнения. … нужно
// показывать форму параметров точки, которая использует уже существующую панель из редактора точки,
// ЭТО ДОЛЖЕН БЫТЬ ЕДИНЫЙ МЕХАНИЗМ». И п. 8: «Я ошибся. При создании голоса это [цикличность] не надо
// спрашивать» — поэтому её здесь нет вовсе, ни полем, ни умолчанием.
//
// ЧТО ДЕЛАЕТ «ЕДИНЫЙ МЕХАНИЗМ» ВЫПОЛНИМЫМ БЕЗ ФОРКА. `PointInspectorView` — чистый вид: снимок
// внутрь (`PointInspectorSnapshot`), действие наружу (`PointInspectorAction`), в модель он не пишет
// (PI3.2). Значит «режим draft» — это НЕ режим внутри панели, а ДРУГОЙ ПОСТАВЩИК СНИМКА и ДРУГОЙ
// ОБРАБОТЧИК ДЕЙСТВИЙ. Этот модуль и есть обе половины; разметка панели не знает о черновике ничего.
//
// ЕДИНИЦЫ — КАК У ЖИВОЙ МОДЕЛИ, А НЕ КАК У ФОРМЫ. Черновик хранит точки в ЗНАЧЕНИЯХ МОДЕЛИ
// (`beatFreqHalf`, GT-D6) — то есть ровно в том виде, в каком их примет `GTrackModel.addVoice`
// (`GTrackVoiceSpec['points']`). Форма же показывает ПОЛНУЮ частоту биений. Обе стороны перевода
// взяты у канона и не переписаны: наружу — `beatFromHalf`, внутрь — `tableValuesToPointPatch`, те
// самые, которыми ходит живая панель (`use-point-inspector.ts:252`, `commitForm`). Второй копии
// деления на 2 в программе нет, и заводить её здесь было бы ровно тем расхождением, ради которого
// эти функции и вынесены в `point-inspector-model`.
//
// ЧИСТЫЙ МОДУЛЬ: ни Vue, ни Pinia, ни сети. В рантайме он тянет только `point-inspector-model` и
// `voice-types` — оба тоже чистые; `gtrack-model` и `noname-template` импортированы ТИПАМИ, то есть
// в собранном модуле их нет вовсе. Это не стиль, а половина доказательства «режим draft не пишет в
// модель»: писать нечем — ни одного значения, у которого есть метод записи, сюда не приходит
// (вторая половина — поведенческая, см. voice-create-model.test.ts).
import type { GTrackPoint, GTrackVoiceSpec } from './gtrack-model'
import type { NewProjectDefaults } from './noname-template'
import {
  beatFromHalf,
  tableValuesToPointPatch,
  type PointFormValues,
  type PointInspectorAction,
  type PointInspectorSnapshot,
} from './point-inspector-model'
import { PCM_TYPE_INDEX, VOICE_TYPES } from './voice-types'

/**
 * Сколько стартовых точек просит владелец — «две/одну/ноль» (п. 7). Тип перечислением, а не
 * `number`: ноль, одна и две — это ВЕСЬ выбор, и третьего значения у него нет.
 */
export type VoiceCreatePointCount = 0 | 1 | 2

/**
 * Одна точка черновика — РОВНО то, из чего `addVoice` делает точку голоса (`GTrackVoiceSpec`
 * требует `Omit<GTrackPoint, 'id' | 'serial'>`). Личность (`id`/`serial`) здесь отсутствует не по
 * забывчивости: её чеканит модель (BM-D2/PS-D2), и у черновика её взять неоткуда — голоса ещё нет.
 */
export type VoiceCreatePoint = Omit<GTrackPoint, 'id' | 'serial'>

/**
 * Состояние диалога. Мутируемое: диалог держит его в `reactive`, а мутаторы ниже — тот же приём,
 * что `markRowBufCommitted` у табличного буфера.
 */
export interface VoiceCreateState {
  /** Номер типа из таблицы движка (VOICE_TYPES, NP-D8), а не порядок в выпадашке. */
  typeIndex: number
  /** Имя голоса — `<description>`. Для PCM в файл НЕ уходит, см. `voiceCreateDescription`. */
  name: string
  mono: boolean
  /** null = «цвет по палитре» (`voiceDotColor` выберет его по индексу голоса). */
  color: string | null
  pointCount: VoiceCreatePointCount
  /**
   * ВСЕГДА ДВЕ. Хранятся обе и при `pointCount` 0 или 1: переключатель «две/одну/ноль» — это вопрос
   * владельцу, а не команда стереть набранное. Переключив 2→1→2, он обязан увидеть свои числа, а не
   * пересеянные умолчания. В голос уходят только первые `pointCount` (`buildVoiceCreateSpec`).
   */
  points: VoiceCreatePoint[]
  /** Какую из точек показывает форма. 0-based, всегда < max(1, pointCount). */
  activePointIndex: number
}

/** Та же разрядность, с какой живой снимок отдаёт форму (`use-point-inspector-snapshot.ts:13`).
 *  Округляется ПОКАЗ, а не хранимое значение — тоже как у живого: снимок производный, точка цела. */
const round3 = (aValue: number): number => Number(aValue.toFixed(3))

/**
 * Стартовая точка из умолчаний Настроек (NP-D16/NP-D23).
 *
 * ВТОРОЙ КОПИИ ЭТИХ ЧИСЕЛ ЗДЕСЬ НЕТ — ни одного литерала частоты, громкости или длительности: всё
 * приходит объектом `NewProjectDefaults`, единственный источник которого — стор Настроек.
 *
 * Правило времён тоже не выдумано и не переписано словами: его несёт САМО ПОЛЕ `durationSec`, чья
 * объявленная в `noname-template.ts:37-38` роль — «Время ВТОРОЙ точки голоса; первая всегда в
 * нуле». Заготовка noname (`buildNonameTemplateSchedule`) читает это поле так же; общего у двух
 * сборщиков — контракт поля, а не скопированная формула.
 */
function seedPoint(aDefaults: NewProjectDefaults, aTimeSec: number): VoiceCreatePoint {
  return {
    timeSec: aTimeSec,
    baseFreq: aDefaults.baseFreq,
    // `NewProjectDefaults.beatFreq` — ПОЛНАЯ (noname-template.ts:41-44), модель хранит половину.
    beatFreqHalf: aDefaults.beatFreq / 2,
    volL: aDefaults.volL,
    volR: aDefaults.volR,
  }
}

/**
 * Начальное состояние диалога: тип и значения точек — из умолчаний, две точки (самый частый выбор
 * и единственный, при котором голос звучит переходом), обе точки засеяны сразу.
 */
export function createVoiceCreateState(aDefaults: NewProjectDefaults): VoiceCreateState {
  return {
    typeIndex: aDefaults.voiceTypeIndex,
    name: '',
    mono: false,
    color: null,
    pointCount: 2,
    points: [seedPoint(aDefaults, 0), seedPoint(aDefaults, aDefaults.durationSec)],
    activePointIndex: 0,
  }
}

/** Переключатель «две/одну/ноль». Набранное сохраняется (см. `points`), съезжает только курсор. */
export function setVoiceCreatePointCount(aState: VoiceCreateState, aCount: VoiceCreatePointCount): void {
  aState.pointCount = aCount
  aState.activePointIndex = Math.max(0, Math.min(aCount - 1, aState.activePointIndex))
}

/**
 * СНИМОК ДЛЯ ПАНЕЛИ ТОЧКИ — первая половина «единого механизма».
 *
 * `null`, когда показывать нечего (ноль точек): диалог тогда формы точки не монтирует вовсе. Это
 * не мелочь. Режим `'none'` у панели занят приглашением «Выберите точку на дорожке» — честным в
 * редакторе и ЛЖИВЫМ в диалоге создания, где нет ни дорожки, ни выбора. Отсутствующая форма лучше
 * присутствующей, зовущей никуда.
 *
 * ЧЕМ ЗАПОЛНЕНЫ ПОЛЯ, КОТОРЫХ У ЧЕРНОВИКА НЕТ (бриф требует назвать честно):
 *   * `editorOps: false` — и это НЕ «выдуманное значение», а точное утверждение: у черновика нет
 *     журнала (значит нет отмены), нет набора точек, которым правят кнопки «Удалить/Добавить
 *     справа» (их число выбрано переключателем), и нет вьюпорта, за которым следит редакторская
 *     настройка. Панель по этому полю свои три блока не рисует, и потому `canUndo`, `canRedo` и
 *     `followViewport` до разметки не доходят НИ ПРИ КАКОМ значении; `false` у них стоит как
 *     утверждение «ничего этого хост не даёт», а не как заглушка на месте неизвестного.
 *     (NP6.1 снял с контракта и `hasNext`: кнопка «Добавить точку →» соседа больше не спрашивает.)
 *   * `pointSerial: null` — серийники чеканит модель (PS-D2), у черновика их НЕ СУЩЕСТВУЕТ.
 *     Панель это умеет: строка личности вырождается в «Точка n/N» (`identityPrefix`).
 *   * `multiCount: 0`, `groups: []`, `mode` никогда не `'table'` — множественного выбора у
 *     черновика тоже нет, и табличный режим здесь недостижим.
 *
 * А ВОТ ЧТО У ЧЕРНОВИКА ЕСТЬ И РАБОТАЕТ КАК В РЕДАКТОРЕ: поля значений, `mono` (его переключатель
 * стоит в том же диалоге — слайдер баланса появляется и исчезает на глазах) и НОМЕР ТОЧКИ: при двух
 * стартовых точках это и есть переход между «первой» и «второй» формой, и отдельного переключателя
 * для него заводить не пришлось.
 */
export function voiceCreateSnapshot(aState: VoiceCreateState): PointInspectorSnapshot | null {
  if (aState.pointCount === 0) return null
  const point = aState.points[aState.activePointIndex]
  if (point === undefined) return null

  const form: PointFormValues = {
    timeSec: round3(point.timeSec),
    baseFreq: round3(point.baseFreq),
    beatFreq: round3(beatFromHalf(point.beatFreqHalf)), // показ = полная частота (GT-D6)
    volL: round3(point.volL),
    volR: round3(point.volR),
  }

  return {
    mode: 'single',
    // Имя, которое голос ВПРАВДУ получит, а не набранное: у PCM оно не уходит в файл
    // (`voiceCreateDescription`), и шапка формы не должна обещать подпись, которой не будет.
    voiceName: voiceCreateDescription(aState),
    multiCount: 0,
    canUndo: false,
    canRedo: false,
    mono: aState.mono,
    form,
    pointNumber: aState.activePointIndex + 1,
    pointSerial: null,
    pointCount: aState.pointCount,
    followViewport: false,
    groups: [],
    editorOps: false,
  }
}

/**
 * Подмножество контракта, которое ЭТОТ хост вправду предлагает. Объявлено тем же приёмом, каким
 * `PointTableAction` объявляет подмножество таблицы (`point-inspector-model.ts:134`): не новый
 * союз, а срез существующего, — иначе два описания одного контракта разъехались бы.
 *
 * Почему именно эти два: при `editorOps: false` панель не рисует ни панель журнала, ни кнопки над
 * набором точек, ни чекбокс настройки, а режим `'table'` черновику недостижим, — значит из всего
 * союза до хоста могут долететь только правка формы и переход по номеру.
 */
export type VoiceCreateAction = Extract<PointInspectorAction, { kind: 'apply' | 'select-point-number' }>

/**
 * ОБРАБОТЧИК ДЕЙСТВИЙ — вторая половина «единого механизма».
 *
 * Тотальная функция над ВСЕМ союзом, как и канонический `applyPointInspectorAction`: принимает
 * любое действие и возвращает, взялся ли за него хост. `false` — это «такой ручки черновик не
 * предлагает», и проверяется он замком: ни одно из остальных двенадцати действий не меняет
 * черновик ни на байт. Бросок вместо `false` был бы хуже — завтрашнее пополнение контракта роняло
 * бы диалог, а не оставалось незамеченным.
 *
 * Почему НЕ через `applyPointInspectorAction` с самодельным `PointInspectorApi`: этот интерфейс
 * требует все четырнадцать операций, и двенадцать из них черновику пришлось бы объявить пустышками.
 * Двенадцать пустых обещаний в реализации — это и есть тот адаптер, в котором прячется расхождение;
 * срез союза говорит ту же правду типом.
 */
export function applyVoiceCreateAction(aState: VoiceCreateState, aAction: PointInspectorAction): boolean {
  switch (aAction.kind) {
    case 'apply':
      applyVoiceCreateForm(aState, aAction.values)
      return true
    case 'select-point-number':
      selectVoiceCreatePointNumber(aState, aAction.pointNumber)
      return true
    default:
      return false
  }
}

/**
 * Правка формы — ТЕ ЖЕ ПРЕОБРАЗОВАНИЯ, что делает живой редактор, и это проверено по коду, а не по
 * сходству:
 *   * `Math.max(0, Number(t) || 0)` над временем и `tableValuesToPointPatch` над значениями — из
 *     `use-point-inspector.ts:253-260` (`commitForm`), буква в букву;
 *   * ПЕРЕСОРТИРОВКА С ПЕРЕХОДОМ — из `gtrack-model.ts:1743-1757` (`movePointCrossing`): точка,
 *     которую увели за соседа, не зажимается, а МЕНЯЕТСЯ С НИМ МЕСТАМИ, сортировка стабильна
 *     (равные времена порядок сохраняют), и форма переезжает за уехавшей точкой — ровно как живая
 *     цель следует за новым индексом (`use-gtrack-lanes.ts:3524-3527`).
 *
 * Без этого расхождение было бы ровно там, где его труднее всего заметить: один и тот же жест в
 * диалоге и в панели давал бы разный результат — в диалоге вторая точка оказалась бы РАНЬШЕ первой,
 * а это отрицательная длительность сегмента в готовом голосе.
 *
 * Сортируется только АКТИВНЫЙ префикс: точка за пределами `pointCount` в голос не уходит и частью
 * кривой не является — двигать её чужой правкой не за что.
 */
function applyVoiceCreateForm(aState: VoiceCreateState, aValues: PointFormValues): void {
  const index = aState.activePointIndex
  if (aState.points[index] === undefined) return

  const patch = tableValuesToPointPatch(aValues)
  const moved: VoiceCreatePoint = {
    timeSec: Math.max(0, Number(aValues.timeSec) || 0),
    baseFreq: patch.baseFreq,
    beatFreqHalf: patch.beatFreqHalf,
    volL: patch.volL,
    volR: patch.volR,
  }
  aState.points[index] = moved

  const active = aState.points.slice(0, aState.pointCount)
  active.sort((aLeft, aRight) => aLeft.timeSec - aRight.timeSec) // стабильная — как в movePointCrossing
  for (const [at, point] of active.entries()) aState.points[at] = point
  aState.activePointIndex = active.indexOf(moved)
}

/** Переход по номеру. Зажим повторяет живой (`use-point-inspector.ts:240-241`): номер приходит
 *  абсолютным (PN-D10), негодный не отвергается, а приводится к ближайшему существующему. */
function selectVoiceCreatePointNumber(aState: VoiceCreateState, aPointNumber: number): void {
  if (aState.pointCount === 0) return
  const index = Math.round(Number(aPointNumber) || 1) - 1
  aState.activePointIndex = Math.max(0, Math.min(aState.pointCount - 1, index))
}

/**
 * ИМЯ ГОЛОСА В ФАЙЛЕ — и почему у PCM оно пустое.
 *
 * У типа `vtPCM` тег `<description>` — не подпись, а АДРЕС WAV-файла (PVF2.1 / F-0036): парсер
 * делает из него `voice.AudioFilePath`, и больше этот путь в файле не хранится нигде. Для НОВОГО
 * блока `gtrack-xml.ts:294-296` (`newVoiceDescription`) при пустом `audioFilePath` — а у только что
 * созданного голоса он пуст всегда — пишет в `<description>` именно `description`. То есть набранное
 * в диалоге имя стало бы путём к несуществующему файлу, молча и без единой жалобы.
 *
 * Выдумывать за владельца путь диалог не вправе, а выбор файла с проверкой пути — работа отдельной
 * ручки (`applyAudioFileRef`: она резолвит ссылку на сервере и записывает её ВМЕСТЕ с разрешённым
 * путём, `use-track-editor.ts:504-512`). Поэтому PCM-голос создаётся БЕЗ адреса — пустая строка
 * вместо лжи, — а диалог говорит владельцу, где этот адрес назначается. Тип при этом остаётся в
 * списке: NP-D8 требует все семь.
 */
export function voiceCreateDescription(aState: VoiceCreateState): string {
  return isPcmVoiceType(aState.typeIndex) ? '' : aState.name.trim()
}

/** PCM ли выбранный тип. Через `PCM_TYPE_INDEX` таблицы движка, а не через литеральную двойку. */
export function isPcmVoiceType(aTypeIndex: number): boolean {
  return aTypeIndex === PCM_TYPE_INDEX
}

/**
 * СБОРКА ГОТОВОГО ГОЛОСА — то, что диалог отдаёт наружу. Это `GTrackVoiceSpec`, уже объявленный
 * NP-D6 как «что подают `addVoice`», а не свой тип: второй формы описания голоса заводить незачем.
 *
 * Сам `addVoice` отсюда НЕ зовётся и позваться не может (модель импортирована типом). Кто и когда
 * применит спецификацию к живой модели — вопрос NP5.2, где приедут команда и её обработчик.
 *
 * Бросок при неизвестном типе стоит здесь по той же причине, по какой он стоит в
 * `buildNonameTemplateSchedule`: `<type>`, которого движок не знает, читается им МОЛЧА как
 * binaural (GnauralSchedule.pas:765-769), и такой документ лучше не уметь построить вовсе.
 */
export function buildVoiceCreateSpec(aState: VoiceCreateState): GTrackVoiceSpec {
  const voiceType = VOICE_TYPES.find((aType) => aType.index === aState.typeIndex)
  if (voiceType === undefined) {
    throw new Error(`voice-create: unknown voiceTypeIndex ${String(aState.typeIndex)}`)
  }

  return {
    type: voiceType.name,
    typeIndex: voiceType.index,
    description: voiceCreateDescription(aState),
    mono: aState.mono,
    color: aState.color,
    // Разрешённого пути у нового голоса нет ни у одного типа: PCM его получит через свою ручку.
    audioFilePath: '',
    points: aState.points.slice(0, aState.pointCount).map((aPoint) => ({ ...aPoint })),
  }
}

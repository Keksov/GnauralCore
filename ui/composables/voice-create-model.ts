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
//
// NP7.10 (NP-D37) добавил третий чистый импорт — `voice-actions`, ради ОДНОГО правила: имени копии
// (`duplicateVoiceDescription`). Модуль тоже чистый (в рантайме тянет только `current-voice` и
// `track-editor-model`, а те — ничего), и второй копии правила «пустое имя остаётся пустым» здесь
// заводить нельзя: диалог и меню назвали бы копию по-разному.
import type { GTrackPoint, GTrackVoice, GTrackVoiceDuplicateOverrides, GTrackVoiceSpec } from './gtrack-model'
import type { NewProjectDefaults } from './noname-template'
import {
  beatFromHalf,
  pointMirrorsFirst,
  tableValuesToPointPatch,
  type PointFormValues,
  type PointInspectorAction,
  type PointInspectorSnapshot,
} from './point-inspector-model'
import { duplicateVoiceDescription } from './voice-actions'
import { settleVoiceOwnValues, voiceOwnValues, type VoiceOwnKey, type VoiceOwnValues } from './noise-voice'
import { mapPointValues, pointValues, settlePoint, settlePointValues } from './voice-point-params'
import { PCM_TYPE_INDEX, VOICE_TYPES, voiceTypeTakesMono } from './voice-types'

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
 *
 * NP7.9 (NP-D36): поля «активная точка» здесь больше нет. Владелец потребовал показывать ОБА
 * редактора сразу, и редактор теперь не курсор над набором, а место: редактор k всегда правит
 * `points[k]` — k-ю по времени точку (`voiceCreateSnapshots`, `applyVoiceCreateAction`).
 */
export interface VoiceCreateState {
  /**
   * РЕЖИМ ДИАЛОГА — объявленным полем, а не догадкой разметки (NP7.10, NP-D37). `null` — создание
   * нового голоса; число — ДУБЛИРОВАНИЕ, и это id голоса-оригинала. Режим задаётся один раз, при
   * рождении состояния (`createVoiceCreateState` / `createVoiceDuplicateState`), и больше не
   * меняется: ни один мутатор ниже его не трогает.
   */
  readonly duplicateOf: number | null
  /** Номер типа из таблицы движка (VOICE_TYPES, NP-D8), а не порядок в выпадашке. В режиме
   *  дублирования — тип оригинала, и он не меняется (владелец: «Тип как у оригинала»). */
  typeIndex: number
  /** Имя голоса — `<description>`. Для PCM в файл НЕ уходит, см. `voiceCreateDescription`. */
  name: string
  /** NP-D35: переключатель «Моно / Стерео» — это ОДНО поле; `false` = стерео, оно же умолчание. */
  mono: boolean
  /** null = «цвет по палитре» (`voiceDotColor` выберет его по индексу голоса). */
  color: string | null
  /** noise-voice NV4.1: выбранные свойства своего типа (у «Шума» — цвет, вид движения, уши). Здесь лежит только выбранное,
   *  сменой типа оно не стирается; что получит голос, говорит `voiceCreateOwn`. */
  own: VoiceOwnValues
  pointCount: VoiceCreatePointCount
  /**
   * ВСЕГДА ДВЕ. Хранятся обе и при `pointCount` 0 или 1: переключатель «две/одну/ноль» — это вопрос
   * владельцу, а не команда стереть набранное. Переключив 2→1→2, он обязан увидеть свои числа, а не
   * пересеянные умолчания. В голос уходят только первые `pointCount` (`buildVoiceCreateSpec`).
   *
   * Первые `pointCount` всегда упорядочены по времени (стабильно): это держат оба мутатора набора
   * (`applyVoiceCreateForm` и `setVoiceCreatePointCount`, через одно `sortActivePoints`), и на этом
   * стоит позиционная привязка редакторов.
   *
   * NP7.10: в режиме ДУБЛИРОВАНИЯ точек здесь нет вовсе (`[]`, `pointCount: 0`) — это не «пустой
   * голос», а «точки не выбираются»: копия получает точки оригинала ЦЕЛИКОМ, и берёт их модель в
   * момент подтверждения (`GTrackModel.duplicateVoice`), а не черновик в момент открытия.
   */
  points: VoiceCreatePoint[]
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
    duplicateOf: null,
    typeIndex: aDefaults.voiceTypeIndex,
    name: '',
    mono: false,
    color: null,
    own: {},
    pointCount: 2,
    points: [seedPoint(aDefaults, 0), seedPoint(aDefaults, aDefaults.durationSec)],
  }
}

/**
 * Что диалогу дублирования нужно знать об оригинале — ровно те поля, из которых выводится его
 * начальное состояние. Точек здесь нет нарочно: их копирует модель при подтверждении (см. `points`).
 */
export type VoiceDuplicateOrigin = Pick<GTrackVoice, 'id' | 'typeIndex' | 'description' | 'mono' | 'color' | VoiceOwnKey>

/**
 * NP7.10 (NP-D37) — НАЧАЛЬНОЕ СОСТОЯНИЕ ДИАЛОГА ИЗ ГОЛОСА-ОРИГИНАЛА.
 *
 * Владелец дословно: «При дублировании нужно показать диалог со свойствами голоса чтобы
 * пользователь мог выбрать цвет, название и все остальные свойства, если потребуется»; из вариантов
 * он выбрал «Диалог создания голоса» и «Тип как у оригинала». Поэтому это ТОТ ЖЕ черновик, что у
 * создания, только засеянный оригиналом, а не умолчаниями Настроек:
 *
 *   * ИМЯ — с пометкой копии по ТОМУ ЖЕ правилу, что и раньше у мгновенного дубля
 *     (`duplicateVoiceDescription`: пустое имя остаётся пустым). Слово пометки приходит
 *     форматировщиком `aSuffix`: локаль — дело страницы, а не чистого модуля;
 *   * ТИП — оригинала, и в этом режиме он не меняется (диалог гасит выбор, а спецификация копии
 *     поля типа не несёт вовсе — `GTrackVoiceDuplicateOverrides`);
 *   * МОНО/СТЕРЕО — оригинала;
 *   * ЦВЕТ — поле оригинала КАК ЕСТЬ, включая `null`. Почему не «видимый» цвет оригинала из палитры:
 *     (1) `null` — это не «цвета нет», а выбор «по палитре», и копия поля — это копия выбора; так же
 *     делал и мгновенный дубль, и так же ведёт себя сама модель (`duplicateVoice`); (2) палитровый
 *     цвет определяется МЕСТОМ голоса в расписании, и копия, вставшая сразу за оригиналом, получает
 *     из палитры СВОЙ цвет — то есть различима с оригиналом, а два голоса одинакового вида и есть
 *     главная опасность дубля (см. `revealVoiceLane` в AudioPage); (3) подставить сюда hex из
 *     палитры значило бы молча записать в файл цвет (`<mindwave_color>`), которого владелец не
 *     выбирал. Хочет тот же цвет, что у оригинала, — выберет его в пикере; диалог для того и открыт;
 *   * ТОЧЕК НЕТ — см. `points`: они копируются целиком, переключатель «две/одну/ноль» здесь не
 *     задаётся.
 *
 * PCM: у этого типа `<description>` — адрес wav-файла, а не подпись (PVF2.1 / F-0036), и пометка
 * «(копия)», приклеенная к адресу, превратила бы его в путь к несуществующему файлу. Поэтому у PCM
 * имя — ссылка оригинала без пометки, поле в диалоге погашено, и в спецификацию копии имя не
 * уходит вовсе (`buildVoiceDuplicateSpec`): копия играет тот же файл, что и оригинал.
 */
export function createVoiceDuplicateState(
  aOrigin: VoiceDuplicateOrigin,
  aSuffix: (aName: string) => string,
): VoiceCreateState {
  return {
    duplicateOf: aOrigin.id,
    typeIndex: aOrigin.typeIndex,
    name: isPcmVoiceType(aOrigin.typeIndex) ? aOrigin.description : duplicateVoiceDescription(aOrigin.description, aSuffix),
    mono: aOrigin.mono,
    color: aOrigin.color,
    own: voiceOwnValues(aOrigin),
    pointCount: 0,
    points: [],
  }
}

/**
 * Переключатель «две/одну/ноль». Набранное сохраняется (см. `points`): меняется только то, сколько
 * редакторов на экране и сколько точек уйдёт в голос.
 *
 * NP7.9: новый активный префикс ПЕРЕСОРТИРОВЫВАЕТСЯ. Пока на экране одна точка, её время можно
 * увести за хранимую вторую (пересортировка правки охватывает только активный префикс — см.
 * `applyVoiceCreateForm`), и переход 1→2 открыл бы точки в обратном порядке: вторая раньше
 * первой, то есть сегмент отрицательной длительности в готовом голосе. До NP7.9 такой голос
 * вправду собирался — до первой правки его ничто не упорядочивало. Сортировка та же, стабильная:
 * набранные числа не теряются, меняется только то, какая из двух точек первая.
 */
export function setVoiceCreatePointCount(aState: VoiceCreateState, aCount: VoiceCreatePointCount): void {
  // NP7.10: у дубля точки — оригинала целиком; выбирать их число здесь не из чего (см. `points`).
  if (aState.duplicateOf !== null) return
  aState.pointCount = aCount
  sortActivePoints(aState)
}

/**
 * Упорядочить активный префикс по времени — ОДНО правило на все мутаторы. Сортировка стабильна,
 * как в `movePointCrossing` (`gtrack-model.ts`): равные времена сохраняют порядок, поэтому время,
 * поставленное РАВНЫМ соседу, точки местами не меняет.
 *
 * Точка за пределами `pointCount` не сортируется: в голос она не уходит и частью кривой не является —
 * двигать её чужой правкой не за что.
 */
function sortActivePoints(aState: VoiceCreateState): void {
  const active = aState.points.slice(0, aState.pointCount)
  active.sort((aLeft, aRight) => aLeft.timeSec - aRight.timeSec)
  for (const [at, point] of active.entries()) aState.points[at] = point
}

/**
 * СНИМКИ ДЛЯ ПАНЕЛЕЙ ТОЧКИ — первая половина «единого механизма».
 *
 * NP7.9 (NP-D36; владелец дословно: «Если выбрать "две точки", то нужно отобразить два редактора
 * одновременно - для первой и второй точки»): снимков ровно столько, сколько выбрано точек, и
 * снимок k питает редактор k. Ноль точек — пустой список, и редакторов нет вовсе. Это не мелочь:
 * режим `'none'` у панели занят приглашением «Выберите точку на дорожке» — честным в редакторе и
 * ЛЖИВЫМ в диалоге создания, где нет ни дорожки, ни выбора. Отсутствующая форма лучше
 * присутствующей, зовущей никуда.
 *
 * РЕДАКТОР ПРИВЯЗАН К ПОЗИЦИИ, А НЕ К ЛИЧНОСТИ ТОЧКИ. Редактор k всегда правит k-ю по времени точку,
 * и шапка его всегда говорит «Точка k/N». Правка времени, уводящая точку за соседа, меняет их
 * местами (`applyVoiceCreateForm`) — и её значения переезжают в соседний редактор. Почему так:
 *   * владелец назвал редакторы ПОЗИЦИЯМИ — «для первой и второй точки», — и нумерация точек во всей
 *     программе позиционная (PTI-D4: «Точка n/N» перенумеровывается при перестановке). Привязка к
 *     личности поставила бы на экране «Точку 2/2» левее «Точки 1/2»;
 *   * личности, за которой редактору ехать, у черновика нет (id и серийник чеканит модель), а
 *     уехавшая точка из виду не пропадает: она в соседнем редакторе, под своим новым номером. С ней
 *     сделано ровно то же, что делает живой редактор (`movePointCrossing`), только видно обе.
 * Отвергать правку, переставляющую точки, нельзя по той же причине, по какой её нельзя зажимать:
 * один и тот же жест дал бы в диалоге и в панели разный результат.
 *
 * ЧЕМ ЗАПОЛНЕНЫ ПОЛЯ, КОТОРЫХ У ЧЕРНОВИКА НЕТ (бриф требует назвать честно):
 *   * `editorOps: false` — и это НЕ «выдуманное значение», а точное утверждение: у черновика нет
 *     журнала (значит нет отмены), нет набора точек, которым правят кнопки «Удалить/Добавить
 *     справа» (их число выбрано переключателем), и нет вьюпорта, за которым следит редакторская
 *     настройка. Панель по этому полю свои три блока не рисует, и потому `canUndo`, `canRedo` и
 *     `followViewport` до разметки не доходят НИ ПРИ КАКОМ значении; `false` у них стоит как
 *     утверждение «ничего этого хост не даёт», а не как заглушка на месте неизвестного.
 *     (NP6.1 снял с контракта и `hasNext`: кнопка «Добавить точку →» соседа больше не спрашивает.)
 *   * `canNavigate: false` — редактор приколот к своей позиции, переводить его некуда: номер в
 *     шапке называет точку, но не редактируется (NP7.9). До NP7.9 форма была одна, и номер
 *     переключал её между точками; при двух редакторах на экране этому действию делать нечего.
 *   * `pointSerial: null` — серийники чеканит модель (PS-D2), у черновика их НЕ СУЩЕСТВУЕТ.
 *     Панель это умеет: строка личности вырождается в «Точка n/N» (`identityPrefix`).
 *   * `multiCount: 0`, `groups: []`, `mode` никогда не `'table'` — множественного выбора у
 *     черновика тоже нет, и табличный режим здесь недостижим.
 *
 * А ВОТ ЧТО У ЧЕРНОВИКА ЕСТЬ И РАБОТАЕТ КАК В РЕДАКТОРЕ: поля значений и `mono` (его переключатель
 * «Моно / Стерео» стоит в том же диалоге — слайдер баланса появляется и исчезает на глазах, и в
 * обоих редакторах сразу: поле одно на голос).
 *
 * `aCyclic` — расписание, в которое голос ляжет, циклическое: значения второй точки станут копией первой (QA-I01),
 * и её редактор говорит об этом до создания. */
export function voiceCreateSnapshots(aState: VoiceCreateState, aCyclic = false): PointInspectorSnapshot[] {
  const out: PointInspectorSnapshot[] = []
  for (let index = 0; index < aState.pointCount; index += 1) {
    const point = aState.points[index]
    if (point === undefined) break
    out.push(voicePointSnapshot(aState, point, index, aCyclic))
  }
  return out
}

/** sam-voice SAM-D9: моно, которое голос ВПРАВДУ получит. Выбор в черновике не стирается: сменили тип с SAM на
 *  другой — он снова в силе. */
export function voiceCreateMono(aState: Pick<VoiceCreateState, 'mono' | 'typeIndex'>): boolean {
  return aState.mono && voiceTypeTakesMono(aState.typeIndex)
}

/** noise-voice NV4.1: свойства, которые голос ВПРАВДУ получит: у «Шума» все три, у прочих типов — ни одного. */
export function voiceCreateOwn(aState: Pick<VoiceCreateState, 'own' | 'typeIndex'>): VoiceOwnValues {
  return voiceOwnValues(settleVoiceOwnValues({ ...aState.own, typeIndex: aState.typeIndex }))
}

function voicePointSnapshot(aState: VoiceCreateState, aPoint: VoiceCreatePoint, aIndex: number, aCyclic: boolean): PointInspectorSnapshot {
  const form: PointFormValues = {
    timeSec: round3(aPoint.timeSec),
    baseFreq: round3(aPoint.baseFreq),
    beatFreq: round3(beatFromHalf(aPoint.beatFreqHalf)), // показ = полная частота (GT-D6)
    volL: round3(aPoint.volL),
    volR: round3(aPoint.volR),
    // Поля отдельного типа (у SAM — глубина) есть у формы, только пока он выбран.
    ...mapPointValues(settlePointValues(aPoint, aState.typeIndex), round3),
  }

  return {
    mode: 'single',
    // pcm-viz PCV-D20: черновик PCM-голоса — набор полей клипа; файла у черновика нет (адрес назначается
    // потом, см. voiceCreateDescription), поэтому сведение — «файл не назначен».
    clip: isPcmVoiceType(aState.typeIndex) ? { kind: 'no-file' } : null,
    // Имя, которое голос ВПРАВДУ получит, а не набранное: у PCM оно не уходит в файл
    // (`voiceCreateDescription`), и шапка формы не должна обещать подпись, которой не будет.
    voiceName: voiceCreateDescription(aState),
    multiCount: 0,
    canUndo: false,
    canRedo: false,
    mono: voiceCreateMono(aState),
    form,
    pointNumber: aIndex + 1,
    pointSerial: null,
    pointCount: aState.pointCount,
    mirrorsFirst: pointMirrorsFirst(aCyclic, aState.pointCount, aIndex),
    canNavigate: false,
    followViewport: false,
    groups: [],
    editorOps: false,
  }
}

/**
 * Подмножество контракта, которое ЭТОТ хост вправду предлагает. Объявлено тем же приёмом, каким
 * `PointTableAction` объявляет подмножество таблицы (`point-inspector-model.ts`): не новый союз, а
 * срез существующего, — иначе два описания одного контракта разъехались бы.
 *
 * Почему только одно: при `editorOps: false` панель не рисует ни панель журнала, ни кнопки над
 * набором точек, ни чекбокс настройки; при `canNavigate: false` номер в шапке не редактируется
 * (NP7.9 — до него здесь стоял и `select-point-number`); а режим `'table'` черновику недостижим.
 * Из всего союза до хоста долетает только правка формы.
 */
export type VoiceCreateAction = Extract<PointInspectorAction, { kind: 'apply' }>

/**
 * ОБРАБОТЧИК ДЕЙСТВИЙ — вторая половина «единого механизма».
 *
 * `aPointIndex` — КАКОЙ РЕДАКТОР прислал действие (0-based, он же позиция его точки). Контракт
 * панели об этом не знает и знать не должен: панель одна и та же в редакторе и здесь, а номер ей
 * нужен только для шапки. Адрес добавляет хост — так же, как живой хост читает свою цель сам.
 *
 * Тотальная функция над ВСЕМ союзом, как и канонический `applyPointInspectorAction`: принимает
 * любое действие и возвращает, взялся ли за него хост. `false` — это «такой ручки черновик не
 * предлагает» (или «такого редактора нет»), и проверяется он замком: ни одно из остальных
 * тринадцати действий не меняет черновик ни на байт. Бросок вместо `false` был бы хуже —
 * завтрашнее пополнение контракта роняло бы диалог, а не оставалось незамеченным.
 *
 * Почему НЕ через `applyPointInspectorAction` с самодельным `PointInspectorApi`: этот интерфейс
 * требует все четырнадцать операций, и тринадцать из них черновику пришлось бы объявить пустышками.
 * Пустые обещания в реализации — это и есть тот адаптер, в котором прячется расхождение; срез союза
 * говорит ту же правду типом.
 */
export function applyVoiceCreateAction(aState: VoiceCreateState, aPointIndex: number, aAction: PointInspectorAction): boolean {
  switch (aAction.kind) {
    case 'apply':
      // pcm-viz PCV-D18: живое значение показывается на графике сразу — а графика у черновика нет.
      // Правка формы приходит ему, как и раньше, на уходе фокуса; поверх неё живые значения только
      // переставляли бы точки черновика на каждой цифре (он привязан к позициям, NP7.9).
      if (aAction.live === true) return false
      return applyVoiceCreateForm(aState, aPointIndex, aAction.values)
    default:
      return false
  }
}

/**
 * Правка формы — ТЕ ЖЕ ПРЕОБРАЗОВАНИЯ, что делает живой редактор, и это проверено по коду, а не по
 * сходству:
 *   * `Math.max(0, Number(t) || 0)` над временем и `tableValuesToPointPatch` над значениями — из
 *     `use-point-inspector.ts` (`commitForm`), буква в букву;
 *   * ПЕРЕСОРТИРОВКА С ПЕРЕХОДОМ — из `gtrack-model.ts` (`movePointCrossing`, его зовёт
 *     `applyPointEdit` живой формы): точка, которую увели за соседа, не зажимается, а МЕНЯЕТСЯ С НИМ
 *     МЕСТАМИ, сортировка стабильна (равные времена порядок сохраняют).
 *
 * Без этого расхождение было бы ровно там, где его труднее всего заметить: один и тот же жест в
 * диалоге и в панели давал бы разный результат — в диалоге вторая точка оказалась бы РАНЬШЕ первой,
 * а это отрицательная длительность сегмента в готовом голосе.
 *
 * NP7.9: курсора, который ехал бы за уехавшей точкой, больше нет — редакторы привязаны к позициям
 * (см. `voiceCreateSnapshots`). Заодно ушёл и поиск точки по ссылке (`indexOf`), который в живом
 * диалоге не находил её НИКОГДА: состояние там `reactive`, `slice()` отдаёт прокси, а сравнивался
 * с ними сырой объект, — и после первой же правки форма точки исчезала (NP7.9, найдено пробой).
 */
function applyVoiceCreateForm(aState: VoiceCreateState, aPointIndex: number, aValues: PointFormValues): boolean {
  if (!Number.isInteger(aPointIndex) || aPointIndex < 0 || aPointIndex >= aState.pointCount) return false
  if (aState.points[aPointIndex] === undefined) return false

  const patch = tableValuesToPointPatch(aValues)
  // Форма другого типа полей SAM не присылает — набранная раньше глубина остаётся у точки.
  const own = { ...pointValues(aState.points[aPointIndex]), ...pointValues(patch) }
  aState.points[aPointIndex] = {
    // zero-anchor-chunks ZAC-D1: время первой точки не правится — у живой формы его держит
    // `movePointCrossing`, у черновика то же правило здесь; вторая точка, уведённая к нулю, встаёт
    // ПОСЛЕ первой той же стабильной сортировкой.
    timeSec: aPointIndex === 0 ? 0 : Math.max(0, Number(aValues.timeSec) || 0),
    baseFreq: patch.baseFreq,
    beatFreqHalf: patch.beatFreqHalf,
    volL: patch.volL,
    volR: patch.volR,
    ...own,
  }
  sortActivePoints(aState)
  return true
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
 * списке: NP-D8 требует все типы движка.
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
 * binaural (GnauralSchedule.pas, parseVoiceNode), и такой документ лучше не уметь построить вовсе.
 */
export function buildVoiceCreateSpec(aState: VoiceCreateState): GTrackVoiceSpec {
  // NP7.10: черновик дубля НОВЫМ голосом не собирается — у него нет точек (они оригинала), и
  // собранный из него голос был бы пустым голосом с чужим именем, а не копией. Путаница проводки
  // обязана быть громкой.
  if (aState.duplicateOf !== null) {
    throw new Error(`voice-create: a duplicate draft (of voice ${aState.duplicateOf}) is not a new voice`)
  }
  const voiceType = VOICE_TYPES.find((aType) => aType.index === aState.typeIndex)
  if (voiceType === undefined) {
    throw new Error(`voice-create: unknown voiceTypeIndex ${String(aState.typeIndex)}`)
  }

  return {
    type: voiceType.name,
    typeIndex: voiceType.index,
    description: voiceCreateDescription(aState),
    mono: voiceCreateMono(aState),
    color: aState.color,
    // Разрешённого пути у нового голоса нет ни у одного типа: PCM его получит через свою ручку.
    audioFilePath: '',
    ...voiceCreateOwn(aState),
    // Тип меняют и после набора значений, поэтому решает он, а не наличие поля в черновике; у «Шума» частот нет
    // (NV-D9). Копия — чтобы в голос не ушёл объект самого черновика.
    points: aState.points.slice(0, aState.pointCount).map((aPoint) => ({ ...settlePoint(aPoint, voiceType.index) })),
  }
}

/** Что уходит из диалога при подтверждении дубля: КОГО копировать и ЧТО в копии выбрал владелец. */
export interface VoiceDuplicateSpec {
  readonly voiceId: number
  readonly overrides: GTrackVoiceDuplicateOverrides
}

/**
 * NP7.10 (NP-D37) — СБОРКА ДУБЛЯ: вторая половина режима дублирования.
 *
 * Это НЕ `GTrackVoiceSpec`, и нарочно. Копию делает модель (`GTrackModel.duplicateVoice`, NP-D6):
 * она одна знает, что у копии обязана быть новая идентичность точек (BM-D2/PS-D2), и только через
 * неё копия встаёт сразу за оригиналом и получает дорожку его вида (NP1.4). Черновик поэтому
 * отдаёт не голос, а АДРЕС оригинала и три выбранных поля — всё, что в диалоге можно поменять.
 * Типа, точек и ссылки на аудиофайл в спецификации нет: у них нет поля, через которое копия могла
 * бы разойтись с оригиналом.
 *
 * Имя — тем же правилом, что у создания (`voiceCreateDescription`: обрезанное), кроме PCM: там имя —
 * это адрес wav-файла, в диалоге оно погашено, и спецификация его не несёт вовсе — копия получает
 * ссылку оригинала из модели, то есть играет тот же файл.
 */
export function buildVoiceDuplicateSpec(aState: VoiceCreateState): VoiceDuplicateSpec {
  if (aState.duplicateOf === null) {
    throw new Error('voice-create: a new-voice draft has no original to duplicate')
  }
  const own = voiceCreateOwn(aState)
  const overrides: GTrackVoiceDuplicateOverrides = isPcmVoiceType(aState.typeIndex)
    ? { mono: voiceCreateMono(aState), color: aState.color }
    : { description: voiceCreateDescription(aState), mono: voiceCreateMono(aState), color: aState.color, ...(Object.keys(own).length > 0 ? { own } : {}) }
  return { voiceId: aState.duplicateOf, overrides }
}

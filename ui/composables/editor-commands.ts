// new-project NP4.1 (NP-D10): РЕЕСТР команд редактора и сборка меню из него.
//
// До этого шага дерево меню было литералом внутри AudioPage.vue: подпись, обработчик и предикат
// каждой команды жили в одном месте с разметкой, и ни одно из правил дерева (порядок разделов,
// «серый, когда нельзя», «пустой раздел не показываем») нельзя было запереть — компонентных тестов
// в репозитории нет. Здесь дерево становится ДАННЫМИ: страница поставляет жгут (предикаты и
// обработчики, которые только она и знает), а реестр и сборка `MenuNode[]` — чистые функции,
// проверяемые юнитом (editor-commands.test.ts).
//
// Границы, заданные планом:
//  * Хоткеи живут НЕ здесь и сюда не мигрировали (NP-D10: миграция таблицы — отдельный план). Их
//    дом — таблицы команд клавиатуры: `TRACKS_HOTKEYS` в TracksPanel.vue (редактор дорожек) и
//    `EDITOR_HOTKEYS` в TrackEditorView.vue (поверхность «Редактора трека»); форма записи
//    (`HotkeyCommand`), сверка клавиш и выбор команды (`findHotkeyCommand`) — editor-hotkeys.ts.
//    Клавишу читают из той же таблицы справка Ctrl+/ (`buildHotkeyHelp`) и подсказки кнопок тулбара
//    (`withHotkey` в TracksPanel.vue). Поэтому поля `hotkey` у команды реестра нет, и пункт меню
//    клавишу не показывает (`MenuNode.shortcut` никто не заполняет).
//    Обещание завести поле на NP6.2 снято (F-0072, QF-D3): Free Hand оказался тогглом режима, а не
//    командой реестра, — его клавиша `A` — обычная запись `TRACKS_HOTKEYS`, и кнопка берёт подпись
//    через `withHotkey`. Где команда реестра и хоткей делают одно и то же (`point.remove` и Delete
//    при выбранной точке), это два входа в одну операцию слоя дорожек (`removeSelectedPoint`), а не
//    общая запись: связь держит только комментарий у `point.remove` ниже.
//  * Команды, чьих обработчиков ещё не существует, НЕ заводятся заглушками — они приезжают со
//    своими шагами. Раздел, в котором нет ни одной команды, просто не рендерится (buildMenuModel).
//    NP3.4 привёл настоящие обработчики «Сохранить как…» и «Переименовать…», NP3.3 — «Новый»,
//    NP5.2 — «Добавить голос…» и «Удалить…», NP5.3 — «Дублировать», NP6.1 — «Добавить после».
//    Дерево NP-D10 с этим заполнено целиком: ненаписанных команд в нём не осталось.
import { computed, type ComputedRef } from 'vue'
import type { MenuNode } from '../components/app-menu/menu-node'

/** NP-D10: разделы меню. Порядок объявления — порядок в дереве (см. EDITOR_COMMAND_GROUPS). */
export type EditorCommandGroupId = 'file' | 'project' | 'voice' | 'point'

/**
 * NP-D10, дерево меню: `Файл` · `Проект` · `Голос: <имя>` · `Точка: №N`. Порядок принадлежит
 * модулю, а не вызывающему: иначе «разделы в нужном порядке» было бы свойством AudioPage.vue,
 * которое нечем проверить.
 */
export const EDITOR_COMMAND_GROUPS: readonly EditorCommandGroupId[] = ['file', 'project', 'voice', 'point']

/** NP-D10: одна команда редактора. `enabled()` — единственная форма годности; инверсию в
 *  `MenuNode.disabled` делает buildMenuModel, ровно в одном месте. */
export interface EditorCommand {
  readonly id: string
  readonly labelKey: string
  readonly icon?: string
  readonly group: EditorCommandGroupId
  readonly enabled: () => boolean
  readonly run: () => void
}

/** Адрес точки, к которой относится раздел «Точка» (структурно — `GTrackSelection`). */
export interface EditorPointRef {
  readonly laneId: number
  readonly voiceId: number
  readonly pointIndex: number
}

/**
 * Жгут реестра: ВСЁ, что реестр знает о живом редакторе, приходит сюда геттерами и функциями.
 * Так модуль остаётся свободным от Vue-синглтонов и алиаса `@panel` (он не резолвится в `bun test`
 * — там нет tsconfig, и алиасные импорты переживают прогон только как `import type`), а значит
 * реестр можно строить в юните на подставных зависимостях и проверять предикаты, а не разметку.
 */
export interface EditorCommandDeps {
  /** Расписание открыто (иначе документных команд нет). */
  readonly hasSchedule: () => boolean
  /**
   * NP3.4: у ТЕКУЩЕГО документа есть проект на сервере (`useProject().currentProject !== null`).
   *
   * Отдельным вопросом от `hasSchedule`, а не «и так понятно»: расписание живёт в клиенте, а обе
   * ручки этого шага адресуются проекту ПО id, которого без ответа сервера просто нет (проект не
   * завёлся — старый сервер, отказ сети). Пункт, который «нажимается» и отвечает «проект ещё не
   * открыт», честнее сделать серым.
   */
  readonly hasProject: () => boolean
  /** Экспорт возможен для текущего файла. */
  readonly canExport: () => boolean
  /** NP-D12: дорожка текущего голоса — адресат «Свойств голоса»; null — текущего голоса нет. */
  readonly currentVoiceLaneId: () => number | null
  /**
   * NP5.2 (NP-D12): сам ТЕКУЩИЙ голос. Спрашивается отдельно от его дорожки, и это не дубль:
   * «Свойства» правят ДОРОЖКУ (редактор дорожки, TE2.1), а «Удалить…» уносит ГОЛОС. Сегодня оба
   * ответа появляются и исчезают вместе, но сводить разрушающую команду к чужому адресу значило бы
   * записать это совпадение как правило — а голос без дорожки в модели представим (`addVoice` с
   * `lane: null`, шумовые голоса корпуса GT-D13).
   */
  readonly currentVoiceId: () => number | null
  /** Выбранная точка; null — точка не выбрана. */
  readonly selectedPoint: () => EditorPointRef | null
  /** GT3.7: голос сгенерирован (preparse) — его точки не правятся, пока он не «распечён». */
  readonly isVoiceLocked: (aVoiceId: number) => boolean
  readonly openFile: () => void
  readonly openExport: () => void
  readonly openScheduleProps: () => void
  /**
   * NP3.3 (NP-D3): «Проект→Новый». Что он сделает — переключит на noname, спросит о данных или
   * скажет, что не знает, где noname, — решает стор `stores/project-new` по чистому правилу;
   * реестру знать об этом нечего.
   */
  readonly newProject: () => void
  /** NP3.4 (NP-D4): «Сохранить как…» — открыть форму имени. Тот же обработчик зовёт диалог
   *  NP3.3, поэтому он и живёт в сторе `stores/project-name`, а не внутри пункта меню. */
  readonly saveProjectAs: () => void
  /** NP3.4 (NP-D5): «Переименовать…». У noname ведёт в ту же копию — решает `planProjectNameAction`. */
  readonly renameProject: () => void
  /**
   * NP5.2 (NP-D8): «Добавить голос…» — ОТКРЫТЬ диалог создания, а не создать голос. Что владелец
   * в нём наберёт, реестру знать нечего; голос в модель кладёт обработчик `create(spec)` хозяина.
   */
  readonly addVoice: () => void
  /**
   * NP5.2 (NP-D13): «Удалить…». Подтверждение «только при наличии точек» ведёт ХОЗЯИН, а не реестр:
   * вопрос — это окно (Quasar Dialog), которого у чистого модуля нет и быть не должно. Здесь
   * остаётся АДРЕС: команда обязана назвать голос, а не предоставить обработчику гадать.
   */
  readonly removeVoice: (aVoiceId: number) => void
  /**
   * NP5.3 (NP-D6: «voice-duplicate = voice-add с копией»): «Дублировать». Как и «Удалить…», команда
   * несёт АДРЕС — тот же текущий голос (NP-D12), — а не предоставляет обработчику его угадывать.
   * Имя копии реестру не принадлежит: суффикс — слово интерфейса, и выбирает его хозяин жеста
   * (`duplicateVoiceDescription` + подпись локали), потому что реестр не умеет и не должен уметь
   * переводить. С NP7.10 (NP-D37) хозяин по этой команде ОТКРЫВАЕТ диалог создания голоса в режиме
   * дублирования — реестру это безразлично: он по-прежнему отдаёт только адрес.
   */
  readonly duplicateVoice: (aVoiceId: number) => void
  readonly openVoiceProps: (aLaneId: number) => void
  readonly addLane: () => void
  readonly openPointProps: (aPoint: EditorPointRef) => void
  /**
   * NP6.1 (NP-D15): «Добавить после». Как «Удалить…» и «Дублировать», команда несёт АДРЕС точки, а
   * не предоставляет обработчику угадывать его: у жеста три входа (кнопка панели точки, Append
   * таблицы и этот пункт), и каждый адресуется по-своему — панель своей целью, таблица голосом,
   * меню выбранной точкой. Само ПРАВИЛО шага при этом одно на всех и живёт не здесь: реестру о
   * серединах, интервалах и умолчаниях знать нечего.
   */
  readonly addPointAfter: (aPoint: EditorPointRef) => void
  readonly removeSelectedPoint: () => void
}

/**
 * Реестр как данные. Порядок внутри раздела — порядок этого массива.
 *
 * Состав — только то, у чего СЕГОДНЯ есть настоящий обработчик (NP4.1, граница шага):
 *  * `file.*` — команды, перенесённые из прежнего литерала AudioPage без смены id, чтобы MRU
 *    (MR3.1, список хранится по id листа) пережил перестройку меню.
 *  * `project.new` — NP3.3 (NP-D3), ПЕРВАЯ в разделе; см. ниже, почему она единственная здесь без
 *    предиката.
 *  * `project.saveAs` / `project.rename` — NP3.4 (NP-D4/NP-D5). Стоят ПЕРЕД `project.props`, и это
 *    не вкусовщина: NP-D10 задаёт порядок раздела дословно — «Проект {Новый, Сохранить как…,
 *    Переименовать…, Свойства проекта, Добавить голос…}», а порядок внутри раздела и есть порядок
 *    ЭТОГО массива.
 *  * `project.props` — «Свойства проекта»: бывшая `file.props`, переехавшая в раздел «Проект» со
 *    сменой id и подписи (NP3.5, NP-D10).
 *  * `project.addVoice` — NP5.2 (NP-D8/NP-D10), ПОСЛЕДНЯЯ в разделе: открыть «Диалог создания
 *    голоса». Её же читает кнопка тулбара «Добавить голос…» (NP-D10: «тулбар-кнопки новых команд
 *    читают реестр») — реестр приходит в TracksPanel объявленным пропом `commands`.
 *  * `voice.props` — открыть редактор дорожки текущего голоса (та же панель, что и иконка в шапке
 *    дорожки).
 *  * `voice.duplicate` — NP5.3 (NP-D6/NP-D10), ВТОРАЯ в разделе: копия ТЕКУЩЕГО голоса. Второго
 *    входа в этот жест нет (в отличие от «Удалить…»): NP-D10 называет его только в меню.
 *  * `voice.remove` — NP5.2 (NP-D13): удалить ТЕКУЩИЙ голос. Второй вход в тот же жест — «Удалить
 *    голос» в выпадашке дорожки (владелец п.11: «удаление — в заголовке дорожки и в меню»), и
 *    адресат у него СВОЙ (голос той дорожки, `laneRemovalVoiceId`), поэтому через реестр он не
 *    ходит: одна команда — один адрес.
 *  * `voice.addLane` — `addLane()` из use-gtrack-lanes (та же команда, что и «+» в тулбаре).
 *  * `point.props` / `point.addAfter` / `point.remove` — панель «Параметры точки», «Добавить после»
 *    (NP6.1, NP-D15: тот же оп, что у кнопки панели точки и у Append таблицы) и удаление выбранной
 *    точки (`removeSelectedPoint`, та же операция, что у Delete в TRACKS_HOTKEYS).
 */
export function buildEditorCommands(aDeps: EditorCommandDeps): readonly EditorCommand[] {
  // GT3.7 / GT3.6: обе команды раздела «Точка» упираются в одно и то же — есть выбранная точка И
  // её голос редактируем. Для сгенерированного голоса TracksPanel вместо открытия панели предлагает
  // «сделать редактируемым» (нужны Quasar+i18n, которых у меню нет), а removeSelectedPoint просто
  // вернул бы false — то есть пункт бы «нажимался» и молча ничего не делал. Честнее серый.
  const editablePoint = (): EditorPointRef | null => {
    const point = aDeps.selectedPoint()
    if (point === null || aDeps.isVoiceLocked(point.voiceId)) return null
    return point
  }
  return [
    {
      id: 'file.open',
      labelKey: 'audio.menuOpen',
      icon: 'folder_open',
      group: 'file',
      // Обозреватель файлов открывается всегда — он и есть способ получить документ.
      enabled: () => true,
      run: aDeps.openFile,
    },
    {
      id: 'file.export',
      labelKey: 'audio.export',
      icon: 'download',
      group: 'file',
      enabled: aDeps.canExport,
      run: aDeps.openExport,
    },
    // JF6.4 (владелец 2026-08-03): свойства документа — включая флаг цикличности — живут в
    // отдельном диалоге; пункт меню открывает ту же панель, что и кнопка тулбара.
    //
    // NP3.5 (NP-D10, владелец п.3: «В меню должен появиться пункт Проект. В него нужно перенести из
    // меню файл "Свойства расписания"»): команда переехала в раздел «Проект» и получила подпись
    // «Свойства проекта» — слово «расписание» в интерфейсе больше не звучит (NP-D11). Панель та же
    // (ScheduleSettingsDialog), обработчик тот же; сменились раздел, id и ключ подписи. Старый id
    // 'file.props', лежащий у владельца в MRU (localStorage), молча выпадает из списка недавних —
    // см. resolveMruNodes; это правило заперто в editor-commands.test.ts, а не отдано случаю.
    // NP3.4 (NP-D4/NP-D5): обе команды ПЕРЕД «Свойствами проекта» — порядок раздела задан NP-D10.
    // Годность у них общая и двойная: документ расписания открыт И у него есть проект на сервере.
    // Первое — про то, что переименовывать есть что; второе — про то, что есть чем: обе ручки
    // адресуются проекту по id.
    // NP3.3 (NP-D3): «Новый» — ПЕРВЫЙ пункт раздела, и ЕДИНСТВЕННЫЙ в нём без предиката годности.
    //
    // Это не недосмотр, а то же соображение, по которому всегда жив «Открыть…»: «Новый» И ЕСТЬ
    // способ получить чистый документ, и гасить его нечем — он осмыслен и когда открыт чужой файл
    // (переключит на noname), и когда не открыто ничего. Единственное, чего ему может не хватать, —
    // ПУТЬ noname (старт отказал, старая сборка сервера); серый пункт в этом случае молчал бы о
    // причине, а команда о ней говорит (NP-D3, ветка `unknown-noname`).
    {
      id: 'project.new',
      labelKey: 'audio.menuProjectNew',
      icon: 'note_add',
      group: 'project',
      enabled: () => true,
      run: aDeps.newProject,
    },
    {
      id: 'project.saveAs',
      labelKey: 'audio.menuProjectSaveAs',
      icon: 'save_as',
      group: 'project',
      enabled: () => aDeps.hasSchedule() && aDeps.hasProject(),
      run: aDeps.saveProjectAs,
    },
    {
      id: 'project.rename',
      labelKey: 'audio.menuProjectRename',
      icon: 'drive_file_rename_outline',
      group: 'project',
      enabled: () => aDeps.hasSchedule() && aDeps.hasProject(),
      run: aDeps.renameProject,
    },
    {
      id: 'project.props',
      labelKey: 'audio.projectPropsTitle',
      icon: 'tune',
      group: 'project',
      enabled: aDeps.hasSchedule,
      run: aDeps.openScheduleProps,
    },
    // NP5.2 (NP-D10, порядок раздела дословно: «Проект {Новый, Сохранить как…, Переименовать…,
    // Свойства проекта, Добавить голос…}»): «Добавить голос…» — ПОСЛЕДНЯЯ в разделе, и раздел на
    // этом закрыт. Годность — только `hasSchedule`: голос кладётся в РАСПИСАНИЕ, которое живёт в
    // клиенте, и проект на сервере ей (в отличие от «Сохранить как…»/«Переименовать…») не нужен.
    {
      id: 'project.addVoice',
      labelKey: 'audio.menuProjectAddVoice',
      icon: 'person_add',
      group: 'project',
      enabled: aDeps.hasSchedule,
      run: aDeps.addVoice,
    },
    {
      id: 'voice.props',
      labelKey: 'audio.menuVoiceProps',
      icon: 'edit_note',
      group: 'voice',
      enabled: () => aDeps.currentVoiceLaneId() !== null,
      run: () => {
        const laneId = aDeps.currentVoiceLaneId()
        if (laneId === null) return
        aDeps.openVoiceProps(laneId)
      },
    },
    // NP5.3 (NP-D10: «Голос: <имя> {Свойства, Дублировать, Удалить…, Добавить дорожку}»):
    // «Дублировать» — ВТОРАЯ в разделе, ровно в том месте, которое NP5.2 оставил ей пустым. Врезка
    // соседей не тронула: порядок раздела и есть порядок ЭТОГО массива.
    //
    // Годность — та же, что у «Удалить…» (`currentVoiceId !== null`), и это не копия ради
    // симметрии: обе команды адресуют ГОЛОС целиком, а не дорожку, в которой он показан
    // («Свойства» правят дорожку и потому спрашивают `currentVoiceLaneId`). Голос без дорожки в
    // модели представим, и дублировать такой — законно.
    //
    // ПРЕПАРСНЫЙ ГОЛОС НЕ ИСКЛЮЧЁН, в отличие от команд раздела «Точка»: замок GT3.7 защищает
    // ТОЧКИ генератора от правки, а копирование ничего не правит — модель говорит об этом прямо
    // («дубликат генераторного голоса — обычный голос: его точки уже конкретны, GT-D9 развернул их
    // при загрузке, и ничто не связывает копию с узлом генератора в файле»).
    {
      id: 'voice.duplicate',
      labelKey: 'audio.menuVoiceDuplicate',
      // Иконка обязана быть уникальной ВНУТРИ раздела: пробы uitest адресуют пункт именно ею.
      icon: 'content_copy',
      group: 'voice',
      enabled: () => aDeps.currentVoiceId() !== null,
      run: () => {
        const voiceId = aDeps.currentVoiceId()
        if (voiceId === null) return
        aDeps.duplicateVoice(voiceId)
      },
    },
    // NP5.2 (NP-D10): «Удалить…» стоит между «Дублировать» и «Добавить дорожку».
    //
    // ПОСЛЕДНИЙ ГОЛОС УДАЛЯТЬ МОЖНО (NP-D13 дословно), поэтому здесь нет ни счётчика голосов, ни
    // «а останется ли хоть один»: расписание без голосов — законное состояние (NP-D19), а отмена
    // у жеста есть всегда — она в журнале (шаг voice-remove, NP-D6).
    {
      id: 'voice.remove',
      labelKey: 'audio.menuVoiceRemove',
      icon: 'person_remove',
      group: 'voice',
      enabled: () => aDeps.currentVoiceId() !== null,
      run: () => {
        const voiceId = aDeps.currentVoiceId()
        if (voiceId === null) return
        aDeps.removeVoice(voiceId)
      },
    },
    {
      id: 'voice.addLane',
      labelKey: 'audio.menuAddLane',
      icon: 'add',
      group: 'voice',
      // GT2.2: «+ дорожка» в тулбаре живёт под тем же условием (кнопка видна только для gnaural), а
      // дорожки без документа некуда и незачем добавлять — их раскладка пишется в секцию проекта.
      enabled: aDeps.hasSchedule,
      run: aDeps.addLane,
    },
    {
      id: 'point.props',
      labelKey: 'audio.menuPointProps',
      icon: 'tune',
      group: 'point',
      enabled: () => editablePoint() !== null,
      run: () => {
        const point = editablePoint()
        if (point === null) return
        aDeps.openPointProps(point)
      },
    },
    // NP6.1 (NP-D10: «Точка: №N {Свойства, Добавить после, Удалить}»): «Добавить после» — ВТОРАЯ в
    // разделе, ровно в то место, которое NP4.1 оставил ей пустым. Порядок раздела и есть порядок
    // этого массива, поэтому врезка стоит между соседями, а не приписана в хвост.
    //
    // Годность — ТА ЖЕ `editablePoint()`, что у соседей, и по той же причине: жест адресован точке,
    // а точки сгенерированного (preparse) голоса не правятся, пока он не «распечён» (GT3.7). Отказ
    // владелец увидит серым пунктом, а не «нажалось и ничего не произошло».
    //
    // Пустой голос и последняя точка пунктом НЕ ИСКЛЮЧЕНЫ, в отличие от прежней кнопки инспектора:
    // в этом и состоит NP-D15 — и то и другое теперь законные случаи правила шага.
    {
      id: 'point.addAfter',
      labelKey: 'audio.menuPointAddAfter',
      // Иконка обязана быть уникальной ВНУТРИ раздела (пробы uitest адресуют пункт именно ею), и
      // она же стоит на кнопке «Добавить точку →» в панели точки — один жест, один значок.
      icon: 'add',
      group: 'point',
      enabled: () => editablePoint() !== null,
      run: () => {
        const point = editablePoint()
        if (point === null) return
        aDeps.addPointAfter(point)
      },
    },
    {
      id: 'point.remove',
      labelKey: 'audio.menuPointRemove',
      icon: 'delete',
      group: 'point',
      enabled: () => editablePoint() !== null,
      run: aDeps.removeSelectedPoint,
    },
  ]
}

/**
 * NP-D10: Vue-сторона реестра. Список команд НЕ меняется во время работы (команды замыкают
 * геттеры, а не значения), поэтому computed здесь — честная памятка: он посчитается один раз и
 * останется. Меняются только ответы `enabled()` и подписи разделов, а их читают при отрисовке.
 */
export function useEditorCommands(aDeps: EditorCommandDeps): ComputedRef<readonly EditorCommand[]> {
  return computed(() => buildEditorCommands(aDeps))
}

/** Заголовок раздела меню: подпись (с подстановкой — «Голос: {name}», «Точка: №{number}») и
 *  годность раздела целиком (NP-D12: без текущего голоса/точки раздел серый). */
export interface EditorMenuGroupSpec {
  readonly labelKey: string
  readonly icon?: string
  readonly labelParams?: Record<string, string | number>
  readonly enabled?: () => boolean
}

/**
 * Реестр → дерево меню. Единственное место, где `enabled()` переворачивается в `MenuNode.disabled`,
 * и единственное место, где решается судьба ПУСТОГО раздела: он не рендерится вовсе.
 *
 * Почему именно «не рендерится», а не «серый»: серый раздел — это обещание, что там что-то есть, но
 * сейчас нельзя; раздел «Проект» до NP3.5 был пуст не «сейчас», а вообще, и серая строка с
 * шевроном, которая никогда не раскроется, — тупик. Условие проверяется по ДЕТЯМ, а не по списку
 * разделов, поэтому шагу NP3.5 хватило добавить в реестр `project.props` — дерево он не трогал, и
 * так же обойдутся остальные команды раздела (NP3.3/NP3.4/NP5.2).
 *
 * `aTrailing` — одиночные листья хвоста («Настройки», «Выход» из NP-D10). Они не принадлежат ни
 * одному разделу и не имеют предиката, поэтому остаются узлами: поле `group` у них было бы ложью,
 * а `noMru` (нужный «Выходу») — полем команды, которое больше никому не нужно.
 *
 * `aHostItems` — пункты ХОСТА (gnauralcity GCY2.2, форма расширения «пункты меню», GCY-D18/GCY-D7):
 * то, что хост передал опцией `menuItems` плагина (`../plugin.ts`). Они встают после разделов
 * редактора и ПЕРЕД хвостом страницы, чтобы «Выход» оставался последним. Модуль не знает, что это
 * за пункты; без них дерево ровно прежнее.
 */
export function buildMenuModel(
  aCommands: readonly EditorCommand[],
  aGroups: Readonly<Record<EditorCommandGroupId, EditorMenuGroupSpec>>,
  aTrailing: readonly MenuNode[] = [],
  aHostItems: readonly MenuNode[] = [],
): MenuNode[] {
  const nodes: MenuNode[] = []
  for (const groupId of EDITOR_COMMAND_GROUPS) {
    const children = aCommands.filter((aCommand) => aCommand.group === groupId).map(commandToMenuNode)
    if (children.length === 0) continue
    const spec = aGroups[groupId]
    const groupEnabled = spec.enabled
    nodes.push({
      id: groupId,
      labelKey: spec.labelKey,
      icon: spec.icon,
      labelParams: spec.labelParams,
      children,
      ...(groupEnabled === undefined ? {} : { disabled: () => !groupEnabled() }),
    })
  }
  return [...nodes, ...aHostItems, ...aTrailing]
}

/** Лист меню = команда: id совпадает (на нём держится MRU), годность инвертируется здесь. */
function commandToMenuNode(aCommand: EditorCommand): MenuNode {
  return {
    id: aCommand.id,
    labelKey: aCommand.labelKey,
    icon: aCommand.icon,
    run: aCommand.run,
    disabled: () => !aCommand.enabled(),
  }
}

/**
 * MR3.1: плоский указатель «id листа → лист». Переехал сюда из AudioPage вместе с деревом — MRU
 * хранит ИМЕНА команд, и то, что устаревшее имя молча выпадает (`file.props`, переименованная в
 * NP3.5 в `project.props`; команда, снятая с производства), — правило, а не случайность.
 */
export function collectMenuLeaves(
  aNodes: readonly MenuNode[],
  aAcc: Map<string, MenuNode> = new Map(),
): Map<string, MenuNode> {
  for (const node of aNodes) {
    if (node.children !== undefined) collectMenuLeaves(node.children, aAcc)
    if (node.run !== undefined) aAcc.set(node.id, node)
  }
  return aAcc
}

/** MR3.1: сохранённые id → листья меню, в порядке списка. Неизвестный id и лист с `noMru`
 *  выпадают молча — список недавних не обязан объяснять, почему команды больше нет. */
export function resolveMruNodes(
  aIds: readonly string[],
  aById: ReadonlyMap<string, MenuNode>,
): MenuNode[] {
  return aIds
    .map((aId) => aById.get(aId))
    .filter((aNode): aNode is MenuNode => aNode !== undefined && aNode.noMru !== true)
}

// new-project NP3.1 (NP-D16, NP-D23, PR-D13, NP-D20) — подсистема Настроек «Новый проект».
//
// ЧТО ЭТО. Шесть чисел, из которых собирается единственный голос нового проекта: длительность,
// базовая частота, частота биений, громкости L/R и тип голоса. Один и тот же объект уезжает в
// `create-default`/`reset-default` (NP-D2/NP-D3) и в ручку хранения (NP-D20) — форма объявлена один
// раз в `project-api.ts` (`NewProjectDefaults`), здесь живут только ЗНАЧЕНИЯ и правила их проверки.
//
// ГДЕ ОНИ ЖИВУТ. PR-D13: глобальные умолчания — в localStorage клиента, не в проекте. Сервер своих
// НЕ ЗНАЕТ (`server/noname-template.ts`: «здесь нет ни одной константы длительности, частоты или
// громкости»), поэтому эта константа — единственный источник правды на обе стороны.
import { computed, reactive, ref, watch } from 'vue'
import { defineStore } from 'pinia'

import { VOICE_TYPES, voiceTypeIndexByName } from '../composables/voice-types'
import { viewKey } from '../view-keys'
import {
  describeProjectApiFailure,
  projectApi,
  type NewProjectDefaults,
  type ProjectApiFailure,
} from '../project-api'

/** PR-D13: ключ глобальных умолчаний. Не per-path: они про СОЗДАНИЕ проекта, а не про открытый. */
// GCY4.3: the host's name (`<prefix>new-project-defaults`, MindWave 'mindwave-new-project-defaults').
const STORAGE_KEY = (): string => viewKey('new-project-defaults')

/**
 * NP-D23 — ЕДИНСТВЕННОЕ место, где эти шесть значений названы числами. Источник — СЛОВО ВЛАДЕЛЬЦА
 * (2026-09-16, «Классические 100/10/0,5»), а не движок, и это проверено, а не предположено:
 * констант умолчаний голоса в Pascal НЕТ. В `cli/core/GnauralSchedule.pas` есть только общая
 * громкость (`FoverallVolLeft/Right := 1.0`, :304-305 и :910-911) и нулевой фолбэк разбора
 * (`parseFloat`, :339-343 — `TryStrToFloat` не смог, значит 0.0); ни одной строки, создающей голос
 * со своими basefreq/beatfreq/громкостями, в движке не существует — он расписание только ЧИТАЕТ и
 * рендерит. Поэтому оговорка NP-D16 «сверить с умолчаниями движка» неисполнима и заменена NP-D23.
 *
 * Тип голоса берётся ИЗ ТАБЛИЦЫ движка по имени, а не литеральным нулём: номер принадлежит
 * `VOICE_TYPES` (NP-D8), и вторая запись того же номера здесь — ровно тот способ, которым копия
 * начинает врать про движок (см. `PCM_TYPE_INDEX` в voice-types.ts, заведённый по этой же причине).
 */
export const DEFAULT_NEW_PROJECT_DEFAULTS: NewProjectDefaults = {
  durationSec: 60,
  baseFreq: 100,
  /** ПОЛНАЯ частота биений — как атрибут `beatfreq` и как её показывает редактор; модель хранит
   *  половину, деление на 2 делает сервер (NP-D23). */
  beatFreq: 10,
  volL: 0.5,
  volR: 0.5,
  voiceTypeIndex: voiceTypeIndexByName('binaural'),
}

/**
 * Пауза перед отправкой на сервер. Та же и по той же причине, что `SECTION_PUT_DEBOUNCE_MS` в
 * use-project.ts: поле Настроек правится КЛАВИШАМИ, и без паузы «100» — это три запроса и три
 * записи в SQLite вместо одной. Сохранение в localStorage паузы НЕ ждёт (см. watch ниже): оно
 * синхронное и дешёвое, а потеря его при падении окна стоит дороже сэкономленной записи.
 */
export const NEW_PROJECT_DEFAULTS_PUT_DEBOUNCE_MS = 500

type MutableNewProjectDefaults = { -readonly [K in keyof NewProjectDefaults]: NewProjectDefaults[K] }

const isRecord = (aValue: unknown): aValue is Record<string, unknown> =>
  typeof aValue === 'object' && aValue !== null && !Array.isArray(aValue)

/** Число или `null`. Отдельно, чтобы «поля нет», «поле не число» и «поле NaN/Infinity» проверялись
 *  одним правилом: все три одинаково негодны и одинаково отвергаются сервером (NP2.1). */
const finiteNumberOrNull = (aValue: unknown): number | null =>
  typeof aValue === 'number' && Number.isFinite(aValue) ? aValue : null

interface FieldRule {
  /** Годится ли значение КАК ЕСТЬ. */
  readonly accepts: (aValue: unknown) => boolean
  /** Ближайшее допустимое для КОНЕЧНОГО числа. Не-число сюда не доходит (см. clamp-функцию ниже). */
  readonly nearest: (aValue: number) => number
}

/**
 * Границы полей — ТЕ ЖЕ, что у `checkNewProjectDefaults` на сервере, и по тем же причинам:
 * длительность строго положительна (иначе вторая точка совпала бы с первой, NP-D21); частоты
 * неотрицательны, ноль законен (шум и PCM пишут `basefreq="0" beatfreq="0"`), верхняя граница не
 * выдумывается; громкости в [0, 1] — это диапазон самого формата; тип голоса сверяется ПО ТАБЛИЦЕ
 * движка, а не с литеральным 0..6, чтобы восьмой тип не потребовал правки ещё и здесь.
 *
 * Границы здесь не для того, чтобы «продублировать сервер»: они держат ИНВАРИАНТ стора — негодного
 * значения в нём не бывает, поэтому уходящий на сервер PUT не может получить 400 ни при каком
 * содержимом localStorage и ни при каком наборе с клавиатуры.
 *
 * ДВА ВЫХОДА из одних границ, и это различие намеренное (см. две функции под таблицей):
 *   * `accepts` — для ХРАНИЛИЩА: источник недоверенный, негодное просто заменяется умолчанием;
 *   * `nearest` — для ВВОДА ВЛАДЕЛЬЦА: ввод это намерение, и его зажимают к ближайшему допустимому.
 *
 * `nearest` у `durationSec` и `voiceTypeIndex` отдаёт умолчание, а не границу, и по разным причинам:
 * у длительности граница ОТКРЫТАЯ (> 0), ближайшего допустимого к нулю просто не существует, а
 * выдуманная эпсилон была бы числом из ниоткуда; у типа голоса допустимые значения — не отрезок, а
 * ПЕРЕЧЕНЬ, «ближе» в нём не определено (и поле это выбирается списком, набрать в него нельзя).
 */
const FIELD_RULES: { readonly [K in keyof NewProjectDefaults]: FieldRule } = {
  durationSec: {
    accepts: (aValue) => (finiteNumberOrNull(aValue) ?? 0) > 0,
    nearest: (aValue) => (aValue > 0 ? aValue : DEFAULT_NEW_PROJECT_DEFAULTS.durationSec),
  },
  baseFreq: {
    accepts: (aValue) => (finiteNumberOrNull(aValue) ?? -1) >= 0,
    nearest: (aValue) => Math.max(0, aValue),
  },
  beatFreq: {
    accepts: (aValue) => (finiteNumberOrNull(aValue) ?? -1) >= 0,
    nearest: (aValue) => Math.max(0, aValue),
  },
  volL: {
    accepts: (aValue) => { const n = finiteNumberOrNull(aValue); return n !== null && n >= 0 && n <= 1 },
    nearest: (aValue) => Math.min(1, Math.max(0, aValue)),
  },
  volR: {
    accepts: (aValue) => { const n = finiteNumberOrNull(aValue); return n !== null && n >= 0 && n <= 1 },
    nearest: (aValue) => Math.min(1, Math.max(0, aValue)),
  },
  voiceTypeIndex: {
    accepts: (aValue) => {
      const n = finiteNumberOrNull(aValue)
      return n !== null && VOICE_TYPES.some((aType) => aType.index === n)
    },
    nearest: (aValue) =>
      VOICE_TYPES.some((aType) => aType.index === aValue) ? aValue : DEFAULT_NEW_PROJECT_DEFAULTS.voiceTypeIndex,
  },
}

/** Имя одного из шести полей — чтобы вкладка перечисляла поля, а не строки. */
export type NewProjectDefaultsField = keyof NewProjectDefaults

const FIELD_KEYS = Object.keys(FIELD_RULES) as NewProjectDefaultsField[]

/**
 * ВХОД ИЗ ХРАНИЛИЩА (PR-D13, «применить умолчания, не сеять») на уровне ПОЛЯ: негодное или
 * недостающее поле заменяется своим умолчанием NP-D23, а не роняет стор и не тянет за собой
 * соседние. Зажима здесь НЕТ намеренно: localStorage — источник недоверенный (чужая сборка, ручная
 * правка, обрезанная запись), и «volL: 5» в нём это не «владелец хотел погромче», а мусор;
 * зажать его к 1 значило бы выдать мусор за намерение.
 */
const storedFieldOrDefault = <K extends keyof NewProjectDefaults>(
  aKey: K,
  aValue: unknown,
): NewProjectDefaults[K] =>
  (FIELD_RULES[aKey].accepts(aValue) ? (aValue as number) : DEFAULT_NEW_PROJECT_DEFAULTS[aKey]) as NewProjectDefaults[K]

/**
 * ВХОД ОТ ВЛАДЕЛЬЦА: ввод — это намерение, поэтому он ЗАЖИМАЕТСЯ к ближайшему допустимому, а не
 * подменяется умолчанием (набрал 5 в громкости — получит 1, а не 0.5). Форма та же, что у канона
 * настроек спектрограммы (`composables/spectrogram-settings-fields.ts:42`, `clamp`), и зовётся она
 * там из того же места — `@blur` поля.
 *
 * Не-число (пустое поле, «-», «1e») ближайшего допустимого не имеет — тогда умолчание поля.
 */
export function clampNewProjectDefaultsField<K extends keyof NewProjectDefaults>(
  aKey: K,
  aValue: unknown,
): NewProjectDefaults[K] {
  const parsed = typeof aValue === 'string' ? Number(aValue.trim() === '' ? Number.NaN : aValue) : aValue
  const n = finiteNumberOrNull(parsed)
  if (n === null) return DEFAULT_NEW_PROJECT_DEFAULTS[aKey]

  return FIELD_RULES[aKey].nearest(n) as NewProjectDefaults[K]
}

/**
 * Годится ли набранное КАК ЕСТЬ — то есть можно ли отдать его в стор, не дожидаясь потери фокуса.
 * Это и есть правило вкладки: допустимое уходит в стор на лету (правка не потеряется, если диалог
 * закроют не сняв фокус), недопустимое живёт в локальной копии поля до `@blur` и там зажимается —
 * иначе пустое поле прыгало бы к умолчанию на каждом нажатии.
 */
export const acceptsNewProjectDefaultsInput = (aKey: keyof NewProjectDefaults, aValue: unknown): boolean => {
  const parsed = typeof aValue === 'string' ? Number(aValue.trim() === '' ? Number.NaN : aValue) : aValue
  return FIELD_RULES[aKey].accepts(parsed)
}

/** Слить сохранённое с умолчаниями по полям. Не-объект (в том числе null после битого JSON) —
 *  это просто «сохранённого нет»: получаются чистые умолчания. */
export function mergeStoredNewProjectDefaults(aStored: unknown): NewProjectDefaults {
  const record = isRecord(aStored) ? aStored : {}
  const merged = {} as MutableNewProjectDefaults
  for (const key of FIELD_KEYS) {
    merged[key] = storedFieldOrDefault(key, record[key])
  }

  return merged
}

function loadStoredDefaults(): NewProjectDefaults {
  try {
    const raw = localStorage.getItem(STORAGE_KEY())
    return mergeStoredNewProjectDefaults(raw === null ? null : (JSON.parse(raw) as unknown))
  } catch {
    // Хранилища нет (детачед-окно, приватный режим) или в нём не JSON — умолчания, не отказ.
    return { ...DEFAULT_NEW_PROJECT_DEFAULTS }
  }
}

function persistDefaults(aDefaults: NewProjectDefaults): void {
  try {
    localStorage.setItem(STORAGE_KEY(), JSON.stringify(aDefaults))
  } catch {
    // storage unavailable -> ignore
  }
}

/** Состояние знания сервера об умолчаниях. Отдельным значением, а не булевым флагом: «ещё не
 *  ответил» и «отказал» — разные вещи для будущего сообщения UI (NP3.2-NP3.4). */
export type NewProjectDefaultsSyncState = 'pending' | 'synced' | 'failed'

/**
 * NP3.1: умолчания нового проекта — стор Настроек и ЕДИНСТВЕННЫЙ их источник в программе.
 *
 * Отправка серверу живёт ЗДЕСЬ, а не в отдельном композабле или в компоненте вкладки, по двум
 * причинам. Первая: «при старте» обязано быть свойством самих умолчаний, а не того, кто вспомнит
 * позвать — NP-D20 требует, чтобы сервер знал их ДО первого рендера расписания, а вкладку Настроек
 * владелец может не открыть никогда. Вторая: «при каждой смене» — тот же самый watch, что пишет в
 * localStorage; два watch'а в двух файлах разъедутся ровно так, как описано в NP-D16.
 *
 * Отказ отправки НЕ БРОСАЕТСЯ И НЕ ОБРЫВАЕТ создание стора (память «Новая ручка ломает mounted»):
 * `/api/new-project-defaults` — новый маршрут, и сервер прошлой сборки отвечает на него 404 «API
 * route not found». Такой отказ становится состоянием `failed` с видом `route-missing`, то есть
 * «сервер умолчаний не знает» — это и покажет UI, когда дойдёт до сообщения.
 */
export const useNewProjectDefaultsStore = defineStore('new-project-defaults', () => {
  const defaults = reactive<MutableNewProjectDefaults>(loadStoredDefaults())

  const syncState = ref<NewProjectDefaultsSyncState>('pending')
  const syncFailure = ref<ProjectApiFailure | null>(null)
  /** Сервер подтвердил, что подставит в рендер именно эти умолчания (NP-D20). */
  const serverKnowsDefaults = computed(() => syncState.value === 'synced')

  let pendingTimer: ReturnType<typeof setTimeout> | null = null
  // Отправки могут перекрыться (быстрая правка поверх медленного ответа). Итог засчитывается только
  // у САМОЙ СВЕЖЕЙ: иначе поздний ответ старого запроса перезаписал бы результат нового — и «failed»
  // от отменённой правки погасил бы честный «synced».
  let syncSeq = 0

  /** Отправить немедленно. Отказ не бросается: он становится состоянием. */
  async function syncToServer(): Promise<void> {
    const snapshot: NewProjectDefaults = { ...defaults }
    syncSeq += 1
    const seq = syncSeq
    syncState.value = 'pending'

    try {
      await projectApi.putNewProjectDefaults(snapshot)
      if (seq !== syncSeq) return
      syncState.value = 'synced'
      syncFailure.value = null
    } catch (error) {
      if (seq !== syncSeq) return
      syncState.value = 'failed'
      syncFailure.value = describeProjectApiFailure(error)
      console.warn('[new-project-defaults] умолчания не доехали до сервера:', syncFailure.value.message)
    }
  }

  function scheduleServerSync(aDelayMs = NEW_PROJECT_DEFAULTS_PUT_DEBOUNCE_MS): void {
    if (pendingTimer !== null) clearTimeout(pendingTimer)
    pendingTimer = setTimeout(() => {
      pendingTimer = null
      void syncToServer()
    }, aDelayMs)
  }

  // ПРИ КАЖДОЙ СМЕНЕ: хранилище сразу, сервер — после паузы (см. константу выше).
  watch(
    defaults,
    () => {
      persistDefaults(defaults)
      scheduleServerSync()
    },
    { deep: true },
  )

  /**
   * ЕДИНСТВЕННЫЙ вход установки поля из интерфейса — и назван так, чтобы семантику нельзя было
   * перепутать с загрузкой: здесь значение ЗАЖИМАЕТСЯ к ближайшему допустимому (ввод — намерение),
   * тогда как пришедшее из localStorage негодное поле заменяется умолчанием (`storedFieldOrDefault`).
   * Безымянного `setField` с двусмысленной семантикой не осталось нарочно: именно такая пара
   * «одно имя, два смысла» и разъезжается при первой правке.
   *
   * Одно действие на все шесть вместо шести почти одинаковых: ключи перечислены один раз
   * (FIELD_RULES), и вкладка правит их одинаково. Значение принимается `unknown` намеренно — из
   * q-input приходит строка, число или null.
   *
   * Возвращает ЗАПИСАННОЕ значение: вкладка приводит к нему свою локальную копию поля, не заводя
   * второго правила о том, каким оно стало.
   */
  function setFieldFromInput<K extends keyof NewProjectDefaults>(aKey: K, aValue: unknown): NewProjectDefaults[K] {
    const next = clampNewProjectDefaultsField(aKey, aValue)
    if (defaults[aKey] !== next) defaults[aKey] = next

    return next
  }

  /** Вернуть все шесть к NP-D23. */
  function resetToDefaults(): void {
    Object.assign(defaults, DEFAULT_NEW_PROJECT_DEFAULTS)
  }

  // ПРИ СТАРТЕ: без паузы. Сервер обязан знать умолчания до первого рендера расписания без конца
  // (NP-D20), и ждать ради этого первой правки Настроек нельзя.
  void syncToServer()

  return {
    defaults,
    syncState,
    syncFailure,
    serverKnowsDefaults,
    setFieldFromInput,
    resetToDefaults,
    syncToServer,
  }
})

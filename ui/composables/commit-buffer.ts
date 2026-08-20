// SPC2.1 (schedule-props-commit, SPC-D1): дисциплина «значение фиксируется по blur или Enter, и
// только так» (QA-I12) — ОДНИМ куском кода на все формы, которые её держат.
//
// До этого она была записана дважды: буферами строк таблицы точек (F-0002/PEC3.1,
// reconcileTableRows + rowBufIsPristine) и буфером имени голоса (F-0027/VNC3.1, TrackEditorView).
// Третья копия под «Свойства расписания» и была бы тем расхождением, о котором правило
// «переиспользовал компонент — переиспользуй и его инварианты»: копии не ломаются одновременно,
// они расходятся молча. Поэтому владельческое «по аналогии с названием голоса» здесь буквально —
// поле расписания и поле имени голоса делят ЭТОТ модуль.
//
// Инварианты, которые модуль обязан держать (каждый оплачен своей находкой):
//  * набор живёт в буфере — ни одного шага журнала до Enter/blur (QA-I12, QA-I04);
//  * повторная фиксация тем же значением — no-op без шага (аналог PEC-D6), Enter и следом уход из
//    поля — ОДИН коммит (pristine, аналог TD3.3: в отсоединённом окне второй коммит прилетал уже
//    после отмены и молча возвращал отменённое);
//  * буфер НЕПОТОПЛЯЕМ для перестроек модели с НЕИЗМЕНИВШИМСЯ значением (VNC-D3) — ровно такая
//    перестройка стирала набор в F-0027, — но честно пересеивается, когда модельное значение
//    ДВИНУЛОСЬ (undo/redo/чужая правка обязаны быть видны в поле);
//  * ключ адресует поле, а не объект: устаревший проваливающийся слушатель Quasar (F-0002) зовёт
//    ту же функцию с тем же ключом, и текущее состояние ищется в момент фиксации.
//
// Значение хранится СТРОКОЙ — тем, что человек набрал. Разбор и клампы (число повторов, громкость)
// делает вызывающий на фиксации, ровно там же, где делал раньше на каждом нажатии.
import { reactive } from 'vue'

/** Незафиксированный набор в одном поле. */
export interface CommitBuf {
  /** Что набрано (сырая строка поля). */
  value: string
  /** Модельное значение, ПОВЕРХ которого начали набирать — тест «модель двинулась под буфером». */
  seededFrom: string
  /** Зафиксировано (или совпало с моделью): буфер больше ничего не защищает и уходит с пересевом. */
  pristine: boolean
}

/**
 * Читатель модельного значения поля. `undefined` = поля больше нет (голос удалён, файл закрыт) —
 * буфер такого ключа выбрасывается пересевом, фиксировать его некуда.
 */
export type CommitModelReader<TKey> = (aKey: TKey) => string | undefined

export interface CommitBuffers<TKey> {
  /** Что показывать в поле: набранное, пока оно есть, иначе значение модели. */
  display: (aKey: TKey) => string
  /** Пришёл ввод: значение уходит в буфер и НЕ в модель. */
  input: (aKey: TKey, aValue: string | number | null) => void
  /**
   * Фиксация (Enter/blur/закрытие поверхности): вернуть значение, которое надо применить, или
   * `null`, если применять нечего — ничего не набрано, уже зафиксировано, или набранное совпало с
   * моделью. Буфер после вызова считается отработавшим (`pristine`), поэтому Enter и следом blur
   * дают ОДИН коммит.
   */
  commit: (aKey: TKey) => string | null
  /** Фиксация всех полей — уход с поверхности целиком (закрытие панели/окна, QA-I23). */
  commitAll: () => { key: TKey; value: string }[]
  /**
   * Пересев после перестройки модели: выбросить буферы, которым больше нечего защищать —
   * поле исчезло, буфер отработал, или модельное значение двинулось под ним. Перестройка с
   * НЕИЗМЕНИВШИМСЯ значением набор не трогает (VNC-D3).
   */
  reseed: () => void
  /** Есть ли незафиксированный набор (для тестов и диагностики). */
  isDirty: (aKey: TKey) => boolean
}

export function useCommitBuffers<TKey>(aModelValueOf: CommitModelReader<TKey>): CommitBuffers<TKey> {
  const bufs = reactive(new Map<TKey, CommitBuf>()) as Map<TKey, CommitBuf>

  const modelOf = (aKey: TKey): string => aModelValueOf(aKey) ?? ''

  const display = (aKey: TKey): string => bufs.get(aKey)?.value ?? modelOf(aKey)

  const input = (aKey: TKey, aValue: string | number | null): void => {
    const seededFrom = bufs.get(aKey)?.seededFrom ?? modelOf(aKey)
    bufs.set(aKey, { value: aValue === null ? '' : String(aValue), seededFrom, pristine: false })
  }

  const commit = (aKey: TKey): string | null => {
    const buf = bufs.get(aKey)
    if (buf === undefined || buf.pristine) return null // нечего фиксировать — no-op не рождает шага
    buf.pristine = true
    if (aModelValueOf(aKey) === undefined) return null // поля больше нет — применять некуда
    if (buf.value === modelOf(aKey)) return null // совпало с моделью — шаг не нужен
    return buf.value
  }

  const commitAll = (): { key: TKey; value: string }[] => {
    const out: { key: TKey; value: string }[] = []
    for (const key of [...bufs.keys()]) {
      const value = commit(key)
      if (value !== null) out.push({ key, value })
    }
    return out
  }

  const reseed = (): void => {
    for (const [key, buf] of [...bufs]) {
      const model = aModelValueOf(key)
      if (model === undefined || buf.pristine || model !== buf.seededFrom) bufs.delete(key)
    }
  }

  const isDirty = (aKey: TKey): boolean => {
    const buf = bufs.get(aKey)
    return buf !== undefined && !buf.pristine
  }

  return { display, input, commit, commitAll, reseed, isDirty }
}

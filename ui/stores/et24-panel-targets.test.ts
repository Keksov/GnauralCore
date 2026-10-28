// ЗАМОК ET2.4 (план editor-tabs, ET-D2): ЦЕЛЬ ПАНЕЛИ ПРИНАДЛЕЖИТ ВКЛАДКЕ.
//
// Цели редактора дорожки и спектра дорожки — модульные значения с id дорожки; id дорожек у каждого слоя
// свои (счётчик с единицы), и цель, оставшаяся после смены файла, указывала бы на дорожку ЧУЖОГО файла.
// Теперь цель хранится вместе с вкладкой: на чужой вкладке читается `null`, при возврате видна снова,
// запись идёт активной вкладке. Потребители держат прежний `Ref<number | null>` — это и запирается,
// включая реакцию наблюдателя на смену вкладки (так редактор дорожки, у которого цель вливается в свой
// `retarget`, не остаётся на чужой дорожке).
//
// Без сети, без пинии и без общих синглтонов дорожек: «активная вкладка» задаётся тестом (путь, который
// в приложении даёт слой активной вкладки, `useSharedGtrackLanes().filePath`).
//
// Сами хранилища (`useTrackEditorTarget`, `useLaneSpectrumTarget`) тянут `@panel/…`, а дерево GnauralCore в
// `bun test` этого псевдонима не знает (он у хоста), — поэтому запирается общий конструктор цели
// (`createTabBoundTarget`), а что оба хранилища строят цель ТОЛЬКО через него, держит проверка исходника.
import { describe, expect, test } from 'bun:test'
import { effectScope, nextTick, shallowRef, watch } from 'vue'

import { createTabBoundTarget } from './tab-bound-target'

/** Путь файла активной вкладки — то, что в приложении отдаёт слой активной вкладки. */
const activePath = shallowRef<string | null>(null)

// Две цели, как у двух хранилищ панелей: каждая — свой конструктор над общим правилом.
const trackEditorTarget = createTabBoundTarget<number>(() => activePath.value)
const laneSpectrumTarget = createTabBoundTarget<number>(() => activePath.value)
const useTrackEditorTarget = () => trackEditorTarget
const useLaneSpectrumTarget = () => laneSpectrumTarget
/** Чтение через вызов: присваивание цели сужает её тип в TS, а значение зависит от показанной вкладки. */
const read = (aTarget: { value: number | null }): number | null => aTarget.value

const A = 'C:/probe/et24-target-a.gnaural'
const B = 'C:/probe/et24-target-b.gnaural'

/** Показать файл во вкладке. */
function show(aPath: string | null): void {
  activePath.value = aPath
}

describe('ET2.4: хранилища целей панелей строят цель через общий конструктор вкладки', () => {
  for (const file of ['track-editor-panel.ts', 'lane-spectrum-panel.ts']) {
    test(`${file}: цель — createTabBoundTarget, а не голый ref`, async () => {
      const source = await Bun.file(new URL(`./${file}`, import.meta.url)).text()
      expect(source).toContain("from './tab-bound-target'")
      expect(source).toContain("from '../composables/use-gtrack-lanes'")
      expect(source).toMatch(/Target: Ref<number \| null> = createTabBoundTarget<number>\(\(\) => useSharedGtrackLanes\(\)\.filePath\.value\)/)
      expect(source).not.toMatch(/\bref\(/)
    })
  }
})

describe('ET2.4: цель панели дорожки принадлежит вкладке', () => {
  for (const [name, useTarget] of [['редактор дорожки', useTrackEditorTarget], ['спектр дорожки', useLaneSpectrumTarget]] as const) {
    test(`${name}: цель вкладки A на вкладке B — null; вернулись на A — цель A; запись идёт активной вкладке`, async () => {
      const target = useTarget()
      show(null)
      target.value = 4 // вкладки нет — цели ставить некуда
      expect(read(target)).toBeNull()

      show(A)
      expect(read(target)).toBeNull()
      target.value = 3
      expect(read(target)).toBe(3)

      show(B) // чужая вкладка: id 3 есть в ЕЁ модели? неважно — это не цель B
      expect(read(target)).toBeNull()
      target.value = 7 // цель B не затирает цель A
      expect(read(target)).toBe(7)

      show(A)
      expect(read(target)).toBe(3)
      show(B)
      expect(read(target)).toBe(7)

      target.value = null // снятие — только у активной вкладки
      expect(read(target)).toBeNull()
      show(A)
      expect(read(target)).toBe(3)
      target.value = null
      expect(read(target)).toBeNull()
      show(null)
    })
  }

  test('наблюдатель цели идёт за вкладкой: смена вкладки приводит его к null и обратно (на этом живёт retarget редактора)', async () => {
    const target = useTrackEditorTarget()
    const seen: (number | null)[] = []
    const scope = effectScope(true)
    try {
      show(A)
      target.value = 2
      scope.run(() => watch(target, (aId) => { seen.push(aId) }, { immediate: true }))
      expect(seen).toEqual([2])
      show(B)
      await nextTick()
      expect(seen).toEqual([2, null]) // редактор перенацелен в «никуда», а не остался на дорожке 2 файла A
      show(A)
      await nextTick()
      expect(seen).toEqual([2, null, 2])
      target.value = null
      await nextTick()
      expect(seen).toEqual([2, null, 2, null])
    } finally {
      scope.stop()
      show(null)
    }
  })

  test('цели двух панелей независимы', () => {
    const editor = useTrackEditorTarget()
    const spectrum = useLaneSpectrumTarget()
    show(A)
    editor.value = 1
    spectrum.value = 2
    expect([read(editor), read(spectrum)]).toEqual([1, 2])
    show(B)
    expect([read(editor), read(spectrum)]).toEqual([null, null])
    show(A)
    editor.value = null
    expect([read(editor), read(spectrum)]).toEqual([null, 2])
    spectrum.value = null
    show(null)
  })
})

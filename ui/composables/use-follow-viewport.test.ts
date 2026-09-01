// VF1.1 (viewport-follow-point): замки на редакторскую настройку «Показывать выбранную точку».
//
// Три свойства, каждое из которых уже ломалось в этом доме:
//   1. дефолт ВКЛЮЧЕНО (VF-D9) — выключенный флаг делает счётчик номера точки бесполезным;
//   2. set с равным значением — НИЧЕГО не делает (VF-D7): тогл в отсоединённом окне флипал бы
//      дважды, а лишний пересчёт гонял бы снапшот по мосту впустую;
//   3. зеркало в снапшоте читается ВНУТРИ computed — иначе чекбокс отсоединённого окна молча
//      протухнет, показывая старое значение (класс F-0039/F-0051).
import { beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick, watch } from 'vue'

import { FOLLOW_VIEWPORT_DEFAULT, setFollowViewport, useFollowViewport } from './use-follow-viewport'
import { usePointInspectorSnapshot } from './use-point-inspector-snapshot'
import { useTrackListSnapshot } from './use-track-list-snapshot'

beforeAll(() => {
  setActivePinia(createPinia())
})

describe('use-follow-viewport (VF1.1 / VF-D9)', () => {
  test('по умолчанию ВКЛЮЧЕНО', () => {
    expect(FOLLOW_VIEWPORT_DEFAULT).toBe(true)
    // localStorage в юнитах нет — load() падает в catch и отдаёт дефолт, значит стартовое
    // состояние синглтона и есть дефолт.
    expect(useFollowViewport().followViewport.value).toBe(true)
  })

  test('set с явным значением меняет состояние, set равного значения — no-op (VF-D7)', async () => {
    const { followViewport } = useFollowViewport()
    let notified = 0
    const stop = watch(followViewport, () => { notified += 1 })

    setFollowViewport(false)
    await nextTick()
    expect(followViewport.value).toBe(false)
    expect(notified).toBe(1)

    setFollowViewport(false) // то же значение
    await nextTick()
    expect(followViewport.value).toBe(false)
    expect(notified).toBe(1) // никого не разбудили: ни персиста, ни пуша по мосту

    setFollowViewport(true)
    await nextTick()
    expect(notified).toBe(2)
    stop()
  })
})

describe('зеркало настройки в снапшоте инспектора (VF1.1 / VF-D3)', () => {
  test('followViewport в снапшоте следует за синглтоном', () => {
    const snapshot = usePointInspectorSnapshot()

    setFollowViewport(true)
    expect(snapshot.value.followViewport).toBe(true)

    setFollowViewport(false)
    // computed обязан ПЕРЕСЧИТАТЬСЯ: ref читается внутри него, а не рядом с ним.
    expect(snapshot.value.followViewport).toBe(false)

    setFollowViewport(true)
    expect(snapshot.value.followViewport).toBe(true)
  })
})

describe('два показа одного флага (VF1.1b / VF-D10)', () => {
  test('снапшот инспектора и снапшот «Списка треков» ходят вместе — состояние ОДНО', () => {
    const inspectorSnapshot = usePointInspectorSnapshot()
    const trackListSnapshot = useTrackListSnapshot()

    // Владелец выбрал ДВА места показа, поэтому зеркал два и контракта два. Рассинхрон двух видов
    // одного флага пользователь заметил бы раньше теста — вот замок, который заметит первым.
    setFollowViewport(false)
    expect(inspectorSnapshot.value.followViewport).toBe(false)
    expect(trackListSnapshot.value.followViewport).toBe(false)

    setFollowViewport(true)
    expect(inspectorSnapshot.value.followViewport).toBe(true)
    expect(trackListSnapshot.value.followViewport).toBe(true)
  })
})

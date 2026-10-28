// editor-tabs ET4.1 (ET-D4, «Модель и картинка»): АКТИВНА ЛИ панель дорожек, в поддереве которой стоит
// компонент. Фоновая вкладка держит свою панель смонтированной, но скрытой — и такая панель не должна ни
// говорить с сервером (её анализы освобождены), ни перерисовывать холсты по наблюдателям размера (скрытый
// холст имеет нулевой размер, и перерисовка стёрла бы кадр, который при возврате обязан стоять сразу).
//
// Панель (`TracksPanel`) отдаёт свой признак поддереву; графики (`SpectrogramView`, `WaveformView`,
// `SpectrogramMinimap`, `GTrackView`) и `use-spectrogram` его читают. Вне панели (диалоги, мониторинг,
// юниты) признака нет — тогда «активна всегда», как было до вкладок.
import { computed, hasInjectionContext, inject, provide, type InjectionKey, type Ref } from 'vue'

const TAB_PANEL_ACTIVE: InjectionKey<Readonly<Ref<boolean>>> = Symbol('tab-panel-active')
const ALWAYS_ACTIVE: Readonly<Ref<boolean>> = computed(() => true)

/** Панель: отдать поддереву свой признак активности. */
export function provideTabPanelActive(aActive: Readonly<Ref<boolean>>): void {
  provide(TAB_PANEL_ACTIVE, aActive)
}

/** Компонент поддерева: признак своей панели; вне панели — «активна всегда». */
export function injectTabPanelActive(): Readonly<Ref<boolean>> {
  return hasInjectionContext() ? inject(TAB_PANEL_ACTIVE, ALWAYS_ACTIVE) : ALWAYS_ACTIVE
}

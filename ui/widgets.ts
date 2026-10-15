// gnauralcity GCY4.1 (GCY-D20, GCY-D14): ТОЧКА ВХОДА `widgets` — аудио-виджеты, которые встраивают чужие
// страницы: страница мониторинга BodyMonitorCore (`BodyMonitorCore/ui/pages/MonitoringPage.vue` —
// транспорт и вид расписания поверх графиков ЭЭГ) и архив сеансов MindWave
// (`MindWaveCore/ui/components/ArchiveReplayView.vue` — вид расписания проигрываемого сеанса). До GCY4.1
// они брали эти файлы глубокими путями; теперь — только отсюда, по имени `@gnauralcore/ui/widgets`.
//
// Компоненты отдаются ЗАГРУЗЧИКАМИ, а не готовыми компонентами: потребитель сам оборачивает их в
// `defineAsyncComponent(loadGnauralScheduleView)`, ровно как оборачивал свой `import()` раньше. Так
// поведение не меняется побайтно: ленивость, отдельный чанк компонента и свой экземпляр асинхронной
// обёртки у каждой страницы — прежние (решение супервизора GCY4.1, «загрузчики»).
//
// Стор звука и композабл транспорта — те же синглтоны, что у AudioPage: виджеты показывают ЖИВОЕ
// состояние единственного плеера приложения, своего у них нет.

export { useAudioStore } from './stores/audio'
export { useAudioTransport } from './composables/use-audio-transport'

/** Вид расписания Gnaural (дорожки голосов и курсор воспроизведения) — для `defineAsyncComponent`. */
export const loadGnauralScheduleView = () => import('./components/GnauralScheduleView.vue')

/** Кнопки транспорта плеера (старт/стоп, пауза/продолжить) — для `defineAsyncComponent`. */
export const loadGnauralTransportControls = () => import('./components/GnauralTransportControls.vue')

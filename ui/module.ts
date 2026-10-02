import messages from './i18n'

export const gnauralModule = {
  id: 'gnaural',
  messages,
  routes: [
    {
      name: 'gnaural.audio',
      path: 'audio',
      navLabelKey: 'nav.audio',
      component: () => import('./pages/AudioPage.vue'),
    },
  ],
  // GT10.17 (owner req. 66): the audio settings moved INTO the Audio tab (dialog); the general
  // Settings page no longer hosts them.
  settingsTabs: [],
  // PW2.1 (PW-D4): panels this module can show in a detached child window. The content component
  // is the same one PanelWindow hosts in the main window; 'open' events are forwarded over the
  // panel bridge back to the main window (PW2.2).
  panels: [
    {
      id: 'file-open',
      titleKey: 'fsBrowser.title',
      icon: 'folder_open',
      component: () => import('./components/FileOpenPanel.vue'),
      // NP7.3: 'folder' — the same panel picking a folder for «Сохранить как…» (NP-D26).
      // NP7.16-fix: 'folderTarget' — the live folder the form follows while that pick is open;
      // 'folderCancel' — «Отмена» of that pick (in the child 'close' only closes the WINDOW, PW-D6).
      events: ['open', 'folder', 'folderTarget', 'folderCancel'],
    },
    // PW5.7c: «Список треков» detached content is the remote adapter — it renders the parent-pushed
    // snapshot and bridges each gesture back as one serializable 'action' (no child-side gtracks or
    // localStorage, PW-D11). The parent (TrackListDialog) applies the action to the shared singletons.
    {
      id: 'track-list',
      titleKey: 'audio.tracksListPanel',
      icon: 'queue_music',
      component: () => import('./components/TrackListRemote.vue'),
      events: ['action'],
    },
    // SG3.2b (SG-D6/SS-D3): «Параметры» detached content is the PER-GRAPH remote adapter — it renders
    // the parent-pushed OverridesSnapshot and bridges each gesture back as one scope-qualified 'action'
    // (no child-side override store, SS-D3). SpectrumSettingsDialog applies the action to the stores.
    {
      id: 'spectrum-settings',
      titleKey: 'audio.spectrogramSettingsTitle',
      icon: 'tune',
      component: () => import('./components/SpectrogramOverridesRemote.vue'),
      events: ['action'],
    },
    // VS2.7 (VS-D3 rev 3): the per-LANE solo-spectrum panel detaches the same way — its child content
    // is the mono twin of the remote above; LaneSpectrumSettingsDialog applies the bridged actions.
    {
      id: 'lane-spectrum-settings',
      titleKey: 'audio.gtrackSpectrumTitle',
      icon: 'tune',
      component: () => import('./components/LaneSpectrumSettingsRemote.vue'),
      events: ['action'],
    },
    // PI3.2 (point-inspector-panel): «Параметры точки» detached content is the remote adapter — it
    // renders the parent-pushed snapshot and bridges each gesture back as one serializable 'action'
    // (no child-side gtracks/composable, PW-D11). PointInspectorDialog applies it to the singletons.
    {
      id: 'point-inspector',
      titleKey: 'audio.gtrackPointDialog',
      icon: 'tune',
      component: () => import('./components/PointInspectorRemote.vue'),
      events: ['action'],
    },
    // TD3.1 (TD-D1): «Редактор трека» detached content — the remote adapter renders the parent-pushed
    // snapshot and bridges each gesture back as one serializable 'action'. bridgeRequests is what
    // makes it different from the five panels before it (TD-D3): its XML hatch is asynchronous
    // request-response, so PanelHostPage also hands it the bridge's `bridge-request` function.
    {
      id: 'track-editor',
      titleKey: 'audio.trackEditorTitle',
      icon: 'edit_note',
      component: () => import('./components/TrackEditorRemote.vue'),
      events: ['action'],
      bridgeRequests: true,
    },
    // TD4.4 (TD-D5r2/TD-D10): «История трека» is a COMPANION — it never gets a window of its own,
    // it travels into the editor's detached window and docks there like any panel. detachHost is
    // what the child window checks before agreeing to host it.
    {
      id: 'track-history',
      titleKey: 'audio.trackHistoryTitle',
      icon: 'history',
      component: () => import('./components/TrackHistoryRemote.vue'),
      events: ['action'],
      detachHost: 'track-editor',
    },
  ],
} as const
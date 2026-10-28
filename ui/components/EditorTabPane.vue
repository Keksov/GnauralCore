<template>
  <!-- editor-tabs ET2.5 (ET-D9): рамка ВКЛАДКИ редактора. Монтируется по вкладке (`:key` — путь её файла)
       и отдаёт своему поддереву (панели дорожек и всему внутри неё) слой дорожек этой вкладки —
       через provide/inject (`injectGtrackLanes`). Своей разметки нет: только слот. -->
  <slot />
</template>

<script setup lang="ts">
import { provideGtrackLanes, type GtrackLanes } from '../composables/use-gtrack-lanes'

// Слой берётся один раз, при монтировании: рамка живёт ровно столько, сколько её вкладка (ключ —
// путь), и другой вкладке достаётся другая рамка. Слой — обычный объект с ref-членами, не реактивный
// прокси: вызывающий отдаёт его из shallowRef (activeGtrackLanes), а не из глубокого ref.
const props = defineProps<{ lanes: GtrackLanes }>()
provideGtrackLanes(props.lanes)
</script>

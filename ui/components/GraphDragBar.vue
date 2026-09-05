<template>
  <!-- graph-dragbars GD3.1 (GD-D4/GD-D5): the drag handle every graph carries — a colour stripe down
       its left edge with three dots in the middle. Absolutely positioned ON TOP of the graph, never a
       flex item: growing on hover therefore repaints six pixels and nothing else, where a stripe that
       took up layout would resize the canvas beside it and force a full redraw on every pass of the
       pointer. It sits inside the value-axis gutter (46px), so even at its hover width it never
       covers the plot or its labels (right-aligned at 41px). -->
  <span
    class="graph-drag-bar"
    :style="{ background: color }"
    :aria-label="label"
    @pointerdown="emit('grip-down', $event)"
  >
    <app-tooltip>{{ label }}</app-tooltip>
  </span>
</template>

<script setup lang="ts">
import AppTooltip from '@tooltip/AppTooltip.vue'

defineProps<{
  /** GD-D5: the colour of the owning block's header stripe, so a track's graphs read as a group. */
  color: string
  /** Tooltip + aria text. Passed in: what the drag means differs per place (graph within a track,
   *  channel L↔R, a whole block among the tracks), and only the caller knows which. */
  label: string
}>()
const emit = defineEmits<{
  /** GD-D6: an explicit contract, not a fallthrough listener — see the Teleport lesson in AGENTS. */
  (event: 'grip-down', ev: PointerEvent): void
}>()
</script>

<style scoped>
/* The geometry is derived, not eyeballed, and matches the track bar's grip
   (.tracks-panel__gtrack-header-stripe--grip) at its hover size, which is what the owner asked for:
   dots of diameter d sit in tiles of 2d (dot plus a gap of d), so three of them make a column of 6d,
   and the stripe is d wide plus an equal inset either side.
     rest  — d = 2px: column 12px, stripe 2 + 1 + 1 = 4px, the width of an ordinary header stripe;
     hover — d = 3px: column 18px, stripe 3 + 3.5 + 3.5 = 10px, the track bar's grip exactly.
   z-index 6 is the accent stripe's old layer: above the playhead overlay, below the tooltips. */
.graph-drag-bar {
  bottom: 0;
  cursor: grab;
  left: 0;
  position: absolute;
  top: 0;
  touch-action: none;
  width: 4px;
  z-index: 6;
}
.graph-drag-bar:hover {
  width: 10px;
}
.graph-drag-bar:active {
  cursor: grabbing;
}

/* The dots are a pseudo-element, not children: the stripe's colour arrives as an INLINE `background`
   and would win over any background-image declared here. One tile per dot, background-size = 2d, so
   the column is exactly three tiles tall and needs no per-dot markup. `filter: drop-shadow` follows
   the painted alpha — the gaps are transparent, so each dot gets its own shadow and reads as raised
   over any track colour, light or dark. Same trick as the track bar's grip. */
.graph-drag-bar::after {
  background-image: radial-gradient(circle at 50% 50%, rgba(255, 255, 255, 0.95) 0 1px, transparent 1px);
  background-repeat: repeat-y;
  background-size: 2px 4px;
  content: '';
  filter: drop-shadow(0 1px 0.5px rgba(0, 0, 0, 0.6));
  height: 12px;
  left: 50%;
  pointer-events: none;
  position: absolute;
  top: 50%;
  transform: translate(-50%, -50%);
  width: 2px;
}
.graph-drag-bar:hover::after {
  background-image: radial-gradient(circle at 50% 50%, rgba(255, 255, 255, 0.95) 0 1.5px, transparent 1.5px);
  background-size: 3px 6px;
  height: 18px;
  width: 3px;
}
</style>

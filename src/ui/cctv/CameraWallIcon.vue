<script setup>
// Fixed-size line icons keep every control legible over live footage, even
// when the optional web font is offline.
defineProps({ name: { type: String, required: true } });
const paths = {
  grid: 'M3 3h18v18H3z M3 12h18 M12 3v18',
  left: 'M3 4h18v16H3z M9 4v16 M17 9l-3 3 3 3',
  right: 'M3 4h18v16H3z M15 4v16 M7 9l3 3-3 3',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  plus: 'M5 12h14 M12 5v14',
  muted: 'M3 9h4l5-4v14l-5-4H3z M16 10l5 5 M21 10l-5 5',
  sound: 'M3 9h4l5-4v14l-5-4H3z M16 9q3 3 0 6 M19 6q6 6 0 12',
};
</script>

<template>
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path :d="paths[name]" />
  </svg>
</template>

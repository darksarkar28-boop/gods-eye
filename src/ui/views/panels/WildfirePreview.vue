<script setup>
import { storeToRefs } from 'pinia';
import { formatNumber, t } from '../../../i18n/index.js';
import { useDisplayStore } from '../../stores/display.js';
import UiButton from '../../kit/UiButton.vue';
import UiCloseButton from '../../kit/UiCloseButton.vue';
import UiPanelToggle from '../../kit/UiPanelToggle.vue';
import UiSlider from '../../kit/UiSlider.js';

const display = useDisplayStore();
const { wildfire: view } = storeToRefs(display);
const coordinate = (value) => formatNumber(value, { minimumFractionDigits: 3, maximumFractionDigits: 3 }) + '°';
const bearing = (value) => value == null ? t('All directions') : formatNumber(Math.round(value) % 360) + '°';
const decimal = (value) => formatNumber(value, { maximumFractionDigits: 1 });
</script>

<template>
  <section v-if="view" class="tools-section" data-section="wildfire" :aria-label="t('Wildfire and smoke')">
    <h3 class="data-layer-group-heading tools-heading">{{ t('Wildfire and smoke') }}</h3>
    <div class="utilities-tools">
      <UiButton id="wildfire-place" class="pp-toggle-btn" :pressed="view.placing" @click="display.act('placeWildfire')">
        <svg class="pp-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
          <path d="M12 2c1 6-8 8-8 13a8 8 0 0 0 16 0c0-3-1-5-3-7 0 2-1 3-2 4 1-4-1-8-3-10Z" />
          <path d="M12 14c0 2-3 3-3 5a3 3 0 0 0 6 0c0-2-1-3-3-5Z" />
        </svg>
        <span class="pp-label">{{ view.placing ? t('Cancel') : t('Place test point') }}</span>
      </UiButton>
    </div>
    <Teleport to="body">
      <section v-if="view.placing || view.point" id="wildfire-preview" class="wildfire-preview ui-scroll" :aria-label="t('Wildfire and smoke')">
        <header>
          <div class="wf-title">
            <strong>{{ t('Wildfire and smoke') }}</strong>
            <span class="wf-badge">{{ t('Simulated') }}</span>
            <bdi v-if="view.collapsed && !view.placing">+{{ t('{hours} h', { hours: formatNumber(view.hours) }) }}</bdi>
          </div>
          <UiPanelToggle v-if="view.speed != null && !view.placing" target="wildfire-preview" :name="t('Wildfire and smoke')" :collapsed="view.collapsed" @update:collapsed="display.act('foldWildfire', $event)" />
          <UiCloseButton :label="t('Clear')" @click="display.act('clearWildfire')" />
        </header>
        <p class="wf-caution">{{ t('Illustration only. Never use for emergency decisions.') }}</p>
        <template v-if="view.placing">
          <p role="status">{{ view.missed ? t('Press on the ground, not the sky') : t('Select a point on the globe.') }}</p>
          <div class="wf-row">
            <UiButton variant="primary" @click="display.act('useWildfireCenter')">{{ t('Use map center') }}</UiButton>
            <UiButton variant="action" @click="display.act('placeWildfire')">{{ t('Cancel') }}</UiButton>
          </div>
        </template>
        <div v-else-if="view.collapsed" class="wf-warning" role="status">
          <p v-if="view.wind?.model === 'example'">{{ t('Example wind') }}</p>
          <p v-if="view.wind?.stale">{{ t('Cached forecast · stale') }}</p>
          <p v-if="view.grade == null">{{ t('Slope unavailable') }}</p>
        </div>
        <div v-else class="wf-details ui-scroll">
          <div class="wf-row wf-point">
            <span>{{ view.point.source === 'firms' ? t('Fire detection') : t('Test point') }}</span>
            <bdi dir="ltr">{{ coordinate(view.point.lat) }} · {{ coordinate(view.point.lon) }}</bdi>
          </div>
          <div role="status">
            <p v-if="view.loading">{{ t('Loading forecast') }}…</p>
            <template v-else-if="view.speed == null">
              <p class="wf-warning">{{ t('Wind unavailable') }}</p>
              <p>{{ view.grade != null ? t('Slope · {grade}%', { grade: decimal(view.grade * 100) }) : t('Slope unavailable') }}</p>
            </template>
            <template v-else>
              <p v-if="view.wind.model === 'example'" class="wf-warning">{{ t('Example wind') }}</p>
              <p v-else>{{ t('{model} forecast · {time}', { model: view.wind.model === 'ifs' ? 'ECMWF IFS' : 'GFS', time: view.wind.validTime || t('Unavailable') }) }}</p>
              <p v-if="view.wind.stale" class="wf-warning">{{ t('Cached forecast · stale') }}</p>
              <p>{{ t('Steady wind · {speed} m/s', { speed: decimal(view.speed) }) }}
                <span v-if="view.grade != null"> · {{ t('Slope · {grade}%', { grade: decimal(view.grade * 100) }) }}</span>
                <span v-else class="wf-warning"> · {{ t('Slope unavailable') }}</span>
              </p>
            </template>
          </div>
          <template v-if="view.speed != null">
            <div class="wf-row wf-cones">
              <UiButton v-for="kind in ['fire', 'smoke']" :key="kind" variant="action" :data-cone="kind"
                :label="t('Zoom to {name}', { name: (kind === 'fire' ? t('Wildfire') : t('Smoke')) + ' · ' + bearing(view[kind]) })"
                @click="display.act('frameWildfire', kind)">
                <span>{{ kind === 'fire' ? t('Wildfire') : t('Smoke') }}</span>
                <bdi>{{ bearing(view[kind]) }}</bdi>
                <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                  <circle cx="8.5" cy="8.5" r="6" /><path d="m13 13 5 5M5 8.5h7m-3.5-3.5v7" />
                </svg>
              </UiButton>
            </div>
            <div class="wf-row">
              <label for="wildfire-hours">{{ t('Hours ahead') }}</label>
              <output for="wildfire-hours">+{{ formatNumber(view.hours) }}</output>
            </div>
            <UiSlider id="wildfire-hours" :min="6" :max="24" :step="1" :model-value="view.hours" @update:model-value="display.act('wildfireHours', $event)" />
          </template>
          <div class="wf-row wf-controls">
            <UiButton variant="action" @click="display.act('placeWildfire')">{{ t('Place test point') }}</UiButton>
            <UiButton v-if="!view.loading && view.speed == null" variant="action" @click="display.act('exampleWildfire')">{{ t('Use example wind') }}</UiButton>
            <UiButton variant="action" :disabled="view.loading" @click="display.act('refreshWildfire')">{{ t('Refresh') }}</UiButton>
          </div>
        </div>
      </section>
    </Teleport>
  </section>
</template>

<style scoped>
:global(body.gev-wildfire-pick .cesium-widget canvas) { cursor: crosshair; }
.wildfire-preview {
  display: flex;
  flex-direction: column;
  position: fixed;
  z-index: 122;
  inset: 80px auto auto 50%;
  transform: translateX(-50%);
  box-sizing: border-box;
  width: min(370px, calc(100vw - 24px));
  max-height: min(48vh, 390px);
  overflow: auto;
  padding: 12px 14px;
  border: 1px solid var(--glass-border);
  border-radius: var(--panel-radius);
  background: rgba(9, 18, 29, 0.96);
  box-shadow: var(--glass-elevation);
  color: #c2cedb;
  font: 12px/1.45 var(--font-sans);
  pointer-events: auto;
}
/* Keep the warning and clear action visible while the controls scroll. */
.wf-details { overflow: auto; min-height: 0; overscroll-behavior: contain; }
header, .wf-row {
  display: flex;
  align-items: center;
  gap: 8px;
  justify-content: space-between;
  flex-wrap: wrap;
}
header { flex-wrap: nowrap; flex: none; gap: 5px; }
.wf-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 8px;
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
header strong { color: var(--text-primary); font-size: 14px; }
.wf-badge { margin-inline-end: auto; color: #ffbf89; font-weight: 600; }
header .ui-button { flex-shrink: 0; color: #d2e2ed; width: 26px; height: 26px; }
header .ui-close-button { font-size: 20px; }
header .ui-close-button:hover { color: #ffbf89; }
p { margin: 0; }
.wf-caution { color: #ffcf9c; margin: 2px 0 9px; }
.wf-warning { color: #ffbf89; }
.wf-point { color: var(--text-primary); border-top: 1px solid var(--glass-border); padding-top: 7px; }
bdi, output { font: 12px var(--font-mono); font-variant-numeric: tabular-nums; }
.wf-cones, .wf-controls { margin-top: 10px; }
.wf-cones { margin-bottom: 10px; }
.wf-row .ui-button {
  flex: 1;
  color: #d2e2ed;
  font: 600 12px var(--font-sans);
  letter-spacing: 0;
  white-space: normal;
  overflow-wrap: anywhere;
  min-width: 0;
  min-height: 30px;
}
.wf-cones svg { flex: none; }
.wf-cones .ui-button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  color: #ffa663;
  border-bottom: 2px solid #ff802e;
}
.wf-cones [data-cone="smoke"] { color: #9adfff; border-bottom: 2px dashed currentColor; }
#wildfire-hours { width: 100%; margin: 3px 0; }
output { color: var(--accent); }
@media (max-width: 720px) {
  header strong { font-size: 13px; }
  header .ui-button { width: 32px; height: 32px; }
  .wf-row .ui-button { min-height: 36px; }
  .wf-cones { align-items: stretch; }
  .wf-cones .ui-button {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 2px 4px;
  }
  .wf-cones bdi { grid-area: 2 / 1; overflow-wrap: normal; }
  .wf-cones svg { grid-area: 1 / 2 / span 2; }
  /* Leave the phone's language, provider and Stories buttons reachable. */
  .wildfire-preview {
    top: calc(var(--mobile-top-inset, 0px) + 56px);
    inset-inline: 12px 76px;
    margin-inline: auto;
    transform: none;
    width: min(370px, calc(100vw - 88px));
    max-height: 40dvh;
    padding: 8px 12px;
  }
}
</style>

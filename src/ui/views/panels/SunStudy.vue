<script setup>
import { t } from '../../../i18n/index.js';
import UiButton from '../../kit/UiButton.vue';
import UiIcon from '../../kit/UiIcon.vue';
import UiSlider from '../../kit/UiSlider.js';

const props = defineProps({ study: Object });
const emit = defineEmits(['toggle', 'seek']);

function changeDate({ target }) {
  if (target.value && target.validity.valid) emit('seek', target.value, props.study.minute);
  else target.value = props.study.date;
}
</script>

<template>
  <div class="pp-toggle-group">
    <UiButton id="sun-study-toggle" class="pp-toggle-btn" :pressed="Boolean(study)" pressed-class="active" @click="emit('toggle')">
      <UiIcon class="pp-icon" name="light_mode" :size="null" />
      <span class="pp-label">{{ t('Sun and shadow planner') }}</span>
    </UiButton>
    <template v-if="study">
      <div class="pp-slider-row visible">
        <label for="sun-study-date" class="pp-slider-mini-label">{{ t('Date (UTC)') }}</label>
        <input id="sun-study-date" class="gev-field gev-field--compact" type="date" min="0001-01-01" max="9999-12-31" :value="study.date" @change="changeDate" />
      </div>
      <div class="pp-slider-row visible">
        <label for="sun-study-minute" class="pp-slider-mini-label">{{ t('Time') }} <span translate="no">(UTC)</span></label>
        <UiSlider id="sun-study-minute" class="pp-slider" min="0" max="1439" step="1" :model-value="study.minute" :aria-valuetext="study.time + ' UTC'" @update:model-value="emit('seek', study.date, $event)" />
        <output for="sun-study-minute" class="pp-slider-value">{{ study.time }}</output>
      </div>
      <div id="sun-study-result" class="sun-study-result">
        <template v-if="study.angles">
          <strong>{{ study.angles.golden ? t('Golden hour') : study.angles.altitude > 6 ? t('Daylight') : t('Below the horizon') }}</strong>
          <span>{{ t('Solar altitude {alt}° · Azimuth {az}°', { alt: study.angles.altitude.toFixed(1), az: (Math.round(study.angles.azimuth * 10) % 3600 / 10).toFixed(1) }) }}</span>
        </template>
        <span v-else>{{ t('Point the camera at the ground to use the view') }}</span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sun-study-result {
  display: grid;
  gap: 0.25rem;
  padding: 0.4rem 0.65rem;
  font-size: 0.75rem;
}
</style>

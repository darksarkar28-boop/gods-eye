<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { MISSIONS } from '../../../explorer/missions.js';
import { t, translateKnown } from '../../../i18n/index.js';
import { useExplorerStore } from '../../stores/explorer.js';
import UiButton from '../../kit/UiButton.vue';

const props = defineProps({ compact: { type: Boolean, default: false } });
const emit = defineEmits(['view', 'layout']);
const store = useExplorerStore();
const { profile, storageAvailable, selected, mission, streak, dailyDone, result } = storeToRefs(store);
const answers = computed(() => mission.value.choices.map((label, index) => ({
  label, index, id: mission.value.id, day: store.day,
})));
const flightError = ref(false);
const badgeCount = computed(() => Number(profile.value.completed.length >= 1)
  + Number(profile.value.completed.length >= 3)
  + Number(profile.value.bestStreak >= 3)
  + Number(profile.value.bestStreak >= 7));

function choose(id) {
  flightError.value = false;
  store.select(id);
}

function answer(choice) {
  flightError.value = false;
  store.answer(choice.index, choice.id, choice.day);
}

function viewPlace() {
  flightError.value = !store.showOnGlobe();
  if (!flightError.value && props.compact) emit('view');
}

let detach;
onMounted(() => {
  detach = store.attach();
});
onBeforeUnmount(() => detach?.());
</script>

<template>
  <details class="explorer" :class="{ 'explorer--compact': compact }" @toggle="emit('layout')">
    <summary class="explorer__summary">{{ t('Explorer missions') }}</summary>
    <div class="explorer__content">
      <p class="explorer__intro">{{ t('Discover places and earn badges. A new challenge arrives daily at midnight UTC.') }}</p>
      <div v-if="!compact" class="explorer__missions" role="group" :aria-label="t('Choose a mission')">
        <UiButton variant="action" size="compact" :pressed="selected === null" @click="choose(null)">{{ t('Daily challenge') }}</UiButton>
        <UiButton v-for="item in MISSIONS" :key="item.id" variant="action" size="compact" :pressed="selected === item.id" @click="choose(item.id)">{{ translateKnown(item.title) }}<span v-if="profile.completed.includes(item.id)"> · {{ t('Done') }}</span></UiButton>
      </div>
      <div class="explorer__question">
        <p class="explorer__eyebrow">{{ selected === null ? t('Daily challenge') : t('Discovery mission') }} <span v-if="selected === null && dailyDone">· {{ t('Completed today') }}</span></p>
        <h4 aria-live="polite">{{ translateKnown(mission.title) }}</h4>
        <p>{{ translateKnown(mission.question) }}</p>
        <div class="explorer__answers" role="group" :aria-label="t('Choose an answer')">
          <UiButton v-for="choice in answers" :key="choice.label" variant="action" size="compact" @click="answer(choice)">{{ translateKnown(choice.label) }}</UiButton>
        </div>
        <p v-if="result" class="explorer__result" role="status">{{ result === 'correct' ? t('Correct! Discovery recorded.') : t('Try another answer.') }}</p>
        <UiButton v-if="result === 'correct'" variant="primary" size="compact" class="explorer__fly" @click="viewPlace">{{ t('View on globe') }}</UiButton>
        <p v-if="flightError && result === 'correct'" role="status">{{ t('The globe is not ready yet. Try again.') }}</p>
      </div>
      <div class="explorer__profile">
        <p>{{ t('Discoveries') }} {{ profile.completed.length }} · {{ t('Daily streak') }} {{ streak }} · {{ t('Badges') }} {{ badgeCount }}</p>
        <ul v-if="!compact && badgeCount" :aria-label="t('Earned badges')">
          <li v-if="profile.completed.length >= 1">{{ t('First discovery') }}</li>
          <li v-if="profile.completed.length >= 3">{{ t('World explorer') }}</li>
          <li v-if="profile.bestStreak >= 3">{{ t('Three-day streak') }}</li>
          <li v-if="profile.bestStreak >= 7">{{ t('Seven-day streak') }}</li>
        </ul>
        <p v-if="storageAvailable" class="explorer__storage">{{ t('Progress is saved on this device.') }}</p>
        <p v-else class="explorer__storage" role="status">{{ t('Storage is unavailable. Progress will last only for this session.') }}</p>
      </div>
    </div>
  </details>
</template>

<style scoped>
.explorer { margin: 0.75rem 0; border: 1px solid var(--fr-line, rgba(130, 190, 210, .3)); border-radius: 8px; color: var(--text-primary); }
.explorer__summary { cursor: pointer; padding: .7rem .8rem; font-weight: 600; }
.explorer__summary:focus-visible { outline: 2px solid var(--accent, #8ed8e5); outline-offset: 2px; }
.explorer__content { display: grid; gap: .7rem; padding: 0 .8rem .8rem; font-size: .8rem; line-height: 1.45; }
.explorer__content p, .explorer__question h4 { margin: 0; }
.explorer__intro, .explorer__eyebrow, .explorer__storage { color: var(--text-secondary, #aebbc1); }
.explorer__missions, .explorer__answers { display: flex; flex-wrap: wrap; gap: .4rem; }
.explorer__missions button, .explorer__answers button { min-height: 2.2rem; max-width: 100%; white-space: normal; overflow-wrap: anywhere; padding: .4rem .65rem; font-size: .75rem; letter-spacing: normal; }
.explorer__question { display: grid; gap: .5rem; padding: .7rem; background: rgba(100, 180, 200, .08); border-radius: 6px; }
.explorer__eyebrow { font-size: .72rem; }
.explorer__question h4 { font-size: .95rem; }
.explorer__fly { justify-self: start; }
.explorer__profile { display: grid; gap: .35rem; }
.explorer__profile ul { display: flex; flex-wrap: wrap; gap: .35rem; padding: 0; margin: 0; list-style: none; }
.explorer__profile li { border: 1px solid var(--fr-line, rgba(130, 190, 210, .3)); border-radius: 99px; padding: .15rem .5rem; }
.explorer--compact { margin: .65rem 0 0; }
</style>

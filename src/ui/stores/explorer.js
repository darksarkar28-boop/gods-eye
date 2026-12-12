import { computed, ref, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import {
  DAY_MS,
  MISSIONS,
  activeStreak,
  answerMission,
  emptyProfile,
  mergeProfiles,
  missionForDay,
  normalizeProfile,
  utcDay,
} from '../../explorer/missions.js';

export const EXPLORER_STORAGE_KEY = 'gev:explorer-profile:v1';

function readProfile() {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return { profile: emptyProfile(), available: false };
    const raw = storage.getItem(EXPLORER_STORAGE_KEY);
    return {
      profile: normalizeProfile(JSON.parse(raw || 'null')),
      available: true,
      missing: raw === null,
    };
  } catch {
    return { profile: emptyProfile(), available: false };
  }
}

function writeProfile(profile) {
  try {
    if (!globalThis.localStorage) return false;
    globalThis.localStorage.setItem(
      EXPLORER_STORAGE_KEY,
      JSON.stringify(profile),
    );
    return true;
  } catch {
    return false;
  }
}

export const useExplorerStore = defineStore('gev-explorer', () => {
  const saved = readProfile();
  const profile = shallowRef(saved.profile);
  const storageAvailable = ref(saved.available);
  const day = ref(utcDay());
  // Null means the daily challenge, which changes at midnight UTC.
  const selected = ref(null);
  const result = ref(null);
  let flyTo = null;
  const mission = computed(() =>
    selected.value
      ? (MISSIONS.find((entry) => entry.id === selected.value) ??
        missionForDay(day.value))
      : missionForDay(day.value),
  );
  const streak = computed(() => activeStreak(profile.value, day.value));
  const dailyDone = computed(() => profile.value.lastDaily === day.value);

  function refresh(now = Date.now()) {
    const previous = day.value;
    day.value = utcDay(now);
    if (selected.value === null && previous !== day.value) result.value = null;
  }

  function select(id = null) {
    refresh();
    if (id !== null && !MISSIONS.some((entry) => entry.id === id)) return;
    selected.value = id;
    result.value = null;
  }

  function answer(
    choice,
    displayedId = mission.value.id,
    displayedDay = day.value,
  ) {
    refresh();
    // An index only has meaning for the question that rendered the button.
    // Timer throttling and a click queued before Vue's next paint can both
    // leave yesterday's controls on screen after midnight.
    if (
      displayedId !== mission.value.id ||
      (selected.value === null && displayedDay !== day.value)
    )
      return false;
    const latest = readProfile();
    const current = mergeProfiles(profile.value, latest.profile);
    const next = answerMission(current, mission.value.id, choice, day.value);
    if (!next) {
      result.value = 'incorrect';
      return false;
    }
    profile.value = next;
    storageAvailable.value = writeProfile(next);
    result.value = 'correct';
    return true;
  }

  function syncStorage(event) {
    if (event?.key !== null && event?.key !== EXPLORER_STORAGE_KEY) return;
    try {
      if (event?.storageArea && event.storageArea !== globalThis.localStorage)
        return;
    } catch {
      storageAvailable.value = false;
      return;
    }
    const stored = readProfile();
    if (!stored.available) {
      storageAvailable.value = false;
      return;
    }
    // A queued write can arrive after a clear, or a clear after a new write.
    // Respect the current snapshot in both cases instead of reviving old data.
    if (stored.missing || event.key === null || event.newValue === null) {
      profile.value = stored.profile;
      storageAvailable.value = true;
      result.value = null;
      return;
    }
    const combined = mergeProfiles(profile.value, stored.profile);
    profile.value = combined;
    storageAvailable.value =
      JSON.stringify(combined) === JSON.stringify(stored.profile) ||
      writeProfile(combined);
  }

  // Welcome and Tools share one profile. Closing Welcome must not stop the
  // remaining panel's clock or remove its cross-tab listener.
  let surfaces = 0;
  let midnight;
  function scheduleDay() {
    clearTimeout(midnight);
    const now = Date.now();
    refresh(now);
    midnight = setTimeout(scheduleDay, (day.value + 1) * DAY_MS - now);
  }

  function attach() {
    if (++surfaces === 1) {
      scheduleDay();
      window.addEventListener('storage', syncStorage);
      window.addEventListener('pageshow', scheduleDay);
      document.addEventListener('visibilitychange', scheduleDay);
    }
    return () => {
      if (--surfaces) return;
      clearTimeout(midnight);
      window.removeEventListener('storage', syncStorage);
      window.removeEventListener('pageshow', scheduleDay);
      document.removeEventListener('visibilitychange', scheduleDay);
    };
  }

  function connectFly(callback) {
    flyTo = callback;
    return () => {
      if (flyTo === callback) flyTo = null;
    };
  }

  function showOnGlobe() {
    refresh();
    if (!flyTo || result.value !== 'correct') return false;
    try {
      return flyTo(mission.value.destination) !== false;
    } catch {
      return false;
    }
  }

  return {
    profile,
    storageAvailable,
    day,
    selected,
    mission,
    streak,
    dailyDone,
    result,
    attach,
    refresh,
    select,
    answer,
    syncStorage,
    connectFly,
    showOnGlobe,
  };
});

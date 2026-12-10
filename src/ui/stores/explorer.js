import { computed, ref, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import {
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
    return {
      profile: normalizeProfile(
        JSON.parse(storage.getItem(EXPLORER_STORAGE_KEY) || 'null'),
      ),
      available: true,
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

  function refresh() {
    const previous = day.value;
    day.value = utcDay();
    if (selected.value === null && previous !== day.value) result.value = null;
  }

  function select(id = null) {
    refresh();
    if (id !== null && !MISSIONS.some((entry) => entry.id === id)) return;
    selected.value = id;
    result.value = null;
  }

  function answer(choice) {
    refresh();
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
    if (event?.key === null || event?.newValue === null) {
      profile.value = emptyProfile();
      storageAvailable.value = true;
      result.value = null;
      return;
    }
    const stored = readProfile();
    if (!stored.available) {
      storageAvailable.value = false;
      return;
    }
    const combined = mergeProfiles(profile.value, stored.profile);
    profile.value = combined;
    storageAvailable.value =
      JSON.stringify(combined) === JSON.stringify(stored.profile) ||
      writeProfile(combined);
  }

  function connectFly(callback) {
    flyTo = callback;
    return () => {
      if (flyTo === callback) flyTo = null;
    };
  }

  function showOnGlobe() {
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
    selected,
    mission,
    streak,
    dailyDone,
    result,
    refresh,
    select,
    answer,
    syncStorage,
    connectFly,
    showOnGlobe,
  };
});

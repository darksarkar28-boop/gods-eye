import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';
import { cameraCredit } from '../cameraCredit.js';
import { useEntityCardStore } from './entityCard.js';

export const WALL_SIZES = [2, 3, 4];
export const WALL_CAPACITY = 16;

/**
 * Wall membership is local to this app instance. A wall pin is deliberately
 * independent of the Pinned tab's stills and the single bottom-right dock.
 * Only catalog identities and labels are retained, never URLs or players.
 */
export const useCameraWallStore = defineStore('gev-camera-wall', () => {
  const cards = useEntityCardStore();
  const feeds = shallowRef([]);
  const size = ref(2);
  const page = ref(0);
  const right = ref(false);
  const collapsed = ref(false);
  const adding = ref(false);
  const audio = ref('');
  const selected = ref('');
  const focusResult = ref('');
  const perPage = computed(() => size.value ** 2);
  const pages = computed(() =>
    Math.max(1, Math.ceil(feeds.value.length / perPage.value)),
  );
  const visible = computed(() => {
    const first = page.value * perPage.value;
    return feeds.value.slice(first, first + perPage.value);
  });
  const full = computed(() => feeds.value.length >= WALL_CAPACITY);
  const off = computed(() => cards.layerOff('cctv'));
  const has = (id) => feeds.value.some((feed) => feed.id === id);

  function navigate(index) {
    adding.value = false;
    focusResult.value = '';
    page.value = Math.max(0, Math.min(index, pages.value - 1));
    if (!visible.value.some((feed) => feed.id === audio.value))
      audio.value = '';
  }
  function resize(next) {
    if (!WALL_SIZES.includes(next)) return;
    const first = page.value * perPage.value;
    size.value = next;
    navigate(Math.floor(first / perPage.value));
  }
  function pin(id) {
    if (!id || has(id) || full.value || off.value) return false;
    const info = cards.cameraDetails(id);
    if (!info || info.browserOnly) return false;
    feeds.value = [
      ...feeds.value,
      {
        id,
        name: info.name || id,
        credit: cameraCredit(info),
      },
    ];
    if (feeds.value.length > perPage.value)
      size.value = Math.ceil(Math.sqrt(feeds.value.length));
    collapsed.value = false;
    navigate(0);
    return true;
  }
  function remove(id) {
    feeds.value = feeds.value.filter((feed) => feed.id !== id);
    if (selected.value === id) selected.value = '';
    navigate(page.value);
  }
  function close() {
    feeds.value = [];
    selected.value = '';
    collapsed.value = false;
    navigate(0);
  }
  function fly(id) {
    if (off.value || !has(id)) return;
    focusResult.value =
      cards.layerModule('cctv')?.focusCamera?.(id, 1.8) ?? 'no-active-camera';
    selected.value = focusResult.value === 'focused' ? id : '';
  }

  // The picker only reads a catalog while open. Stop at a small list so even
  // large camera packs do not mount thousands of rows in the wall.
  function candidates(query) {
    const layer = cards.layerModule('cctv');
    if (!layer || off.value) return [];
    const records =
      layer.getInspectorContextPoints?.().points ??
      layer.getAnalystRecords?.() ??
      [];
    const needle = query.trim().toLowerCase();
    const result = [];
    for (const record of records) {
      const id = String(record.id);
      if (has(id)) continue;
      if (
        needle &&
        ![record.name, record.city, record.provider, id].some(
          (value) => value && String(value).toLowerCase().includes(needle),
        )
      )
        continue;
      const info = cards.cameraDetails(id);
      if (!info || info.browserOnly) continue;
      result.push({
        id,
        name: info.name || id,
        detail: [info.city, info.provider].filter(Boolean).join(' · '),
      });
      if (result.length === 30) break;
    }
    return result;
  }
  return {
    feeds,
    size,
    page,
    pages,
    visible,
    full,
    off,
    right,
    collapsed,
    adding,
    audio,
    selected,
    focusResult,
    has,
    navigate,
    resize,
    pin,
    remove,
    close,
    fly,
    candidates,
  };
});

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatNumber, t } from '../../i18n/index.js';
import {
  useCameraWallStore,
  WALL_CAPACITY,
  WALL_SIZES,
} from '../stores/cameraWall.js';
import { useEntityCardStore } from '../stores/entityCard.js';
import UiButton from '../kit/UiButton.vue';
import UiCloseButton from '../kit/UiCloseButton.vue';
import UiSearchField from '../kit/UiSearchField.vue';
import CameraWallIcon from './CameraWallIcon.vue';
import CameraWallTile from './CameraWallTile.vue';

const wall = useCameraWallStore();
const cards = useEntityCardStore();
const now = ref(Date.now());
const hidden = ref(true);
const query = ref('');
const search = ref(null);
const adding = computed(() => wall.adding && !wall.off && !wall.collapsed);
const options = computed(() => {
  if (!adding.value) return [];
  void cards.layerRevision;
  return wall.candidates(query.value);
});
watch(
  adding,
  (open) => {
    if (open) search.value?.focus();
    else query.value = '';
  },
  { flush: 'post' },
);

const modeChanged = () => {
  hidden.value =
    document.hidden ||
    ['cockpit-mode', 'ui-clean-view', 'recording-mode', 'stories-mode'].some(
      (name) => document.body.classList.contains(name),
    );
};
let observer;
onMounted(() => {
  modeChanged();
  document.addEventListener('visibilitychange', modeChanged);
  observer = new MutationObserver(modeChanged);
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ['class'],
  });
});
onBeforeUnmount(() => {
  observer?.disconnect();
  document.removeEventListener('visibilitychange', modeChanged);
});

// One clock for all visible feeds. Hidden pages never hold a decoder,
// audio track, network request, or camera lease.
const running = computed(() => !hidden.value && !wall.collapsed && !wall.off);
watch(
  running,
  (active, _, cleanup) => {
    if (!active) {
      wall.audio = '';
      wall.adding = false;
      return;
    }
    now.value = Date.now();
    const timer = setInterval(() => (now.value = Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  },
  { immediate: true },
);
const notice = computed(() => {
  if (wall.off) return t('Turn on Cameras to resume.');
  if (wall.focusResult === 'tracking-holds-view')
    return t('Tracking holds the view');
  if (wall.focusResult === 'cockpit-active') return t('Cockpit is active');
  if (wall.focusResult === 'no-active-camera') return t('Unavailable');
  return '';
});
</script>

<template>
  <Teleport to="body">
    <section
      v-if="!hidden"
      class="camera-wall"
      :class="{ 'is-right': wall.right, 'is-collapsed': wall.collapsed }"
      :aria-label="t('Camera wall')"
      :data-size="wall.size"
      :style="{ '--wall-columns': wall.size }"
      @keydown.esc.stop.prevent="
        wall.adding ? (wall.adding = false) : (wall.collapsed = true)
      "
    >
      <header>
        <CameraWallIcon name="grid" />
        <h3>{{ t('Camera wall') }}</h3>
        <bdi class="camera-wall__count"
          >{{ formatNumber(wall.feeds.length) }}/{{
            formatNumber(WALL_CAPACITY)
          }}</bdi
        >
        <time v-if="running" dir="ltr"
          >{{ new Date(now).toISOString().slice(11, 19) }}Z</time
        >
        <UiButton
          v-if="wall.audio"
          :label="t('Mute all')"
          @click="wall.audio = ''"
          ><CameraWallIcon name="muted"
        /></UiButton>
        <UiButton
          :label="wall.right ? t('Dock left') : t('Dock right')"
          @click="wall.right = !wall.right"
        >
          <CameraWallIcon :name="wall.right ? 'left' : 'right'" />
        </UiButton>
        <UiButton
          :label="wall.collapsed ? t('Expand') : t('Collapse')"
          @click="wall.collapsed = !wall.collapsed"
        >
          <CameraWallIcon :name="wall.collapsed ? 'down' : 'up'" />
        </UiButton>
        <UiCloseButton
          :label="t('Close camera wall')"
          :title="t('Close camera wall')"
          @click="wall.close()"
        />
      </header>
      <template v-if="!wall.collapsed">
        <div class="camera-wall__toolbar">
          <div
            class="camera-wall__layouts"
            role="group"
            :aria-label="t('Grid size')"
          >
            <UiButton
              v-for="n in WALL_SIZES"
              :key="n"
              :pressed="wall.size === n"
              @click="wall.resize(n)"
            >
              <bdi dir="ltr">{{ formatNumber(n) }}×{{ formatNumber(n) }}</bdi>
            </UiButton>
          </div>
          <div v-if="wall.pages > 1" class="camera-wall__pages">
            <UiButton
              :label="t('Previous page')"
              :disabled="!wall.page"
              @click="wall.navigate(wall.page - 1)"
              >‹</UiButton
            >
            <bdi
              >{{ formatNumber(wall.page + 1) }}/{{
                formatNumber(wall.pages)
              }}</bdi
            >
            <UiButton
              :label="t('Next page')"
              :disabled="wall.page === wall.pages - 1"
              @click="wall.navigate(wall.page + 1)"
              >›</UiButton
            >
          </div>
          <UiButton
            class="camera-wall__add"
            :disabled="wall.off || wall.full"
            :pressed="adding"
            @click="wall.adding = !adding"
          >
            {{
              wall.full
                ? t('Wall full')
                : adding
                  ? t('Cancel')
                  : t('Add camera')
            }}
          </UiButton>
        </div>
        <p v-if="notice" class="camera-wall__note" role="status">{{
          notice
        }}</p>
        <div v-if="running" class="camera-wall__content">
          <div v-if="adding" class="camera-wall__picker">
            <UiSearchField
              ref="search"
              v-model="query"
              class="camera-wall__search"
              role="search"
              autocomplete="off"
              spellcheck="false"
              :label="t('Search cameras')"
              :placeholder="t('Search cameras')"
              @keydown.stop
              @escape.prevent="wall.adding = false"
            />
            <div class="ui-scroll">
              <UiButton
                v-for="camera in options"
                :key="camera.id"
                :data-add-camera="camera.id"
                @click="wall.pin(camera.id)"
              >
                <bdi>{{ camera.name }}</bdi>
                <small>{{ camera.detail }}</small>
              </UiButton>
              <p v-if="!options.length">{{ t('No results') }}</p>
            </div>
          </div>
          <div class="camera-wall__scroll ui-scroll">
            <div class="camera-wall__grid">
              <CameraWallTile
                v-for="feed in wall.visible"
                :key="feed.id"
                :feed="feed"
                :now="now"
              />
              <div
                v-for="gap in wall.size ** 2 - wall.visible.length"
                :key="gap"
                class="camera-wall__empty"
              >
                <UiButton
                  v-if="gap === 1 && !wall.full"
                  :label="t('Add camera')"
                  @click="wall.adding = true"
                >
                  <CameraWallIcon name="plus" />
                </UiButton>
                <bdi v-else aria-hidden="true">{{
                  formatNumber(wall.visible.length + gap)
                }}</bdi>
              </div>
            </div>
          </div>
        </div>
      </template>
    </section>
  </Teleport>
</template>

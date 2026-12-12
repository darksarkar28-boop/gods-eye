<script setup>
import { computed, toRef } from 'vue';
import { t } from '../../i18n/index.js';
import { useEntityCardStore } from '../stores/entityCard.js';
import { useCameraWallStore } from '../stores/cameraWall.js';
import { useWallFeed } from './wallFeed.js';
import UiButton from '../kit/UiButton.vue';
import UiCloseButton from '../kit/UiCloseButton.vue';
import CameraWallIcon from './CameraWallIcon.vue';

const props = defineProps({
  feed: { type: Object, required: true },
  now: { type: Number, required: true },
});
const wall = useCameraWallStore();
const { id, name, credit } = props.feed;
const { video, picture, image, state, kind, playing, settle, retry } =
  useWallFeed(
    id,
    useEntityCardStore().layerModule('cctv'),
    wall,
    toRef(props, 'now'),
  );
const sound = computed(() => wall.audio === id);
const isVideo = computed(() => ['hls', 'mp4', 'webm'].includes(kind.value));
const status = computed(() => {
  if (state.value === 'loading') return t('Loading…');
  if (state.value === 'failed') return t('Unavailable');
  if (state.value === 'stalled') return t('Stalled');
  if (kind.value === 'still') return t('Snapshot');
  return kind.value === 'hls' || kind.value === 'mjpeg'
    ? t('Live')
    : t('Video');
});
</script>

<template>
  <article
    class="camera-wall__tile"
    :class="{ 'is-selected': wall.selected === id }"
    :data-camera="id"
    :data-state="state"
  >
    <video
      v-show="isVideo"
      ref="video"
      muted
      playsinline
      disablepictureinpicture
      disableRemotePlayback
      aria-hidden="true"
      @playing="playing"
    />
    <img
      v-if="image"
      ref="picture"
      :key="image.version"
      :src="image.url"
      alt=""
      @load="settle"
      @error="settle"
    />
    <UiButton
      class="camera-wall__fly"
      :label="t('Fly to {name}', { name })"
      @click="wall.fly(id)"
    >
      <span class="camera-wall__status">{{ status }}</span>
      <span class="camera-wall__caption">
        <bdi>{{ name }}</bdi>
        <bdi v-if="credit" :title="credit">{{ credit }}</bdi>
      </span>
    </UiButton>
    <div class="camera-wall__controls">
      <UiButton
        v-if="isVideo && state === 'playing'"
        :label="
          sound ? t('Mute {name}', { name }) : t('Unmute {name}', { name })
        "
        :pressed="sound"
        @click="wall.audio = sound ? '' : id"
      >
        <CameraWallIcon :name="sound ? 'sound' : 'muted'" />
      </UiButton>
      <UiCloseButton
        :label="t('Unpin {name}', { name })"
        :title="t('Remove from wall')"
        @click="wall.remove(id)"
      />
    </div>
    <UiButton
      v-if="state === 'failed' || state === 'stalled'"
      class="camera-wall__retry"
      @click="retry"
    >
      {{ t('Retry') }}
    </UiButton>
  </article>
</template>

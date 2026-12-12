import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { canKeepCameraFrame, isBlankFrame } from '../frameStill.js';

const STALL_MS = 15000;
const REQUEST_MS = 30000;

// A shared clock keeps repeated clips in phase even when pinned at different
// times. HLS providers have independent clocks. Correct large drift toward a
// common live offset only within the seekable window each actually provides.
export function alignPlayback(video, type, now) {
  if (video.readyState < 2 || video.seeking || video.paused) return;
  try {
    if (type === 'hls') {
      const last = video.seekable.length - 1;
      if (last < 0) return;
      const end = video.seekable.end(last);
      const start = video.seekable.start(last);
      if (end - start >= 14 && Math.abs(end - video.currentTime - 10) > 5)
        video.currentTime = end - 10;
    } else if (Number.isFinite(video.duration) && video.duration > 0) {
      const phase = (now / 1000) % video.duration;
      if (Math.abs(phase - video.currentTime) > 0.75) video.currentTime = phase;
    }
  } catch {
    // A live seekable range may disappear while the playlist rotates.
  }
}

/** Own exactly one visible tile. The wall supplies one tick for every tile. */
export function useWallFeed(id, layer, wall, clock) {
  const video = ref(null);
  const picture = ref(null);
  const image = shallowRef(null);
  const state = ref('loading');
  const kind = ref('');
  let generation = 0;
  let handle;
  let pending;
  let nextRead = 0;
  let started = 0;
  let position = -1;
  let lastFrame = 0;

  function clearImage() {
    // Removing an <img> from the DOM alone can leave an MJPEG request open.
    picture.value?.removeAttribute('src');
    image.value?.release?.();
    image.value = null;
  }
  function stop() {
    generation++;
    pending?.abort();
    pending = null;
    if (video.value) video.value.muted = true;
    if (wall.audio === id) wall.audio = '';
    handle?.dispose();
    handle = null;
    clearImage();
  }
  function fail() {
    stop();
    state.value = 'failed';
  }

  async function readStill(now) {
    const request = new AbortController();
    pending = request;
    started = now;
    try {
      const frame = layer.frameUrlForCamera(id);
      if (!frame) return fail();
      nextRead = now + Math.max(10000, frame.refreshMs || 0);
      let result;
      if (frame.readImage) {
        result = await frame.readImage(request.signal, { liveOnly: true });
        if (request.signal.aborted || !canKeepCameraFrame(result.sourceKind)) {
          result.release?.();
          if (!request.signal.aborted) fail();
          return;
        }
      } else {
        // URL-only camera adapters may serve a registered frame directly.
        const url = frame.url;
        result = {
          url: url.startsWith('/api/cctv/frame/')
            ? url + (url.includes('?') ? '&' : '?') + 'liveOnly=1'
            : url,
        };
      }
      clearImage();
      image.value = { ...result, version: ++generation };
    } catch {
      if (!request.signal.aborted) fail();
    }
  }

  function settle(event) {
    const el = event.target;
    if (
      el !== picture.value ||
      !image.value ||
      el.getAttribute('src') !== image.value.url
    )
      return;
    if (event.type === 'error') return fail();
    if (kind.value === 'still' && isBlankFrame(el)) return fail();
    pending = null;
    state.value = 'playing';
  }

  function start() {
    stop();
    const token = generation;
    state.value = 'loading';
    started = lastFrame = clock.value;
    position = -1;
    try {
      const source = layer?.streamSourceForCamera?.(id, { includeMjpeg: true });
      kind.value = source?.feedType || 'still';
      if (!source) return void readStill(started);
      if (kind.value === 'mjpeg') {
        image.value = { url: source.url, version: token };
        return;
      }
      const next = layer.attachCameraStream(video.value, source, {
        onFailure: () => {
          if (token === generation) fail();
        },
      });
      if (token !== generation) next?.dispose();
      else if (!next) fail();
      else handle = next;
    } catch {
      fail();
    }
  }

  function playing() {
    if (!handle) return;
    lastFrame = clock.value;
    state.value = 'playing';
    alignPlayback(video.value, kind.value, clock.value);
  }
  watch(clock, (now) => {
    if (state.value === 'failed') return;
    if (pending || state.value === 'loading') {
      if (now - started >= REQUEST_MS) fail();
      return;
    }
    if (kind.value === 'still' && now >= nextRead) void readStill(now);
    if (!handle) return;
    const element = video.value;
    if (position !== element.currentTime && element.readyState >= 2) {
      lastFrame = now;
      position = element.currentTime;
      state.value = 'playing';
      alignPlayback(element, kind.value, now);
    } else if (now - lastFrame >= STALL_MS) {
      state.value = 'stalled';
      if (wall.audio === id) wall.audio = '';
    }
  });

  // Unmute only from the button gesture. A browser that blocks audio leaves
  // the control muted. The map, card and dock retain their own muted players.
  watch(
    () => wall.audio === id,
    (on, _, cleanup) => {
      const element = video.value;
      if (!element || !handle) return;
      element.muted = !on;
      if (on) {
        let current = true;
        cleanup(() => {
          current = false;
        });
        element.play()?.catch(() => {
          if (current && wall.audio === id) wall.audio = '';
        });
      }
    },
    { flush: 'sync' },
  );
  onMounted(start);
  onBeforeUnmount(stop);
  return {
    video,
    picture,
    image,
    state,
    kind,
    playing,
    settle,
    retry: start,
  };
}

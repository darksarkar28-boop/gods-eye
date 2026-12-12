import '../../testSupport/registerDom.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPinia } from 'pinia';
import { createApp, h, nextTick, ref } from 'vue';
import { useEntityCardStore } from '../stores/entityCard.js';
import { useCameraWallStore } from '../stores/cameraWall.js';
import { _setBlankFrameCheckForTest } from '../frameStill.js';
import { alignPlayback } from './wallFeed.js';
import CameraWall from './CameraWall.vue';

const find = (selector) => document.querySelector(selector);
const button = (label) => find('.camera-wall [aria-label="' + label + '"]');
const settle = async () => {
  for (let i = 0; i < 4; i++) await nextTick();
};
function hidden(value) {
  Object.defineProperty(document, 'hidden', { configurable: true, value });
  document.dispatchEvent(new Event('visibilitychange'));
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 100000 });
  document.body.replaceChildren();
  hidden(false);
  const pinia = createPinia();
  const enabled = ref(true);
  const records = Array.from({ length: 42 }, (_, i) => ({
    id: String(i + 1),
    name: 'Park ' + (i + 1),
    provider: 'Roads',
    city: i ? 'River' : 'Lake',
    browserOnly: i === 19,
    credit: 'City Council',
  }));
  const players = [];
  const frames = [];
  const flights = [];
  const layer = {
    cameraDetails: (id) => records.find((r) => r.id === id),
    getInspectorContextPoints: () => ({ points: records.values() }),
    streamSourceForCamera: (id) => ({ feedType: 'hls', url: 'fixture/' + id }),
    attachCameraStream(video, stream, { onFailure }) {
      video.play = async () => {};
      video.muted = true;
      const player = {
        video,
        stream,
        onFailure,
        stops: 0,
        dispose() {
          this.stops++;
        },
      };
      players.push(player);
      return player;
    },
    focusCamera(...args) {
      flights.push(args);
      return 'focused';
    },
    frameUrlForCamera(id) {
      return {
        url: '/api/cctv/frame/' + id,
        refreshMs: 12000,
        readImage(signal, options) {
          const frame = { signal, options, ...Promise.withResolvers() };
          frames.push(frame);
          return frame.promise;
        },
      };
    },
  };
  const cards = useEntityCardStore(pinia);
  cards.connect({
    dataManager: () => ({
      layers: new Map([['cctv', { module: layer }]]),
      isEnabled: () => enabled.value,
    }),
  });
  const wall = useCameraWallStore(pinia);
  const app = createApp({
    render: () => (wall.feeds.length ? h(CameraWall) : null),
  }).use(pinia);
  app.mount(document.body.appendChild(document.createElement('div')));
  t.after(() => {
    app.unmount();
    cards.connect(null);
    hidden(false);
    document.body.classList.remove('recording-mode');
    _setBlankFrameCheckForTest(null);
    assert.ok(
      players.every((p) => p.stops === 1 && p.video.muted),
      'every video released once and silent',
    );
  });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  return { wall, enabled, players, layer, frames, flights, tick };
}

test('wall fills 2, 3 and 4 column layouts, rejects duplicates, and pages without losing pins', async (t) => {
  const { wall, players } = fixture(t);
  assert.equal(wall.pin('missing'), false);
  assert.equal(wall.pin('20'), false);
  for (let i = 1; i <= 16; i++) {
    assert.ok(wall.pin(String(i)));
    assert.equal(wall.size, i <= 4 ? 2 : i <= 9 ? 3 : 4);
  }
  assert.equal(wall.pin('5'), false);
  assert.equal(wall.pin('17'), false);
  await settle();
  assert.equal(players.length, 16);
  assert.equal(find('.camera-wall__add').disabled, true);
  const first = find('video');
  button('Dock right').click();
  await settle();
  assert.ok(find('.camera-wall.is-right'));
  assert.ok(first === find('video'));
  assert.equal(players.length, 16);
  find('.camera-wall__layouts button').click();
  await settle();
  assert.ok(first === find('video'));
  assert.equal(players.filter((p) => p.stops).length, 12);
  assert.equal(wall.pages, 4);
  button('Next page').click();
  await settle();
  assert.equal(find('.camera-wall__tile').dataset.camera, '5');
  wall.navigate(3);
  for (const id of ['13', '14', '15', '16']) wall.remove(id);
  assert.equal(wall.page, 2);
  assert.equal(wall.feeds.length, 12);
  assert.ok(wall.pin('17'));
  await settle();
  assert.equal(wall.size, 4);
  assert.equal(wall.page, 0);
  button('Close camera wall').click();
  await settle();
  assert.equal(find('.camera-wall'), null);
  assert.equal(wall.feeds.length, 0);
});

test('search excludes browser-only feeds, preserves attribution and flies to the chosen camera', async (t) => {
  const { wall, flights, layer } = fixture(t);
  wall.pin('2');
  assert.equal(wall.candidates('').length, 30);
  assert.equal(wall.candidates('Park 20').length, 0);
  await settle();
  find('.camera-wall__add').click();
  await settle();
  const input = find('.camera-wall input');
  assert.ok(input === document.activeElement);
  input.value = 'LAKE';
  input.dispatchEvent(new Event('input'));
  await settle();
  find('[data-add-camera="1"]').click();
  await settle();
  assert.equal(wall.feeds.length, 2);
  assert.match(find('[data-camera="1"]').textContent, /Roads · City Council/);
  button('Fly to Park 1').click();
  await settle();
  assert.deepEqual(flights, [['1', 1.8]]);
  assert.equal(find('.is-selected').dataset.camera, '1');
  layer.focusCamera = () => 'tracking-holds-view';
  button('Fly to Park 2').click();
  await settle();
  assert.match(find('.camera-wall__note').textContent, /Tracking holds/);
  button('Unpin Park 1').click();
  await settle();
  assert.equal(wall.feeds.length, 1);
  button('Unpin Park 2').click();
  await settle();
  assert.equal(find('.camera-wall'), null);
});

test('audio starts muted, switches in a gesture, mutes all, stops on hide and never resumes by itself', async (t) => {
  const { wall, players, enabled } = fixture(t);
  wall.pin('1');
  wall.pin('2');
  await settle();
  for (const p of players) p.video.dispatchEvent(new Event('playing'));
  await settle();
  assert.deepEqual(
    players.map((p) => p.video.muted),
    [true, true],
  );
  button('Unmute Park 1').click();
  assert.deepEqual(
    players.map((p) => p.video.muted),
    [false, true],
  );
  button('Unmute Park 2').click();
  assert.deepEqual(
    players.map((p) => p.video.muted),
    [true, false],
  );
  await settle();
  button('Mute all').click();
  assert.deepEqual(
    players.map((p) => p.video.muted),
    [true, true],
  );
  button('Unmute Park 1').click();
  hidden(true);
  await settle();
  assert.equal(wall.audio, '');
  assert.equal(players.filter((p) => !p.stops).length, 0);
  hidden(false);
  await settle();
  assert.equal(players.filter((p) => !p.stops).length, 2);
  enabled.value = false;
  await settle();
  assert.equal(players.filter((p) => !p.stops).length, 0);
  assert.match(find('.camera-wall__note').textContent, /Turn on Cameras/);
  assert.equal(wall.pin('3'), false);
  enabled.value = true;
  await settle();
  button('Collapse').click();
  await settle();
  assert.equal(players.filter((p) => !p.stops).length, 0);
  button('Expand').click();
  await settle();
  assert.equal(players.filter((p) => !p.stops).length, 2);
  document.body.classList.add('recording-mode');
  await new Promise((resolve) => setTimeout(resolve, 10));
  await settle();
  assert.equal(players.filter((p) => !p.stops).length, 0);
});

test('a stalled or failed stream retries independently and ignores a retired decoder', async (t) => {
  const { wall, players, tick } = fixture(t);
  wall.pin('1');
  wall.pin('2');
  await settle();
  players[0].video.dispatchEvent(new Event('playing'));
  await tick(16000);
  assert.equal(find('[data-camera="1"]').dataset.state, 'stalled');
  find('.camera-wall__retry').click();
  await settle();
  assert.equal(players[0].stops, 1);
  players[0].onFailure();
  players[2].video.dispatchEvent(new Event('playing'));
  players[1].onFailure();
  await settle();
  assert.equal(find('[data-camera="1"]').dataset.state, 'playing');
  assert.equal(find('[data-camera="2"]').dataset.state, 'failed');
  assert.equal(players[1].stops, 1);
});

test('refresh uses real frames only, observes cadence, and aborts and releases late images', async (t) => {
  const { wall, layer, frames, tick } = fixture(t);
  layer.streamSourceForCamera = () => null;
  _setBlankFrameCheckForTest(() => false);
  wall.pin('1');
  await settle();
  const released = [];
  const resolve = (index, sourceKind) =>
    frames[index].resolve({
      url: 'blob:still' + index,
      sourceKind,
      release: () => released.push(index),
    });
  assert.deepEqual(frames[0].options, { liveOnly: true });
  resolve(0, 'synthetic');
  await settle();
  assert.equal(find('.camera-wall img'), null);
  assert.deepEqual(released, [0]);
  find('.camera-wall__retry').click();
  await settle();
  resolve(1, 'upstream-image');
  await settle();
  find('.camera-wall img').dispatchEvent(new Event('load'));
  await settle();
  assert.equal(find('.camera-wall__tile').dataset.state, 'playing');
  assert.equal(find('.camera-wall__status').textContent, 'Snapshot');
  await tick(11000);
  assert.equal(frames.length, 2);
  await tick(1000);
  assert.equal(frames.length, 3);
  wall.remove('1');
  await settle();
  assert.equal(frames[2].signal.aborted, true);
  resolve(2, 'upstream-image');
  await settle();
  assert.deepEqual(released, [0, 1, 2]);
});

test('MJPEG uses its registered image stream and never exposes audio', async (t) => {
  const { wall, layer, players } = fixture(t);
  layer.streamSourceForCamera = (id, options) =>
    options.includeMjpeg ? { feedType: 'mjpeg', url: 'blob:stream' } : null;
  wall.pin('1');
  await settle();
  find('.camera-wall img').dispatchEvent(new Event('load'));
  await settle();
  assert.equal(find('.camera-wall__status').textContent, 'Live');
  assert.equal(players.length, 0);
  assert.equal(button('Unmute Park 1'), null);
  const stream = find('.camera-wall img');
  stream.dispatchEvent(new Event('error'));
  await settle();
  assert.equal(stream.hasAttribute('src'), false);
  assert.equal(find('.camera-wall__tile').dataset.state, 'failed');
  find('.camera-wall__retry').click();
  await settle();
  const replacement = find('.camera-wall img');
  replacement.dispatchEvent(new Event('load'));
  stream.dispatchEvent(new Event('error'));
  await settle();
  assert.equal(find('.camera-wall__tile').dataset.state, 'playing');
  wall.close();
  await settle();
  assert.equal(replacement.hasAttribute('src'), false);
});

test('clock aligns finite clips and bounds corrections to a live seekable window', () => {
  const video = { readyState: 4, duration: 6, currentTime: 0 };
  alignPlayback(video, 'webm', 10000);
  assert.equal(video.currentTime, 4);
  video.seekable = { length: 1, start: () => 20, end: () => 52 };
  alignPlayback(video, 'hls', 10000);
  assert.equal(video.currentTime, 42);
  video.currentTime = 40;
  alignPlayback(video, 'hls', 20000);
  assert.equal(video.currentTime, 40);
  video.paused = true;
  alignPlayback(video, 'mp4', 10000);
  assert.equal(video.currentTime, 40);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FRAME_RATE,
  LOW_END_BACKGROUND_FPS,
  _resetRenderGovernorForTest,
  getPerformanceStats,
  holdContinuousRender,
  installRenderGovernor,
  isLowEndMode,
  recordFrameTiming,
  releaseContinuousRender,
  setLowEndMode,
} from './renderGovernor.js';

function fakeFrame() {
  const holds = new Set();
  const fpsHistory = [];
  return {
    fpsHistory,
    holdContinuous(owner) {
      holds.add(owner);
      return () => holds.delete(owner);
    },
    setTargetFps(fps) {
      fpsHistory.push(fps);
    },
    requestRender() {},
    onHeldChange() {
      return () => {};
    },
    onHoldsChange() {
      return () => {};
    },
    diagnostics() {
      return { holds: [...holds] };
    },
  };
}

test('setLowEndMode caps non-steering background holds at 30 FPS while preserving 60 FPS during steering', () => {
  _resetRenderGovernorForTest();
  const prevWindow = globalThis.window;
  const listeners = new Map();
  globalThis.window = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
  };
  try {
    const frame = fakeFrame();
    installRenderGovernor(frame);

    holdContinuousRender('ambient-layer');
    assert.equal(frame.fpsHistory.at(-1), DEFAULT_FRAME_RATE);

    setLowEndMode(true);
    assert.equal(isLowEndMode(), true);
    assert.equal(frame.fpsHistory.at(-1), LOW_END_BACKGROUND_FPS);

    // Active pointer drag restores full 60 FPS responsiveness
    listeners.get('pointerdown')({ pointerId: 1 });
    assert.equal(frame.fpsHistory.at(-1), DEFAULT_FRAME_RATE);

    // Releasing pointer returns to 30 FPS low-end background pacing
    listeners.get('pointerup')({ pointerId: 1 });
    assert.equal(frame.fpsHistory.at(-1), LOW_END_BACKGROUND_FPS);

    // Disabling low-end mode restores 60 FPS
    setLowEndMode(false);
    assert.equal(isLowEndMode(), false);
    assert.equal(frame.fpsHistory.at(-1), DEFAULT_FRAME_RATE);

    releaseContinuousRender('ambient-layer');
  } finally {
    _resetRenderGovernorForTest();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('recordFrameTiming tracks EMA frame time, estimated FPS, and dropped frames in O(1)', () => {
  _resetRenderGovernorForTest();
  assert.deepEqual(getPerformanceStats(), {
    lowEndMode: false,
    samples: 0,
    avgFrameMs: 0,
    estimatedFps: 0,
    droppedFrames: 0,
  });

  recordFrameTiming(16);
  recordFrameTiming(16);
  recordFrameTiming(28); // dropped (>20ms)
  recordFrameTiming(NaN); // ignored
  recordFrameTiming(-5); // ignored

  const stats = getPerformanceStats();
  assert.equal(stats.samples, 3);
  assert.equal(stats.droppedFrames, 1);
  assert.ok(stats.avgFrameMs > 16 && stats.avgFrameMs < 20);
  assert.ok(stats.estimatedFps >= 50 && stats.estimatedFps <= 63);

  _resetRenderGovernorForTest();
});

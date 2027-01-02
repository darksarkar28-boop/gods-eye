import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectTrackPlan, projectTracks } from './trackPipeline.js';
const query = {
  isOccluded: () => false,
  projectMany(src, out) {
    out.fill(50);
  },
};
test('100k positions are bounded, projected and drawn once, including a late tile event after disposal', () => {
  const items = Array(100001).fill({ lat: 1, lon: 0 });
  let render,
    tile,
    draws = 0,
    disposed = 0;
  const ports = {
    query,
    canvas: { clientWidth: 100, clientHeight: 100 },
    dataManager: {
      layers: new Map([
        [
          'flights',
          { enabled: true, module: { getAnalystRecords: () => items } },
        ],
      ]),
    },
    frame: {
      on(_, cb) {
        render = cb;
        return () => {};
      },
      requestRender() {},
    },
    tileset: {
      tileLoadProgressEvent: {
        addEventListener(cb) {
          tile = cb;
          return () => {
            disposed++;
          };
        },
      },
    },
  };
  const stats = [];
  const stop = connectTrackPlan(
    ports,
    {
      trackCapacity: 100000,
      dag: { topologicalOrder: ['ingest', 'lod-cull', 'webgpu-draw'] },
    },
    {
      draw(points, count) {
        draws++;
        assert.equal(count, 100000);
        assert.equal(points[0], 0);
      },
      destroy() {
        disposed++;
      },
    },
    (...s) => stats.push(s),
  );
  render();
  render();
  tile(2, 3);
  assert.deepEqual(stats.at(-1), [100000, 5]);
  stop();
  stop();
  tile(0, 0);
  render();
  assert.equal(draws, 1);
  assert.equal(disposed, 2);
  assert.equal(
    projectTracks([{ lat: NaN, lon: 1 }], query, 2, 2, new Float32Array(2)),
    0,
  );
});

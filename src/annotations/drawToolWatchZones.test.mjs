import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { drawMarkActions, drawMarkActionsFor } from './drawMarks.js';
import { createWatchZoneEngine } from './watchZones.js';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('drawTool and app wiring integrate Watch Zones without breaking Draw contracts', () => {
  const drawToolSrc = read('src/annotations/drawTool.js');
  const appToolsSrc = read('src/app/tools.js');
  const drawControlsSrc = read('src/ui/views/panels/DrawControls.vue');
  const watchPanelSrc = read('src/ui/views/panels/WatchZonePanel.vue');

  assert.match(drawToolSrc, /id: 'watch-zone'/);
  assert.match(drawToolSrc, /saveWatchZone: saveWatchZoneForMark/);
  assert.match(drawToolSrc, /#watch-zones-panel/);

  assert.match(appToolsSrc, /createWatchZoneEngine/);
  assert.match(appToolsSrc, /createLiveStreamReader\(dataManager\)/);
  assert.match(appToolsSrc, /watchZones\.start\(\)/);
  assert.match(appToolsSrc, /defer\(\(\) => watchZones\.destroy\(\)\)/);

  assert.ok(drawControlsSrc.includes('<WatchZonePanel />'));
  assert.ok(watchPanelSrc.includes('id="watch-zones-panel"'));
  assert.ok(watchPanelSrc.includes('id="watch-zone-editor"'));
});

test('watch-zone row action is offered for drawn polygons only (not lines or pins)', () => {
  const actions = drawMarkActions([
    {
      id: 'watch-zone',
      icon: 'notifications_active',
      shapes: ['area'],
      label: (name) => `Watch Zone for ${name}`,
      run: () => '',
    },
  ]);

  const area = {
    id: 'm-area',
    type: 'area',
    manual: true,
    ring: [
      [-122.5, 37.7],
      [-122.3, 37.7],
      [-122.3, 37.85],
      [-122.5, 37.85],
    ],
  };
  const line = {
    id: 'm-line',
    type: 'route',
    manual: true,
    path: [
      [-122.5, 37.7],
      [-122.3, 37.85],
    ],
  };
  const pin = {
    id: 'm-pin',
    type: 'pin',
    manual: true,
    lon: -122.4,
    lat: 37.75,
  };

  const areaOffer = drawMarkActionsFor(area, actions);
  assert.equal(areaOffer.actions.length, 1);
  assert.equal(areaOffer.actions[0].id, 'watch-zone');
  assert.equal(areaOffer.geometry.type, 'Polygon');

  assert.equal(drawMarkActionsFor(line, actions).actions.length, 0);
  assert.equal(drawMarkActionsFor(pin, actions).actions.length, 0);

  // Verify the offered polygon geometry feeds directly into createWatchZoneEngine
  const engine = createWatchZoneEngine({
    storage: null,
    readStreams: () => ({
      news: [
        {
          id: 'news-1',
          title: 'Coastal storm warning',
          lat: 37.78,
          lon: -122.4,
        },
      ],
    }),
  });
  const zone = engine.upsertZone({
    markId: area.id,
    name: 'Harbor Fence',
    geometry: areaOffer.geometry,
    rules: [{ kind: 'news', keywords: 'storm' }],
  });
  assert.ok(zone);
  const events = engine.evaluateNow();
  assert.equal(events.length, 1);
  assert.equal(events[0].zoneName, 'Harbor Fence');
  assert.match(events[0].entityLabel, /Coastal storm/);
  engine.destroy();
});

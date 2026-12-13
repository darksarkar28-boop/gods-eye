import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { changedTests } from '../../scripts/check-pr.mjs';
import { plan, features, checkEvidence } from '../../scripts/qa-roadmap.mjs';

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
const jobs = [
  ...workflow.matchAll(/^  ([\w-]+):\n    (?:#.*\n    )*name: /gm),
].map((match) => match[1]);
const required = workflow.match(/^    needs: \[(.+)\]$/m)[1].split(', ');
const check = workflow.match(/node <<'NODE'\n([\s\S]+?)\n +NODE\n/)[1];
function verdict(results) {
  runInNewContext(check, {
    process: { env: { RESULTS: JSON.stringify(results) } },
  });
}

test('every CI job feeds the always-running, unprivileged PR and merge queue decision', () => {
  assert.match(workflow, /^  pull_request:$/m);
  assert.match(workflow, /^  merge_group:$/m);
  assert.doesNotMatch(
    workflow,
    /pull_request_target|continue-on-error|paths-ignore/,
  );
  assert.match(
    workflow,
    /name: PR quality gate\n    if: \$\{\{ always\(\) \}\}/,
  );
  assert.deepEqual(
    required,
    jobs.filter((id) => id !== 'quality'),
  );
  assert.ok(
    required.includes('verify') &&
      required.includes('browser-regressions') &&
      required.includes('production'),
  );
  for (const command of [
    'npm test',
    'npm run build',
    'npm run check:pr',
    'npm run qa:tracking-ci',
    'npm run qa:roadmap\n',
    'npm ci --omit=dev',
    'npm audit --omit=dev --audit-level=high',
  ]) {
    assert.ok(workflow.includes(command), command);
  }
});

test('the exact workflow decision rejects failures, missing jobs, skips and cancellations', () => {
  const green = Object.fromEntries(
    required.map((id) => [id, { result: 'success' }]),
  );
  verdict(green);
  for (const id of required) {
    for (const result of ['failure', 'skipped', 'cancelled', undefined]) {
      assert.throws(
        () => verdict({ ...green, [id]: { result } }),
        /required job/,
      );
    }
    const missing = { ...green };
    delete missing[id];
    assert.throws(() => verdict(missing), /required job/);
  }
});

test('runtime edits and deletions need a real test path and changelog fragment', () => {
  const suite = 'src/ui/feature.test.mjs';
  const note = 'changelog.d/23-fix.md';
  for (const target of [
    'src/ui/Panel.vue',
    'server/api.js',
    'packages/embed/index.ts',
    'vite.config.js',
  ]) {
    assert.throws(
      () => changedTests([target, 'docs/feature.test.mjs', note], [suite]),
      /regression/,
    );
    assert.throws(() => changedTests([note], [target]), /regression/);
    assert.throws(() => changedTests([target, suite], [note]), /changelog/);
    assert.deepEqual(changedTests([target, suite, note], []), [suite]);
  }
  assert.deepEqual(changedTests(['README.md'], []), []);
});

test('roadmap scripts run once, for installed features only, with required tests', () => {
  assert.deepEqual(
    plan(() => false),
    [],
  );
  const all = plan(() => true);
  assert.equal(all.length, new Set(all).size);
  for (const feature of features) {
    const files = new Set([
      ...feature.markers,
      ...feature.tests,
      ...feature.gates.map((id) => 'scripts/qa-' + id + '.mjs'),
    ]);
    assert.deepEqual(
      plan((name) => files.has(name)),
      feature.gates,
    );
    for (const path of [
      ...feature.tests,
      'scripts/qa-' + feature.gates[0] + '.mjs',
    ]) {
      assert.throws(
        () => plan((name) => name !== path && files.has(name)),
        /missing/,
      );
    }
  }
});

test('a zero exit cannot substitute for tracking or strict room latency evidence', () => {
  checkEvidence('track', '  RESULT: 94 passed, 0 failed, 0 skipped');
  for (const output of [
    '',
    'RESULT: 0 passed, 0 failed, 0 skipped',
    'RESULT: 93 passed, 0 failed, 1 skipped',
    'RESULT: 93 passed, 1 failed, 0 skipped',
  ]) {
    assert.throws(() => checkEvidence('track', output));
  }
  const summary = (n, ms) =>
    'All ' + n + ' local updates below 150 ms. Maximum in ms ' + ms;
  checkEvidence('live-rooms', summary(12, 149.99));
  for (const output of [
    '',
    summary(11, 24),
    summary(12, 150),
    summary(12, 193),
  ]) {
    assert.throws(() => checkEvidence('live-rooms', output));
  }
  assert.throws(() => checkEvidence('firms', 'INCONCLUSIVE'));
});

test('offline tracking fixtures preserve ordered terrain results and leave other requests alone', async () => {
  const { trackingFixture } =
    await import('../../scripts/tracking-fixtures.mjs');
  const origin = 'http://127.0.0.1:4174';
  const get = (path, method = 'GET') =>
    trackingFixture(new URL(path, origin), origin, method);
  const points = '/api/terrain/heights?points=-97.7%2C30.2%3B-96.1%2C31.3';
  assert.deepEqual(
    get(points).results.map(({ lon, lat, ellipsoid }) => [lon, lat, ellipsoid]),
    [
      [-97.7, 30.2, 0],
      [-96.1, 31.3, 0],
    ],
  );
  assert.throws(() => get('/api/terrain/heights?points=0,91'), /Invalid/);
  assert.equal(get(points, 'POST'), null);
  assert.equal(get('https://example.invalid' + points), null);
  assert.equal(get('/api/unknown'), null);
  assert.equal(get('/api/flights'), null);
  assert.deepEqual(get('/api/rail/trains/capmetro-rail').trains, []);
  assert.deepEqual(get('/api/transit/vehicles/capmetro-austin').vehicles, []);
  assert.equal(
    get('/api/weather-effects?latitude=30&longitude=-97').coordinates.latitude,
    30,
  );
});

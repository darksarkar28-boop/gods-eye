import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const url = 'http://127.0.0.1:4174';
// Run all installed features, including on later, unrelated PRs. A feature
// cannot silently opt out by removing its browser script or unit suite.
// Only list reviewed, keyless entry points. Some qa-* modules are helpers.
export const features = [
  {
    name: 'Sun study',
    markers: ['src/sky/sunStudy.js', 'src/ui/views/panels/SunStudy.vue'],
    tests: ['src/sky/sunStudy.test.mjs'],
    gates: ['sun-study'],
  },
  {
    name: 'Low-end GPU',
    markers: ['src/render/hardwareTier.js'],
    tests: [
      'src/render/hardwareTier.test.mjs',
      'src/renderGovernorLowEnd.test.mjs',
    ],
    gates: ['low-end-gpu'],
  },
  {
    name: 'Watch zones',
    markers: [
      'src/annotations/watchZones.js',
      'src/ui/views/panels/WatchZonePanel.vue',
    ],
    tests: [
      'src/annotations/watchZones.test.mjs',
      'src/annotations/watchZoneStreams.test.mjs',
      'src/annotations/drawToolWatchZones.test.mjs',
    ],
    gates: ['draw-tool', 'firms'],
  },
  {
    name: 'Flood',
    markers: ['src/viewFlood.js', 'src/render/cesium/floodSurface.js'],
    tests: [
      'src/viewFlood.test.mjs',
      'src/render/cesium/floodSurface.test.mjs',
    ],
    gates: ['flood-surface'],
  },
  {
    name: 'Explorer',
    markers: [
      'src/explorer/missions.js',
      'src/ui/views/panels/ExplorerMissions.vue',
    ],
    tests: [
      'src/explorer/missions.test.mjs',
      'src/ui/explorerMissions.test.mjs',
    ],
    gates: ['explorer'],
  },
  {
    name: 'Embed SDK',
    markers: ['packages/embed/index.js', 'packages/embed/package.json'],
    tests: ['src/app/embed.test.mjs', 'src/tooling/embedSdk.test.mjs'],
    gates: ['embed-package'],
  },
  {
    name: 'Live rooms',
    markers: [
      'server/standalone/liveRooms.js',
      'src/rooms/protocol.js',
      'src/ui/views/panels/LiveRoom.vue',
    ],
    tests: [
      'server/standalone/liveRooms.test.mjs',
      'src/rooms/board.test.mjs',
      'src/rooms/cursors.test.mjs',
      'src/ui/views/panels/LiveRoom.test.mjs',
    ],
    gates: ['live-rooms'],
  },
  {
    name: 'Camera wall',
    markers: ['src/ui/cctv/CameraWall.vue', 'src/ui/stores/cameraWall.js'],
    tests: ['src/ui/cctv/cameraWall.test.mjs'],
    gates: ['camera-wall'],
  },
  {
    name: 'Wildfire',
    markers: [
      'src/wildfire/controller.js',
      'src/ui/views/panels/WildfirePreview.vue',
    ],
    tests: ['src/wildfire/controller.test.mjs', 'src/wildfire/spread.test.mjs'],
    gates: ['wildfire', 'firms'],
  },
];
const commands = {
  'sun-study': { dev: true, args: [url] },
  'low-end-gpu': { args: ['--offline', '--headless'] },
  'draw-tool': { dev: true },
  firms: { dev: true, args: ['--fixtures', '--url', url] },
  'flood-surface': { dev: true, args: [url] },
  explorer: {},
  'embed-package': {},
  'live-rooms': { args: ['--check-latency'] },
  'camera-wall': {},
  wildfire: {},
};

export function plan(exists = existsSync) {
  const gates = new Set();
  for (const { name, markers, tests, gates: selected } of features) {
    if (!markers.some((path) => exists(path))) continue;
    for (const path of [...markers, ...tests]) {
      if (!exists(path)) throw new Error(name + ' is missing ' + path);
    }
    for (const gate of selected) {
      if (
        !Object.hasOwn(commands, gate) ||
        !exists('scripts/qa-' + gate + '.mjs')
      ) {
        throw new Error(name + ' is missing its QA gate: ' + gate);
      }
      gates.add(gate);
    }
  }
  return [...gates];
}

export function checkEvidence(gate, output) {
  if (gate === 'live-rooms') {
    const match = output.match(
      /All (\d+) local updates below 150 ms\. Maximum in ms ([\d.]+)\s*$/m,
    );
    if (!match || Number(match[1]) < 12 || !(Number(match[2]) < 150)) {
      throw new Error('Missing or failing live-room latency evidence');
    }
  }
  if (
    gate === 'track' &&
    !/^\s*RESULT: [1-9]\d* passed, 0 failed, 0 skipped\s*$/m.test(output)
  ) {
    throw new Error(
      'Tracking must finish with passing assertions and no failures or skips',
    );
  }
  if (gate === 'firms' && /INCONCLUSIVE/.test(output))
    throw new Error('Inconclusive FIRMS fixture');
}

async function run(gate) {
  const [script, ...args] =
    gate === 'track'
      ? [
          'scripts/track-regression.mjs',
          '--url',
          url,
          '--offline-imagery',
          '--offline-assets',
          '--offline-services',
          '--render-scale',
          '0.25',
        ]
      : ['scripts/qa-' + gate + '.mjs', ...(commands[gate].args ?? [])];
  console.log('Running node', script, ...args);
  const child = spawn(process.execPath, [script, ...args], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, QA_BASE_URL: url },
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (data) => {
    process.stdout.write(data);
    output = (output + data).slice(-65536);
  });
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (status !== 0)
    throw new Error(script + ' failed or was terminated, exit ' + status);
  checkEvidence(gate, output);
}

async function main(mode) {
  if (mode && mode !== '--track' && mode !== '--list')
    throw new Error('Unknown option ' + mode);
  const gates = mode === '--track' ? ['track'] : plan();
  console.log(
    'QA gates:',
    gates.join(', ') || 'No registered roadmap feature installed',
  );
  if (mode === '--list' || !gates.length) return;
  const dev = gates.filter((gate) => gate === 'track' || commands[gate].dev);
  if (dev.length) {
    const { createServer } = await import('vite');
    const server = await createServer({
      server: { host: '127.0.0.1', port: 4174, strictPort: true },
    });
    try {
      await server.listen();
      for (const gate of dev) await run(gate);
    } finally {
      await server.close();
    }
  }
  for (const gate of gates) if (!dev.includes(gate)) await run(gate);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main(process.argv[2]);
}

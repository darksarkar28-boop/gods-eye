// Inspect the actual npm tarball outside the repository dependency tree.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'gev-embed-'));
const run = (args) =>
  execFileSync(process.execPath, args, { cwd, encoding: 'utf8' });
const npm = (...args) =>
  run([process.env.npm_execpath, ...args, '--ignore-scripts', '--offline']);
try {
  writeFileSync(join(cwd, 'package.json'), '{"private":true,"type":"module"}');
  const [pack] = JSON.parse(npm('pack', resolve('packages/embed'), '--json'));
  assert.equal(pack.name, '@godseye/embed');
  npm(
    'install',
    './' + pack.filename,
    '--no-audit',
    '--no-fund',
    '--no-package-lock',
  );
  for (const entry of ['index', 'react', 'vue']) {
    for (const ext of ['.js', '.d.ts']) {
      assert.ok(
        existsSync(join(cwd, 'node_modules/@godseye/embed', entry + ext)),
        'Missing ' + entry + ext,
      );
    }
  }
  run([
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { mountGlobe } from '@godseye/embed';
    assert.equal(typeof mountGlobe, 'function');
    for (const peer of ['react', 'vue']) {
      assert.ok(import.meta.resolve('@godseye/embed/' + peer).endsWith('/' + peer + '.js'));
    }
  `,
  ]);
  writeFileSync(
    join(cwd, 'host.mts'),
    `
    import { mountGlobe } from '@godseye/embed';
    const globe = mountGlobe('#map', { url: 'https://example.invalid', apiKey: 'fixture' });
    await globe.ready;
    globe.destroy();
  `,
  );
  run([
    resolve('node_modules/typescript/bin/tsc'),
    '--noEmit',
    '--strict',
    '--module',
    'nodenext',
    'host.mts',
  ]);
  console.log(
    'Packed SDK installed. JS, TypeScript and adapter entry points verified.',
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

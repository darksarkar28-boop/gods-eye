import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { UNIT_TEST_NODE_FLAGS } from './run-unit-tests.mjs';

const unit = /^(src|server)\/.+\.test\.mjs$/;
const runtime =
  /^(?:(?:src|server|packages|build)\/.+\.(?:[cm]?[jt]sx?|vue)|vite\.config\.js)$/;
const fragment = /^changelog\.d\/\d+-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

export function changedTests(changed, deleted) {
  const tests = changed.filter((name) => unit.test(name));
  const code = [...changed, ...deleted].filter(
    (name) => runtime.test(name) && !unit.test(name),
  );
  if (code.length && !tests.length) {
    throw new Error(
      'Runtime changes require a new or updated regression test under src/ or server/ (*.test.mjs).',
    );
  }
  if (code.length && !changed.some((name) => fragment.test(name))) {
    throw new Error(
      'Document the runtime change in changelog.d/<pr-number>-<slug>.md.',
    );
  }
  return tests;
}

// Exercise each changed suite independently. A clean exit alone also admits
// empty files, todo placeholders and skipped regressions.
export function verifyTest(file) {
  const result = spawnSync(
    process.execPath,
    [
      ...UNIT_TEST_NODE_FLAGS,
      '--expose-gc',
      '--test',
      '--test-reporter=tap',
      file,
    ],
    { encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  const summary = result.stdout.slice(result.stdout.lastIndexOf('\n1..'));
  if (
    result.status !== 0 ||
    !/^# pass [1-9]\d*$/m.test(summary) ||
    !/^# skipped 0$/m.test(summary) ||
    !/^# todo 0$/m.test(summary) ||
    /^ok \d+ - (?:.*\/)?[^/\n]+\.test\.mjs$/m.test(result.stdout)
  ) {
    console.error(result.stdout, result.stderr);
    throw new Error(
      file + ' must contain passing tests with no skips or TODOs.',
    );
  }
  console.log(file, summary.trim());
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const base = process.argv[2] || 'origin/main';
  const ref = execFileSync(
    'git',
    ['rev-parse', '--verify', '--end-of-options', base + '^{commit}'],
    { encoding: 'utf8' },
  ).trim();
  // Include deletions and renames in the runtime decision, but never count
  // removing a test or fragment as adding coverage.
  const paths = (filter) =>
    execFileSync(
      'git',
      [
        'diff',
        '--no-renames',
        '--diff-filter=' + filter,
        '--name-only',
        '-z',
        ref + '...HEAD',
        '--',
      ],
      { encoding: 'utf8' },
    )
      .split('\0')
      .filter(Boolean);
  const files = changedTests(paths('AMT'), paths('D'));
  console.log('Base', ref, 'changed suites', files.length);
  for (const file of files) verifyTest(file);
}

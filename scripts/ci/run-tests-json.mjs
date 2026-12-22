#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
let outPath = null;
const testFiles = [];

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out' && args[i + 1]) {
    outPath = args[++i];
  } else {
    testFiles.push(args[i]);
  }
}

if (!outPath || testFiles.length === 0) {
  console.error(
    'Usage: run-tests-json.mjs --out <report.json> <test1.test.mjs> [test2.test.mjs ...]',
  );
  process.exit(2);
}

const startedAt = new Date().toISOString();
const proc = spawnSync(
  process.execPath,
  [
    '--import=./build/registerVue.js',
    '--import=./src/testSupport/loadCatalogs.mjs',
    '--test',
    '--test-reporter=tap',
    ...testFiles,
  ],
  {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  },
);

const stdout = proc.stdout || '';
const stderr = proc.stderr || '';

let total = 0;
let passed = 0;
let failed = 0;
let skipped = 0;

for (const line of stdout.split('\n')) {
  const mTests = line.match(/^#\s+tests\s+(\d+)/);
  if (mTests) total = Number(mTests[1]);
  const mPass = line.match(/^#\s+pass\s+(\d+)/);
  if (mPass) passed = Number(mPass[1]);
  const mFail = line.match(/^#\s+fail\s+(\d+)/);
  if (mFail) failed = Number(mFail[1]);
  const mSkip = line.match(/^#\s+skipped\s+(\d+)/);
  if (mSkip) skipped = Number(mSkip[1]);
}

const report = {
  runner: 'node:test',
  nodeVersion: process.version,
  startedAt,
  finishedAt: new Date().toISOString(),
  files: testFiles,
  total,
  passed,
  failed,
  skipped,
  exitCode: proc.status ?? 1,
};

fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(path.resolve(outPath), `${JSON.stringify(report, null, 2)}\n`);

if (stderr.trim()) {
  process.stderr.write(stderr);
}
console.log(JSON.stringify(report, null, 2));
process.exit(report.exitCode);

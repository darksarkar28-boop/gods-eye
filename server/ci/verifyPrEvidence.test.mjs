import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  verifyDiffText,
  verifyPrMetadataText,
  verifyTestReportFile,
} from '../../scripts/ci/verify-pr-evidence.mjs';

test('verifyTestReportFile accepts a 100% passing non-empty JSON test report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-ci-ok-'));
  const file = path.join(dir, 'report.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      total: 12,
      passed: 12,
      failed: 0,
      skipped: 0,
      exitCode: 0,
    }),
  );
  try {
    const res = verifyTestReportFile(file);
    assert.equal(res.passed, true);
    assert.deepEqual(res.errors, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyTestReportFile fails closed on missing, empty, failing, or skipped reports', () => {
  assert.equal(verifyTestReportFile('/nonexistent/report.json').passed, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-ci-bad-'));
  try {
    const cases = [
      { total: 0, passed: 0, failed: 0, skipped: 0, exitCode: 0 },
      { total: 5, passed: 4, failed: 1, skipped: 0, exitCode: 1 },
      { total: 5, passed: 4, failed: 0, skipped: 1, exitCode: 0 },
      { total: 5, passed: 5, failed: 0, skipped: 0, exitCode: 1 },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const f = path.join(dir, `bad-${i}.json`);
      fs.writeFileSync(f, JSON.stringify(cases[i]));
      const res = verifyTestReportFile(f);
      assert.equal(res.passed, false, `case ${i} must fail closed`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyDiffText rejects continue-on-error, skipped tests, hardcoded secrets, and Closes #19', () => {
  const cleanDiff = ['+++ b/core/example.js', '+export const ok = true;'].join(
    '\n',
  );
  assert.equal(verifyDiffText(cleanDiff).passed, true);

  const badWorkflow = [
    '+++ b/.github/workflows/ci.yml',
    '+      continue-on-error: true',
  ].join('\n');
  assert.equal(verifyDiffText(badWorkflow).passed, false);

  const badTest = [
    '+++ b/server/prod/sample.test.mjs',
    "+test.skip('should not skip', () => {});",
  ].join('\n');
  assert.equal(verifyDiffText(badTest).passed, false);

  const badSecret = [
    '+++ b/core/auth/bad.js',
    "+const secret = 'dev-secret';",
  ].join('\n');
  assert.equal(verifyDiffText(badSecret).passed, false);
});

test('verifyPrMetadataText blocks closing master tracker issues #1, #19, #20 and allows Part of', () => {
  assert.equal(verifyPrMetadataText('Part of #19 (R32-F01)').passed, true);
  assert.equal(verifyPrMetadataText('Closes #19').passed, false);
  assert.equal(verifyPrMetadataText('Fixes #20').passed, false);
  assert.equal(verifyPrMetadataText('Resolves #1').passed, false);
});

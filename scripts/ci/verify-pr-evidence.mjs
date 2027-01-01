#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const FORBIDDEN_DIFF_PATTERNS = [
  {
    name: 'continue-on-error-true',
    regex: /continue-on-error\s*:\s*true/i,
    fileFilter: (f) => f.startsWith('.github/workflows/'),
    message: 'Workflow files must not use continue-on-error: true',
  },
  {
    name: 'closes-master-tracker',
    regex: /\b(closes|fixes|resolves)\s+#(1|19|20)\b/i,
    fileFilter: (f) =>
      !f.endsWith('.md') && f !== 'server/ci/verifyPrEvidence.test.mjs',
    message:
      'Never use Closes/Fixes/Resolves on master tracker issues (#1, #19, #20); use Part of #<id>',
  },
  {
    name: 'skipped-test',
    regex: /\b(test|it|describe)\.(skip|todo)\s*\(/,
    fileFilter: (f) => f.endsWith('.test.mjs') || f.endsWith('.test.js'),
    message: 'Skipped or todo tests are forbidden in production PRs',
  },
  {
    name: 'hardcoded-signing-secret',
    regex:
      /['"](dev-secret|test-secret-default|changeme-secret|hardcoded-secret)['"]/i,
    fileFilter: (f) => f.startsWith('core/') && !f.includes('.test.'),
    message: 'Hardcoded signing secrets are forbidden in core/ runtime modules',
  },
];

/**
 * Validate a JSON test report produced by the repo's test runner.
 * Fails closed on missing file, invalid JSON, 0 tests, any failures, or any skipped tests.
 * @param {string} reportPath
 */
export function verifyTestReportFile(reportPath) {
  const errors = [];
  if (!reportPath || !fs.existsSync(reportPath)) {
    return {
      passed: false,
      errors: [`Test report file not found: ${reportPath}`],
    };
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch (err) {
    return {
      passed: false,
      errors: [`Invalid JSON in test report: ${err.message}`],
    };
  }
  const total = Number(report.total ?? report.numTotalTests ?? 0);
  const passed = Number(report.passed ?? report.numPassedTests ?? 0);
  const failed = Number(report.failed ?? report.numFailedTests ?? 0);
  const skipped = Number(report.skipped ?? report.numPendingTests ?? 0);
  const exitCode = Number(report.exitCode ?? (failed === 0 ? 0 : 1));

  if (!Number.isFinite(total) || total <= 0) {
    errors.push(`Test report must record total > 0 (got ${total})`);
  }
  if (!Number.isFinite(passed) || passed <= 0) {
    errors.push(`Test report must record passed > 0 (got ${passed})`);
  }
  if (failed !== 0) {
    errors.push(`Test report has failing tests: failed=${failed}`);
  }
  if (skipped !== 0) {
    errors.push(`Test report has skipped tests: skipped=${skipped}`);
  }
  if (exitCode !== 0) {
    errors.push(`Test report exitCode must be 0 (got ${exitCode})`);
  }
  if (passed !== total) {
    errors.push(`All tests must pass (passed=${passed}, total=${total})`);
  }

  return {
    passed: errors.length === 0,
    summary: { total, passed, failed, skipped, exitCode },
    errors,
  };
}

/**
 * Validate added lines in a unified diff string against forbidden patterns.
 * @param {string} diffText
 */
export function verifyDiffText(diffText) {
  const errors = [];
  let currentFile = '';
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const added = line.slice(1);
    // Ignore validator self-definitions and self-test fixtures
    if (
      currentFile === 'scripts/ci/verify-pr-evidence.mjs' ||
      currentFile === 'server/ci/verifyPrEvidence.test.mjs'
    ) {
      continue;
    }
    for (const rule of FORBIDDEN_DIFF_PATTERNS) {
      if (rule.fileFilter(currentFile) && rule.regex.test(added)) {
        errors.push(`[${rule.name}] ${currentFile}: ${rule.message}`);
      }
    }
  }
  return { passed: errors.length === 0, errors };
}

/**
 * Validate PR body / commit message text for evidence and forbidden tracker closure.
 * @param {string} text
 */
export function verifyPrMetadataText(text) {
  const errors = [];
  if (/\b(closes|fixes|resolves)\s+#(1|19|20)\b/i.test(text || '')) {
    errors.push(
      'PR/commit metadata must never close master tracker issues (#1, #19, #20); use Part of #<id>',
    );
  }
  return { passed: errors.length === 0, errors };
}

function main(argv) {
  const args = argv.slice(2);
  let testReportPath = null;
  let diffRange = null;
  let staged = false;
  let prBodyPath = null;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--test-report' && args[i + 1]) {
      testReportPath = args[++i];
    } else if (args[i] === '--diff' && args[i + 1]) {
      diffRange = args[++i];
    } else if (args[i] === '--staged') {
      staged = true;
    } else if (args[i] === '--pr-body' && args[i + 1]) {
      prBodyPath = args[++i];
    }
  }

  if (!testReportPath && !diffRange && !staged && !prBodyPath) {
    console.error(
      'Usage: verify-pr-evidence.mjs [--test-report <file.json>] [--diff <base..head>] [--staged] [--pr-body <file.md>]',
    );
    process.exit(2);
  }

  const allErrors = [];
  const results = {};

  if (testReportPath) {
    const r = verifyTestReportFile(path.resolve(testReportPath));
    results.testReport = r;
    if (!r.passed) allErrors.push(...r.errors);
  }

  if (diffRange || staged) {
    const gitArgs = staged
      ? ['diff', '--cached', '--unified=0']
      : ['diff', '--unified=0', diffRange];
    const diffText = execFileSync('git', gitArgs, {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    const r = verifyDiffText(diffText);
    results.diff = r;
    if (!r.passed) allErrors.push(...r.errors);
  }

  if (prBodyPath) {
    const text = fs.existsSync(prBodyPath)
      ? fs.readFileSync(prBodyPath, 'utf8')
      : '';
    const r = verifyPrMetadataText(text);
    results.prBody = r;
    if (!r.passed) allErrors.push(...r.errors);
  }

  const output = {
    status: allErrors.length === 0 ? 'PASSED' : 'FAILED',
    results,
    errors: allErrors,
  };
  console.log(JSON.stringify(output, null, 2));
  process.exit(allErrors.length === 0 ? 0 : 1);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  main(process.argv);
}

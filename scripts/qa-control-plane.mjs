import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { preview } from 'vite';
import puppeteer from 'puppeteer';
import { openProdDatabase, seedApiKey } from '../core/db/sqliteClient.js';

const dir = mkdtempSync(join(tmpdir(), 'gev-ui-'));
const dbPath = join(dir, 'preview.db');
const rawKey = randomBytes(32).toString('hex');
process.env.GODS_EYE_SQLITE_PATH = dbPath;
process.env.GODS_EYE_AUTH_SECRET = randomBytes(32).toString('base64url');
let browser, server;
try {
  const setup = openProdDatabase(dbPath);
  try {
    seedApiKey(setup.db, {
      tenantId: 'qa',
      actorId: 'maintainer',
      roles: ['operator'],
      permissions: ['prod:*'],
      rawKey,
    });
  } finally {
    setup.close();
  }
  server = await preview({
    preview: { host: '127.0.0.1', port: 0, open: false },
    logLevel: 'error',
  });
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await puppeteer.launch({
    headless: 'shell',
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      ...(process.env.GEV_QA_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    ],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(120000);
  await page.setViewport({ width: 1280, height: 840 });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (['http:', 'https:'].includes(url.protocol) && url.origin !== origin)
      void req.abort();
    else void req.continue();
  });
  const errors = [];
  page.on('pageerror', (e) => {
    errors.push(String(e));
    console.error(e.message);
  });
  await page.evaluateOnNewDocument(() =>
    localStorage.setItem('gev:smart-layers:v1', '0'),
  );
  await page.goto(origin + '/?welcome=0', {
    waitUntil: 'domcontentloaded',
    timeout: 120000,
  });
  const click = async (s) => {
    await page.waitForSelector(s + ':not([disabled])', { visible: true });
    await page.click(s);
  };
  const wait = async (s) => page.waitForSelector(s, { visible: true });
  const ready = async () => wait('#prod-load:not([disabled])');
  const article = '[data-testid="prod-control-plane"] article';
  await click('#prod-toggle');
  await page.type('#prod-key', 'invalid');
  await click('#prod-load');
  await wait('[data-testid="prod-control-plane"] [role=alert]');
  await page.click('#prod-key', { clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.focus('#prod-key');
  await page.keyboard.sendCharacter(rawKey);
  await click('#prod-load');
  await wait('#prod-title');
  await ready();
  const options = await page.$$eval('#prod-feature option', (nodes) =>
    nodes.map((n) => n.value),
  );
  assert.equal(options.length, 80);
  await page.type('#prod-title', 'Release approval');
  await click('#prod-save');
  await wait(article);
  await ready();
  await click(article + ' .edit');
  await page.type('#prod-title', ' revised');
  await click('#prod-save');
  await page.waitForFunction(
    (s) => document.querySelector(s)?.textContent.includes('revised'),
    {},
    article,
  );
  await click(article + ' .toggle');
  await wait(article + '[data-status=paused]');
  await ready();
  await page.select('#prod-feature', options[79]);
  await ready();
  assert.equal(await page.$(article), null);
  await page.select('#prod-feature', options[0]);
  await wait(article + '[data-status=paused]');
  await ready();
  await click(article + ' .remove');
  await click(article + ' .confirm-remove');
  await page.waitForSelector(article, { hidden: true });
  await ready();
  await click('#prod-close');
  await click('#prod-toggle');
  assert.equal(await page.$eval('#prod-key', (node) => node.value), '');
  assert.deepEqual(errors, []);
  console.log(
    'PASS: rejected key, authorized catalog (80), create, edit, pause, feature switch, delete, key clearance',
  );
} finally {
  await browser?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
}

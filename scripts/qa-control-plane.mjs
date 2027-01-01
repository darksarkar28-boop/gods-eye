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
    protocolTimeout: 300000,
    headless: 'shell',
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      ...(process.env.GEV_QA_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    ],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(120000);
  await page.setViewport({ width: 1152, height: 800, deviceScaleFactor: 0.5 });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = new URL(req.url());
    // Avoid scheduling unrelated live traffic during the local control test.
    const unrelated =
      url.pathname.startsWith('/api/') &&
      !url.pathname.startsWith('/api/v2/gods_eye/');
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      (url.origin !== origin || unrelated)
    )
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
  // Wait on the application's DOM updates. Software rendering and a background
  // tab must not block assertions on a requestAnimationFrame callback.
  console.log('Checking workspace controls in the production build');
  await page.evaluate(async (credential) => {
    async function until(selector, verify = () => true) {
      const start = performance.now();
      for (;;) {
        const node = document.querySelector(selector);
        if (node && !node.disabled && verify(node)) return node;
        if (performance.now() - start > 60000) {
          const alert = document.querySelector(
            '[data-testid="prod-control-plane"] [role=alert]',
          );
          throw new Error(
            'Control state timeout for ' +
              selector +
              ' ' +
              (alert?.textContent || ''),
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    async function click(selector) {
      const node = await until(
        selector,
        (el) =>
          el.getBoundingClientRect().width > 0 &&
          getComputedStyle(el).visibility === 'visible',
      );
      node.scrollIntoView({ block: 'nearest' });
      node.click();
    }
    async function input(selector, value) {
      const field = await until(selector);
      field.focus();
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const ready = () => until('#prod-load');
    const article = '[data-testid="prod-control-plane"] article';
    await click('#prod-toggle');
    await input('#prod-key', 'invalid');
    await click('#prod-load');
    await until('[data-testid="prod-control-plane"] [role=alert]');
    await input('#prod-key', credential);
    await click('#prod-load');
    await until('#prod-title');
    await ready();
    const picker = await until('#prod-feature');
    if (picker.options.length !== 80)
      throw new Error('Missing catalog options');
    async function choose(index) {
      picker.selectedIndex = index;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await ready();
      await until('#prod-title');
    }
    const globe = String.fromCodePoint(0x1f30d);
    await input('#prod-title', globe.repeat(2));
    await until(
      '#prod-title',
      () => document.querySelector('#prod-save').disabled,
    );
    await input('#prod-title', globe.repeat(160));
    await until('#prod-save');
    await input('#prod-title', 'Release approval');
    await click('#prod-save');
    await until(article, (el) => el.textContent.includes('Release approval'));
    await ready();
    await click(article + ' .edit');
    await input('#prod-title', 'Release approval revised');
    await click('#prod-save');
    await until(article, (el) => el.textContent.includes('revised'));
    await click(article + ' .toggle');
    await until(article + '[data-status=paused]');
    await ready();
    await choose(79);
    if (document.querySelector(article))
      throw new Error('Record leaked between features');
    await choose(0);
    await until(article + '[data-status=paused]');
    await click(article + ' .remove');
    await click(article + ' .confirm-remove');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await ready();
    await until('#prod-title');
    if (document.querySelector(article))
      throw new Error('Deleted record still visible');
    await choose(41);
    await until('#gnss-map');
    await input('#prod-title', 'Coastal receiver');
    await click('#prod-save');
    await until(article, (el) => el.textContent.includes('Coastal receiver'));
    const area = await until('#gnss-area');
    area.selectedIndex = 1;
    area.dispatchEvent(new Event('change', { bubbles: true }));
    await input('#gnss-index', '8928308280fffff');
    const observation = new Promise((resolve, reject) => {
      const listener = () => {
        if (document.querySelector('#gnss-map [role=status]')) resolve();
        else reject(new Error('Single feeder consensus'));
      };
      const observer = new MutationObserver(() => {
        if (!document.querySelector('#prod-load')?.disabled) {
          observer.disconnect();
          listener();
        }
      });
      observer.observe(document.querySelector('#prod-load'), {
        attributes: true,
        attributeFilter: ['disabled'],
      });
    });
    await click('#gnss-submit');
    await observation;
    if (
      document.querySelector('[data-testid="prod-control-plane"] [role=alert]')
    )
      throw new Error('Observation failed');
    await click(article + ' .remove');
    await click(article + ' .confirm-remove');
    await ready();
    await click('#prod-close');
    await click('#prod-toggle');
    if ((await until('#prod-key')).value !== '')
      throw new Error('Key retained after close');
  }, rawKey);
  assert.deepEqual(errors, []);
  console.log(
    'PASS: rejected key, authorized catalog (80), create, edit, pause, feature switch, delete, key clearance',
  );
} catch (error) {
  console.error('Control journey failed', error.message);
  throw error;
} finally {
  await browser?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
}

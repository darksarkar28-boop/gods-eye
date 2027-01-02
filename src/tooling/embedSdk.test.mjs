import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import { mountGlobe } from '../../packages/embed/index.js';

const origin = 'https://globe.example';
const options = { url: origin, apiKey: 'atlas-key' };
const tokyo = { lat: 35.68, lon: 139.76, altitude_m: 500000 };

function fixture(t, overrides = {}) {
  const window = new Window({
    url: 'https://travel.example/',
    settings: { disableIframePageLoading: true },
  });
  const host = window.document.createElement('main');
  window.document.body.append(host);
  const globe = mountGlobe(host, { ...options, ...overrides });
  const sent = [];
  const frame = { postMessage: (...args) => sent.push(args) };
  Object.defineProperty(globe.iframe, 'contentWindow', { value: frame });
  t.after(async () => {
    globe.destroy();
    await window.happyDOM.close();
  });
  const send = (data, { from = origin, source = frame } = {}) =>
    window.dispatchEvent(
      new window.MessageEvent('message', { origin: from, source, data }),
    );
  return { globe, host, sent, send };
}

test('the widget applies the initial view and trusts replies only from its own iframe', async (t) => {
  const { globe, host, sent, send } = fixture(t, {
    title: 'Travel Atlas',
    height: '480px',
    theme: { accent: '#023548' },
    camera: tokyo,
  });
  const frameUrl = new URL(globe.iframe.src);
  assert.equal(frameUrl.origin, origin);
  assert.equal(frameUrl.searchParams.get('embed'), '1');
  assert.equal(frameUrl.searchParams.get('embedKey'), 'atlas-key');
  assert.equal(globe.iframe.title, 'Travel Atlas');
  assert.equal(globe.element.style.height, '480px');

  send({ type: 'gev:ready' }, { from: 'https://other.example' });
  send({ type: 'gev:ready' }, { source: {} });
  await Promise.resolve();
  assert.deepEqual(sent, []);
  send({ type: 'gev:ready' });
  await Promise.resolve();
  assert.equal(sent.length, 1);
  const [[request, recipient]] = sent;
  assert.equal(recipient, origin);
  assert.equal(request.type, 'gev:view');
  assert.deepEqual(request.view.camera, {
    ...tokyo,
    heading_deg: undefined,
    pitch_deg: undefined,
  });
  send({ type: 'gev:view-applied', id: request.id, ok: true });
  await globe.ready;
  assert.ok(host.querySelector('.gev-embed__status').hidden);

  const flight = globe.setCamera({ lat: 1, lon: 2 });
  await Promise.resolve();
  assert.notEqual(sent[1][0].id, request.id);
  send({ type: 'gev:view-applied', id: sent[1][0].id, ok: false });
  await assert.rejects(flight, /did not finish moving/);
});

test('unmount rejects a pending request and removes only the owned widget', async (t) => {
  const { globe, host, send } = fixture(t);
  const other = host.ownerDocument.createElement('p');
  host.append(other);
  send({ type: 'gev:ready' });
  await globe.ready;
  const flight = globe.setCamera(tokyo);
  await Promise.resolve();
  globe.destroy();
  assert.deepEqual([...host.children], [other]);
  await assert.rejects(flight, /removed/);
  await assert.rejects(globe.setCamera(tokyo), /removed/);
});

test('a frame that never starts presents an error and rejects readiness', async (t) => {
  const { globe, host } = fixture(t, {
    timeoutMs: 5,
    errorText: 'Unavailable',
  });
  await assert.rejects(globe.ready, /did not report/);
  assert.equal(
    host.querySelector('.gev-embed__status').textContent,
    'Unavailable',
  );
});

test('invalid hosts, keys and camera positions are rejected before mounting', () => {
  assert.throws(
    () => mountGlobe(null, { ...options, url: 'http://globe.example' }),
    /HTTPS/,
  );
  assert.throws(
    () => mountGlobe(null, { ...options, url: origin + '?embed=1' }),
    /homepage/,
  );
  assert.throws(
    () => mountGlobe(null, { ...options, apiKey: 'invalid key' }),
    /API key/,
  );
  assert.throws(
    () => mountGlobe(null, { ...options, camera: { lat: 120, lon: 1 } }),
    /latitude/,
  );
});

test('public camera messages exclude workspace data and ignore lookalike hosts', async (t) => {
  const { globe, sent, send } = fixture(t);
  send({ type: 'gev:ready' });
  await globe.ready;
  const flight = globe.setCamera({
    ...tokyo,
    layers: ['private'],
    token: 'discard',
  });
  await Promise.resolve();
  const [[request, recipient]] = sent;
  assert.equal(recipient, origin);
  assert.deepEqual(JSON.parse(JSON.stringify(request.view)), { camera: tokyo });
  send(
    { type: 'gev:view-applied', id: request.id, ok: false },
    { from: origin + '.invalid' },
  );
  send({ type: 'gev:view-applied', id: request.id, ok: true });
  await flight;
});

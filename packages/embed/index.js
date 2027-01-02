const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const EMBED_KEY = /^[a-zA-Z0-9_-]{1,128}$/;

function embedUrl(host, key) {
  const url = new URL(host);
  if (
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['/', '/index.html'].includes(url.pathname)
  )
    throw new TypeError(
      'Use the HTTPS globe homepage URL (HTTP is allowed on loopback)',
    );
  if (typeof key !== 'string' || !EMBED_KEY.test(key))
    throw new TypeError(
      'The embed API key must contain letters, digits, underscores, or hyphens',
    );
  url.search = new URLSearchParams({ embed: '1', embedKey: key }).toString();
  return url;
}

function cameraPosition(camera) {
  const { lat, lon, altitude_m, heading_deg, pitch_deg } = camera ?? {};
  if (
    !Number.isFinite(lat) ||
    Math.abs(lat) > 90 ||
    !Number.isFinite(lon) ||
    Math.abs(lon) > 180
  )
    throw new TypeError('The camera needs latitude and longitude in degrees');
  if (
    (altitude_m !== undefined &&
      (!Number.isFinite(altitude_m) || altitude_m <= 0)) ||
    (heading_deg !== undefined && !Number.isFinite(heading_deg)) ||
    (pitch_deg !== undefined &&
      (!Number.isFinite(pitch_deg) || pitch_deg < -90 || pitch_deg > 0))
  )
    throw new TypeError(
      'Use a positive altitude in metres, a heading in degrees, and a pitch between -90 and 0',
    );
  return { lat, lon, altitude_m, heading_deg, pitch_deg };
}

function buildWidget(document, { title, theme, height, loadingText }) {
  const element = document.createElement('div');
  element.className = 'gev-embed';
  Object.assign(element.style, {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height,
    overflow: 'hidden',
    backgroundColor: theme.background ?? '#0b141c',
    color: theme.foreground ?? '#e7eef5',
    border: '1px solid',
    borderColor: theme.accent ?? '#526776',
    borderRadius: '8px',
  });
  if (title) {
    const label = document.createElement('div');
    label.className = 'gev-embed__title';
    label.textContent = title;
    Object.assign(label.style, {
      padding: '0.55rem 0.8rem',
      fontWeight: '600',
      borderBlockEnd: '1px solid',
      borderBlockEndColor: theme.accent ?? '#526776',
    });
    element.append(label);
  }

  const status = document.createElement('div');
  status.className = 'gev-embed__status';
  status.setAttribute('role', 'status');
  status.textContent = loadingText;
  status.style.padding = '0.4rem 0.8rem';
  const iframe = document.createElement('iframe');
  iframe.className = 'gev-embed__frame';
  iframe.title = title || 'Interactive 3D globe';
  iframe.referrerPolicy = 'no-referrer';
  iframe.allow = "camera 'none'; microphone 'none'; geolocation 'none'";
  Object.assign(iframe.style, {
    display: 'block',
    width: '100%',
    flex: '1 1 auto',
    minHeight: '0',
    border: '0',
  });
  element.append(status, iframe);
  return { element, status, iframe };
}

/** Mount an interactive globe hosted by a Gods Eye instance with an embed key. */
export function mountGlobe(
  target,
  {
    url: host,
    apiKey,
    title = '',
    theme = {},
    camera,
    height = 'min(65vh, 30rem)',
    timeoutMs = 60_000,
    loadingText = 'Loading globe…',
    errorText = 'Globe unavailable. Check the embed key and approved site.',
  } = {},
) {
  const url = embedUrl(host, apiKey);
  const initial = camera == null ? null : cameraPosition(camera);
  const container =
    typeof target === 'string' ? document.querySelector(target) : target;
  const doc = container?.ownerDocument;
  const window = doc?.defaultView;
  if (container?.nodeType !== 1 || !window)
    throw new TypeError(
      'Supply an element or a selector for the globe container',
    );
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2_147_483_647
  )
    throw new TypeError(
      'The timeout must be a positive number of milliseconds',
    );

  const { element, iframe, status } = buildWidget(doc, {
    title,
    theme,
    height,
    loadingText,
  });
  const pending = new Map();
  let revision = 0;
  let destroyed = false;
  let accept;
  let reject;
  const booted = new Promise((resolve, fail) => {
    accept = resolve;
    reject = fail;
  });
  const startupTimer = window.setTimeout(() => {
    window.removeEventListener('message', onMessage);
    reject(new Error('The globe did not report that it was ready'));
  }, timeoutMs);

  function onMessage(event) {
    if (event.origin !== url.origin || event.source !== iframe.contentWindow)
      return;
    const message = event.data;
    if (message?.type === 'gev:ready') {
      window.clearTimeout(startupTimer);
      accept();
    }
    if (message?.type !== 'gev:view-applied') return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    window.clearTimeout(request.timer);
    if (message.ok === true) request.resolve();
    else
      request.fail(new Error('The globe did not finish moving to that view'));
  }

  async function move(position) {
    await booted;
    const peer = iframe.contentWindow;
    if (destroyed || !peer) throw new Error('The globe has been removed');
    const id = `sdk-${++revision}`;
    return new Promise((resolve, fail) => {
      const timer = window.setTimeout(() => {
        pending.delete(id);
        fail(new Error('The globe did not respond to a camera request'));
      }, timeoutMs);
      pending.set(id, { resolve, fail, timer });
      peer.postMessage(
        { type: 'gev:view', id, view: { camera: position } },
        url.origin,
      );
    });
  }

  const ready = initial ? move(initial) : booted;
  void ready.then(
    () => {
      status.hidden = true;
    },
    () => {
      status.textContent = errorText;
    },
  );
  window.addEventListener('message', onMessage);
  iframe.src = url.href;
  container.append(element);

  return {
    element,
    iframe,
    ready,
    async setCamera(next) {
      await move(cameraPosition(next));
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      window.clearTimeout(startupTimer);
      window.removeEventListener('message', onMessage);
      const error = new Error('The globe has been removed');
      reject(error);
      for (const request of pending.values()) {
        window.clearTimeout(request.timer);
        request.fail(error);
      }
      pending.clear();
      element.remove();
    },
  };
}

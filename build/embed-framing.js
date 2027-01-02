/**
 * Framing policy for embed documents. The SDK passes a public key whose
 * origins come from GEV_EMBED_KEYS. Keyless embeds use the existing
 * GEV_EMBED_FRAME_ANCESTORS setting. Other documents keep the server's
 * default framing protection.
 */

const FRAMING_HEADERS = new Set(['x-frame-options', 'content-security-policy']);
const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const EMBED_KEY = /^[a-zA-Z0-9_-]{1,128}$/;
const DNS_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

/** The directives of a CSP header value, minus any frame-ancestors rule. */
function withoutFraming(value) {
  return String(value ?? '')
    .split(';')
    .map((directive) => directive.trim())
    .filter(Boolean)
    .filter((directive) => !/^frame-ancestors\b/i.test(directive));
}

function embedDocument(url) {
  try {
    const parsed = new URL(url || '/', 'http://localhost');
    if (
      parsed.searchParams.get('embed') === '1' &&
      (parsed.pathname === '/' || parsed.pathname.endsWith('.html'))
    )
      return parsed;
  } catch {
    // An invalid URL is handled by the normal server path.
  }
  return null;
}

/** Whether a request is for an embed-mode document. */
export function isEmbedDocumentRequest(url) {
  return embedDocument(url) !== null;
}

function embedOrigin(value) {
  if (typeof value !== 'string') return null;
  try {
    const { origin, protocol, hostname, href } = new URL(value);
    // A CSP host source accepts DNS names and the loopback IP. URL
    // canonicalizes ports and internationalized DNS names for the header.
    if (href !== `${origin}/` || !DNS_HOST.test(hostname)) return null;
    if (LOOPBACK.has(hostname) && protocol === 'http:') return origin;
    if (
      protocol === 'https:' &&
      (hostname === '127.0.0.1' || !/^[\d.]+$/.test(hostname))
    )
      return origin;
  } catch {
    // Invalid origins are reported with the rest of the configuration.
  }
  return null;
}

function readEmbedKeys(json) {
  const invalid = () =>
    new Error(
      'GEV_EMBED_KEYS must be a JSON object of embed keys and non-empty lists of HTTPS origins (HTTP loopback is allowed)',
    );
  let entries;
  try {
    entries = JSON.parse(json);
  } catch {
    throw invalid();
  }
  if (!entries || Array.isArray(entries) || typeof entries !== 'object')
    throw invalid();
  const keys = new Map();
  for (const [key, allowed] of Object.entries(entries)) {
    if (!EMBED_KEY.test(key) || !Array.isArray(allowed) || !allowed.length)
      throw invalid();
    const origins = allowed.map(embedOrigin);
    if (origins.includes(null)) throw invalid();
    keys.set(key, [...new Set(origins)].join(' '));
  }
  return keys;
}

/** Vite plugin applying the embed framing policy on dev and preview servers. */
export function embedFramingPlugin({
  ancestors = process.env.GEV_EMBED_FRAME_ANCESTORS || '',
  keys = process.env.GEV_EMBED_KEYS || '',
} = {}) {
  const allowed = ancestors.trim();
  const configured = keys.trim() ? readEmbedKeys(keys) : new Map();
  const install = (server) => {
    server.middlewares.use((req, res, next) => {
      const parsed = embedDocument(req.url);
      if (!parsed) return next();
      const supplied = parsed.searchParams.getAll('embedKey');
      const keyed = supplied.length !== 0;
      const framing = keyed
        ? supplied.length === 1 && configured.get(supplied[0])
        : allowed;

      if (keyed) {
        res.setHeader('Cache-Control', 'private, no-store');
        // Provider requests can use the host origin without sending the key.
        res.setHeader('Referrer-Policy', 'strict-origin');
        if (!framing || !['/', '/index.html'].includes(parsed.pathname)) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('X-Frame-Options', 'DENY');
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; frame-ancestors 'none'",
          );
          res.end('Embed key unavailable');
          return;
        }
      }
      if (!framing) return next();
      const anywhere = framing === '*';
      const policy = `frame-ancestors ${framing}`;
      // The server's own headers are written when the response is sent, so
      // intercept them rather than setting ours first.
      const setHeader = res.setHeader.bind(res);
      res.setHeader = (name, value) => {
        const key = String(name).toLowerCase();
        if (keyed && key === 'cache-control')
          return setHeader(name, 'private, no-store');
        if (keyed && key === 'referrer-policy')
          return setHeader(name, 'strict-origin');
        if (!FRAMING_HEADERS.has(key)) return setHeader(name, value);
        if (key === 'content-security-policy') {
          // Keep every other directive of the server's policy (script-src,
          // connect-src, ...) and only swap the framing rule.
          const kept = withoutFraming(value);
          const next = anywhere ? kept : [...kept, policy];
          return next.length ? setHeader(name, next.join('; ')) : res;
        }
        return res;
      };
      if (!anywhere) setHeader('Content-Security-Policy', policy);
      next();
    });
  };
  return {
    name: 'embed-framing',
    configureServer: install,
    configurePreviewServer: install,
  };
}

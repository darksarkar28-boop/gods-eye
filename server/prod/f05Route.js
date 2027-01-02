import { createPrivateKey, createPublicKey } from 'node:crypto';
import { recordRoute } from './recordRoute.js';
import { sendJson } from './featureRouteHarness.js';
import { createF05Service } from '../../core/osint/osint_entity_sanctions_graph_r42_service.js';

export function createF05Route({ db, permit, page }) {
  const slug = 'osint-entity-sanctions-graph-r42';
  const pem = process.env.GODS_EYE_GRAPH_SIGNING_KEY;
  if (!pem)
    return async (req, res, { pathname }) => {
      if (
        !['/api/v2/gods_eye/' + slug, '/api/v2/gods_eye/r32-f05'].some(
          (p) =>
            pathname === p ||
            (pathname.startsWith(p + '/') &&
              !pathname.startsWith(p + '/control')),
        )
      )
        return false;
      sendJson(res, 503, { error: 'Graph signing unavailable' });
      return true;
    };
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'ed25519')
    throw new Error('Graph signing requires Ed25519');
  const service = createF05Service({
    db,
    keyPair: { privateKey, publicKey: createPublicKey(privateKey) },
  });
  return recordRoute({
    db,
    service,
    permit,
    page,
    slug,
    feature: 'R32-F05',
    fields: ['title', 'status', 'entities', 'edges', 'rules', 'metadata'],
  });
}

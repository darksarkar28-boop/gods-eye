import { randomUUID } from 'node:crypto';
import { buildCloudEvent, sha256Json } from '../../core/db/sqliteClient.js';
import { controlFeatures } from './controlFeatures.js';
import {
  createIsolatedFeatureRouter,
  readJsonBody,
  rejectRequest,
  sendJson,
} from './featureRouteHarness.js';

export const basePath = '/api/v2/gods_eye';
const aliases = new Map(
  controlFeatures.flatMap(({ slug, featureId }) => [
    [slug, featureId],
    [featureId.toLowerCase(), featureId],
  ]),
);
const columns = 'id,title,status,version,updated_at AS updatedAt';
const scope = 'tenant_id=? AND feature_id=?';
const readRoles = ['viewer', 'analyst', 'operator', 'admin'];
const writeRoles = ['admin', 'operator'];
function permit(principal, operation) {
  const roles = operation === 'read' ? readRoles : writeRoles;
  if (
    !roles.some((role) => principal.roles.includes(role)) ||
    !['prod:*', 'prod:' + operation].some((p) =>
      principal.permissions.includes(p),
    )
  )
    rejectRequest(403, 'SCOPE_DENIED');
}
function page(params, key, min, max, fallback) {
  if (!params.has(key)) return fallback;
  const v = params.get(key);
  if (
    !/^(0|[1-9]\d*)$/.test(v) ||
    params.getAll(key).length !== 1 ||
    +v < min ||
    +v > max
  )
    rejectRequest(400, 'INVALID_PAGE');
  return +v;
}
function validate(method, body) {
  const fields = {
    POST: ['title'],
    PATCH: ['title', 'status', 'version'],
    DELETE: ['version'],
  }[method];
  if (Object.keys(body).some((key) => !fields.includes(key)))
    rejectRequest(400, 'UNKNOWN_FIELD');
  if (
    method !== 'POST' &&
    (!Number.isSafeInteger(body.version) || body.version < 1)
  )
    rejectRequest(400, 'VERSION_REQUIRED');
  if (method === 'POST' || 'title' in body) {
    if (
      typeof body.title !== 'string' ||
      !body.title.isWellFormed() ||
      /[\x00-\x1f\x7f]/.test(body.title)
    )
      rejectRequest(400, 'INVALID_TITLE');
    body.title = body.title.trim();
    // SQLite length() counts Unicode code points, unlike String.length.
    const length = Array.from(body.title).length;
    if (length < 3 || length > 160) rejectRequest(400, 'INVALID_TITLE');
  }
  if ('status' in body && !['active', 'paused'].includes(body.status))
    rejectRequest(400, 'INVALID_STATUS');
  if (method === 'PATCH' && !body.status && !body.title)
    rejectRequest(400, 'EMPTY_PATCH');
}
function getRecord(db, keys, id) {
  const row = db
    .prepare(`SELECT ${columns} FROM control_records WHERE ${scope} AND id=?`)
    .get(...keys, id);
  if (!row) rejectRequest(404, 'NOT_FOUND');
  return row;
}

function audit(db, keys, actor, method, record) {
  const [tenant, feature] = keys;
  const prev =
    db
      .prepare(
        `SELECT event_hash FROM gods_eye_audit_events WHERE ${scope} ORDER BY rowid DESC LIMIT 1`,
      )
      .get(...keys)?.event_hash || '0'.repeat(64);
  const event = buildCloudEvent({
    type: 'control.' + method.toLowerCase(),
    source:
      basePath +
      '/' +
      feature.slice('control:'.length).toLowerCase() +
      '/control',
    subject: record.id,
    tenantId: tenant,
    data: { actor, version: record.version, checksum: sha256Json(record) },
  });
  db.prepare(
    'INSERT INTO gods_eye_audit_events(id,tenant_id,feature_id,entity_id,event_type,actor_id,envelope_json,prev_hash,event_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(
    event.id,
    ...keys,
    record.id,
    event.type,
    actor,
    JSON.stringify(event),
    prev,
    sha256Json({ prevHash: prev, envelope: event }),
    event.time,
  );
  db.prepare(
    'INSERT INTO usage_ledger(id,tenant_id,feature_id,actor_id,action,created_at) VALUES(?,?,?,?,?,?)',
  ).run(randomUUID(), ...keys, actor, event.type, event.time);
}

function mutate(db, keys, actor, requestId, method, id, body) {
  const fingerprint = sha256Json({ method, id, body });
  const receipt = [...keys, actor, requestId];
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM control_receipts WHERE expires_at<=?').run(now);
    const replay = db
      .prepare(
        `SELECT fingerprint,response FROM control_receipts WHERE ${scope} AND actor_id=? AND request_id=?`,
      )
      .get(...receipt);
    if (replay) {
      if (replay.fingerprint !== fingerprint) rejectRequest(409, 'KEY_REUSED');
      const response = JSON.parse(replay.response);
      db.exec('COMMIT');
      return response;
    }
    if (method === 'POST') {
      id = randomUUID();
      db.prepare(
        "INSERT INTO control_records(tenant_id,feature_id,id,title,status,version,updated_at) VALUES(?,?,?,?,'active',1,?)",
      ).run(...keys, id, body.title, stamp);
    } else {
      const before = getRecord(db, keys, id);
      if (before.version !== body.version) rejectRequest(409, 'STALE_VERSION');
      if (method === 'PATCH') {
        db.prepare(
          `UPDATE control_records SET title=?,status=?,version=version+1,updated_at=? WHERE ${scope} AND id=? AND version=?`,
        ).run(
          body.title ?? before.title,
          body.status ?? before.status,
          stamp,
          ...keys,
          id,
          body.version,
        );
      } else
        db.prepare(
          `DELETE FROM control_records WHERE ${scope} AND id=? AND version=?`,
        ).run(...keys, id, body.version);
    }
    const record =
      method === 'DELETE'
        ? { id, version: body.version, deleted: true }
        : getRecord(db, keys, id);
    audit(db, keys, actor, method, record);
    db.prepare('INSERT INTO control_receipts VALUES(?,?,?,?,?,?,?)').run(
      ...receipt,
      fingerprint,
      JSON.stringify(record),
      now + 86400000,
    );
    db.exec('COMMIT');
    return record;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createControlPlane({ db, signingSecret, domain }) {
  const handleDomain = domain?.({ permit, page, validate });
  return createIsolatedFeatureRouter({
    db,
    signingSecret,
    basePath,
    requiredRoles: readRoles,
    async routeHandler(req, res, { parsedUrl, pathname, principal, method }) {
      if (
        handleDomain &&
        (await handleDomain(req, res, {
          parsedUrl,
          pathname,
          principal,
          method,
        }))
      )
        return true;
      const parts = pathname.slice(basePath.length + 1).split('/');
      if (parts.length === 1 && parts[0] === 'control') {
        permit(principal, 'read');
        if (method !== 'GET') rejectRequest(405, 'METHOD_NOT_ALLOWED');
        if (parsedUrl.searchParams.size) rejectRequest(400, 'INVALID_QUERY');
        sendJson(res, 200, {
          features: controlFeatures,
          canWrite:
            writeRoles.some((role) => principal.roles.includes(role)) &&
            principal.permissions.some((p) =>
              ['prod:*', 'prod:write'].includes(p),
            ),
          canDelete:
            writeRoles.some((role) => principal.roles.includes(role)) &&
            principal.permissions.some((p) =>
              ['prod:*', 'prod:delete'].includes(p),
            ),
        });
        return true;
      }
      const [slug, resource, id] = parts;
      const feature = aliases.get(slug);
      if (
        !feature ||
        resource !== 'control' ||
        parts.length > 3 ||
        (parts.length === 3 &&
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
      )
        return false;
      const keys = [principal.tenantId, 'control:' + feature];
      const params = parsedUrl.searchParams;
      if (
        [...params.keys()].some(
          (k) => method !== 'GET' || id || !['limit', 'offset'].includes(k),
        )
      )
        rejectRequest(400, 'INVALID_QUERY');
      if (method === 'GET') {
        permit(principal, 'read');
        if (id) sendJson(res, 200, getRecord(db, keys, id));
        else {
          const limit = page(params, 'limit', 1, 100, 20);
          const offset = page(params, 'offset', 0, 1000000, 0);
          const items = db
            .prepare(
              `SELECT ${columns} FROM control_records WHERE ${scope} ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`,
            )
            .all(...keys, limit, offset);
          const { total } = db
            .prepare(
              `SELECT count(*) total FROM control_records WHERE ${scope}`,
            )
            .get(...keys);
          const { writes } = db
            .prepare(`SELECT count(*) writes FROM usage_ledger WHERE ${scope}`)
            .get(...keys);
          sendJson(res, 200, { items, total, limit, offset, writes });
        }
      } else {
        if (!(id ? ['PATCH', 'DELETE'] : ['POST']).includes(method))
          rejectRequest(405, 'METHOD_NOT_ALLOWED');
        permit(principal, method === 'DELETE' ? 'delete' : 'write');
        const key = req.headers['idempotency-key'];
        if (!/^[A-Za-z0-9_-]{12,128}$/.test(key || ''))
          rejectRequest(400, 'IDEMPOTENCY_KEY_REQUIRED');
        const body = await readJsonBody(req, 4096);
        validate(method, body);
        sendJson(
          res,
          method === 'POST' ? 201 : 200,
          mutate(db, keys, principal.actorId, key, method, id, body),
        );
      }
      return true;
    },
  });
}

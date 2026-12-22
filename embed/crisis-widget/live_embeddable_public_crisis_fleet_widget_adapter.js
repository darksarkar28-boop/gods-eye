import crypto from 'node:crypto';
import { createSqliteRepository, sha256Json } from '../../core/db/sqliteClient.js';

export const F77_TABLE = 'gods_eye_crisis_widgets_f77';
export const F77_TOKENS_TABLE = 'gods_eye_f77_embed_tokens';
export const F77_CONTRACT = 'internal.core.v1';
export const F77_EVENT_TYPE = 'com.aether.r32.live_embeddable_public_crisis_fleet_widget.v1';

export function createF77Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F77_TABLE,
    featureId: 'R32-F77',
    eventType: F77_EVENT_TYPE,
  });

  const insertStmt = db.prepare(`
    INSERT INTO ${F77_TOKENS_TABLE} (
      id, tenant_id, widget_id, r22_scope, pmtiles_cdn_url,
      notes_stripped, embed_token_sig, checksum, minted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listStmt = db.prepare(`
    SELECT id, tenant_id, widget_id, r22_scope, pmtiles_cdn_url,
           notes_stripped, embed_token_sig, checksum, minted_at
    FROM ${F77_TOKENS_TABLE}
    WHERE tenant_id = ? AND widget_id = ?
    ORDER BY minted_at DESC
    LIMIT ?
  `);

  const deleteStmt = db.prepare(`
    DELETE FROM ${F77_TOKENS_TABLE} WHERE tenant_id = ? AND widget_id = ?
  `);

  const countStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${F77_TOKENS_TABLE} WHERE tenant_id = ?
  `);

  return {
    table: F77_TABLE,
    tokensTable: F77_TOKENS_TABLE,
    contract: F77_CONTRACT,
    eventType: F77_EVENT_TYPE,
    repo,
    create: (p) => repo.create(p),
    get: (p) => repo.getById(p),
    list: (p) => repo.list(p),
    update: (p) => repo.update(p),
    remove: ({ tenantId, actorId, id }) => {
      deleteStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertToken({ tenantId, widgetId, r22Scope, pmtilesCdnUrl, notesStripped, embedTokenSig, mintedAt }) {
      const id = `f77_emb_${crypto.randomUUID().slice(0, 12)}`;
      const ts = mintedAt || new Date().toISOString();
      const checksum = sha256Json({ id, tenantId, widgetId, r22Scope, pmtilesCdnUrl, notesStripped, embedTokenSig, ts });
      insertStmt.run(id, tenantId, widgetId, r22Scope, pmtilesCdnUrl, notesStripped ? 1 : 0, embedTokenSig, checksum, ts);
      return { id, tenantId, widgetId, r22Scope, pmtilesCdnUrl, notesStripped: Boolean(notesStripped), embedTokenSig, checksum, mintedAt: ts };
    },
    listTokens(tenantId, widgetId, limit = 50) {
      return listStmt.all(tenantId, widgetId, Math.max(1, Math.min(200, Number(limit) || 50))).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        widgetId: r.widget_id,
        r22Scope: r.r22_scope,
        pmtilesCdnUrl: r.pmtiles_cdn_url,
        notesStripped: Boolean(r.notes_stripped),
        embedTokenSig: r.embed_token_sig,
        checksum: r.checksum,
        mintedAt: r.minted_at,
      }));
    },
    countTokens(tenantId) {
      return Number(countStmt.get(tenantId)?.cnt || 0);
    },
  };
}

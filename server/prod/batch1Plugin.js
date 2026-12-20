import path from 'node:path';
import { openProdDatabase } from '../../core/db/sqliteClient.js';

/**
 * Shared Foundation Vite dev & preview middleware plugin.
 * Individual feature routers mount cleanly on top of this shared SQLite DB.
 */
export function prodBatch1Plugin(options = {}) {
  let shared = null;
  const ensureDb = () => {
    if (shared) return shared;
    const dbPath =
      options.dbPath ||
      process.env.GODS_EYE_SQLITE_PATH ||
      path.join(process.cwd(), '.gods-eye-data', 'prod-control-plane.sqlite');
    shared = openProdDatabase(dbPath);
    return shared;
  };
  return {
    name: 'prod-batch1-api',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url && req.url.startsWith('/api/v2/gods_eye/')) {
          ensureDb();
        }
        next();
      });
    },
    closeBundle() {
      if (shared) {
        shared.close();
        shared = null;
      }
    },
  };
}

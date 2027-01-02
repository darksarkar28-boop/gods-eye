import { createF07RouteHandler } from './routes/f07BlenderExportRoute.js';
import { createF02Route } from './f02Route.js';
import { createF03Route } from './f03Route.js';
import { createF42Service } from '../../geo/gnss-heatmap/gps_gnss_spoofing_jamming_heatmap_service.js';
import { createF42RouteHandler } from './routes/f42GnssHeatmapRoute.js';
import fs from 'node:fs';
import path from 'node:path';
import { requireSigningSecret } from '../../core/auth/authGuard.js';
import { openProdDatabase } from '../../core/db/sqliteClient.js';
import { basePath, createControlPlane } from './controlPlane.js';
import { sendJson } from './featureRouteHarness.js';

// Keep the live SQLite file, WAL and shared memory out of the static server.
export function storagePath(
  file = process.env.GODS_EYE_SQLITE_PATH,
  root = process.cwd(),
) {
  if (!file || !path.isAbsolute(file))
    throw new Error(
      'Set GODS_EYE_SQLITE_PATH to an absolute path outside the web root',
    );
  let parent = path.dirname(file);
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  const anchor = fs.realpathSync(parent);
  const actual = path.resolve(anchor, path.relative(parent, file));
  const relative = path.relative(fs.realpathSync(root), actual);
  if (
    (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) ||
    [file, file + '-wal', file + '-shm'].some((p) => {
      const stat = fs.lstatSync(p, { throwIfNoEntry: false });
      return stat && (!stat.isFile() || stat.nlink !== 1);
    })
  )
    throw new Error('Use a private database file outside the web root');
  return actual;
}

export function prodBatch1Plugin(options = {}) {
  let shared, router, reels;
  const close = () => {
    reels?.close();
    reels = null;
    router = null;
    shared?.close();
    shared = null;
  };
  const install = (server) => {
    server.httpServer?.once('close', close);
    server.middlewares.use(async (req, res, next) => {
      if (!req.url?.startsWith(basePath + '/')) return next();
      try {
        if (!router) {
          const signingSecret = requireSigningSecret(options.signingSecret);
          shared = openProdDatabase(
            storagePath(options.dbPath, server.config?.root),
          );
          const service = createF42Service({ db: shared.db });
          router = createControlPlane({
            db: shared.db,
            signingSecret,
            domain: (helpers) => {
              reels = createF07RouteHandler({
                ...helpers,
                db: shared.db,
                root: server.config?.root,
                ...options.reels,
              });
              const handlers = [
                reels,
                createF42RouteHandler({ ...helpers, service }),
                createF02Route({ ...helpers, db: shared.db }),
                createF03Route({ ...helpers, db: shared.db }),
              ];
              return async (...args) => {
                for (const handle of handlers)
                  if (await handle(...args)) return true;
                return false;
              };
            },
          });
        }
        if (!(await router.handleRequest(req, res))) next();
      } catch {
        if (!router) close();
        if (!res.headersSent)
          sendJson(res, 503, { error: 'CONTROL_UNAVAILABLE' });
      }
    });
  };
  return {
    name: 'prod-batch1-api',
    configureServer: install,
    configurePreviewServer: install,
    closeBundle: close,
  };
}

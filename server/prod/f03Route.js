import { recordRoute } from './recordRoute.js';
import { createF03Service } from '../../core/3d/3d_volumetric_geofence_alert_rules_service.js';

export function createF03Route({ db, permit, page }) {
  const service = createF03Service({ db });
  return recordRoute({
    db,
    service,
    permit,
    page,
    slug: '3d-volumetric-geofence-alert-rules',
    feature: 'R32-F03',
    fields: [
      'title',
      'status',
      'shape',
      'centerLon',
      'centerLat',
      'minLat',
      'minLon',
      'maxLat',
      'maxLon',
      'radiusMeters',
      'minAltMeters',
      'maxAltMeters',
      'severity',
      'vectorClock',
      'probePoints',
    ],
  });
}

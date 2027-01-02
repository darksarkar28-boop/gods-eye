import { recordRoute } from './recordRoute.js';
import { createF01Service } from '../../core/webgpu/webgpu_3d_tiles_100k_track_globe_service.js';

export function createF01Route({ db, permit, page }) {
  const service = createF01Service({ db });
  return recordRoute({
    db,
    service,
    permit,
    page,
    slug: 'webgpu-3d-tiles-100k-track-globe',
    feature: 'R32-F01',
    fields: [
      'title',
      'status',
      'trackCapacity',
      'tileFormat',
      'maxGpuMemoryMb',
      'pipelineNodes',
      'checkpointId',
    ],
  });
}

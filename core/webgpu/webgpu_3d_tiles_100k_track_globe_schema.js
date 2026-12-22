const VALID_STATUSES = new Set(['active', 'degraded', 'paused', 'archived']);
const VALID_TILE_FORMATS = new Set([
  '3dtiles-1.1',
  'gltf-2.0',
  'quantized-mesh',
]);

/**
 * Validate creation input for R32-F01 (WebGPU 3D Tiles & 100k-Track Globe).
 * Enforces bounded track counts, valid tile format, and well-formed DAG nodes.
 * @param {unknown} raw
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
export function validateCreateF01Input(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Request body must be a JSON object'] };
  }
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (title.length < 3 || title.length > 160) {
    errors.push('title must be a string between 3 and 160 characters');
  }
  const status = raw.status === undefined ? 'active' : String(raw.status);
  if (!VALID_STATUSES.has(status)) {
    errors.push(`status must be one of: ${[...VALID_STATUSES].join(', ')}`);
  }
  const tileFormat =
    raw.tileFormat === undefined ? '3dtiles-1.1' : String(raw.tileFormat);
  if (!VALID_TILE_FORMATS.has(tileFormat)) {
    errors.push(
      `tileFormat must be one of: ${[...VALID_TILE_FORMATS].join(', ')}`,
    );
  }
  const trackCapacity =
    raw.trackCapacity === undefined ? 100000 : Number(raw.trackCapacity);
  if (
    !Number.isInteger(trackCapacity) ||
    trackCapacity < 1 ||
    trackCapacity > 250000
  ) {
    errors.push('trackCapacity must be an integer between 1 and 250000');
  }
  const maxGpuMemoryMb =
    raw.maxGpuMemoryMb === undefined ? 2048 : Number(raw.maxGpuMemoryMb);
  if (
    !Number.isFinite(maxGpuMemoryMb) ||
    maxGpuMemoryMb < 128 ||
    maxGpuMemoryMb > 32768
  ) {
    errors.push('maxGpuMemoryMb must be a number between 128 and 32768');
  }
  const pipelineNodes = Array.isArray(raw.pipelineNodes)
    ? raw.pipelineNodes
    : [
        { id: 'ingest', dependsOn: [], cost: 1 },
        { id: 'lod-cull', dependsOn: ['ingest'], cost: 2 },
        { id: 'webgpu-draw', dependsOn: ['lod-cull'], cost: 3 },
      ];
  if (pipelineNodes.length === 0 || pipelineNodes.length > 64) {
    errors.push('pipelineNodes must contain between 1 and 64 DAG nodes');
  }
  const sanitizedNodes = [];
  for (let i = 0; i < pipelineNodes.length; i += 1) {
    const node = pipelineNodes[i];
    if (!node || typeof node !== 'object') {
      errors.push(`pipelineNodes[${i}] must be an object`);
      continue;
    }
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    if (!id || id.length > 64) {
      errors.push(`pipelineNodes[${i}].id must be a 1-64 char string`);
      continue;
    }
    const dependsOn = Array.isArray(node.dependsOn)
      ? node.dependsOn.map((d) => String(d).trim()).filter(Boolean)
      : [];
    const cost = node.cost === undefined ? 1 : Number(node.cost);
    if (!Number.isFinite(cost) || cost < 0 || cost > 1000) {
      errors.push(`pipelineNodes[${i}].cost must be between 0 and 1000`);
      continue;
    }
    sanitizedNodes.push({ id, dependsOn, cost });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title,
      status,
      tileFormat,
      trackCapacity,
      maxGpuMemoryMb,
      pipelineNodes: sanitizedNodes,
      checkpointId:
        typeof raw.checkpointId === 'string' && raw.checkpointId.trim()
          ? raw.checkpointId.trim().slice(0, 64)
          : null,
    },
  };
}

/**
 * Validate partial update input for R32-F01.
 * @param {unknown} raw
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
export function validateUpdateF01Input(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Request body must be a JSON object'] };
  }
  const out = {};
  if (raw.title !== undefined) {
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (title.length < 3 || title.length > 160) {
      errors.push('title must be a string between 3 and 160 characters');
    } else {
      out.title = title;
    }
  }
  if (raw.status !== undefined) {
    const status = String(raw.status);
    if (!VALID_STATUSES.has(status)) {
      errors.push(`status must be one of: ${[...VALID_STATUSES].join(', ')}`);
    } else {
      out.status = status;
    }
  }
  if (raw.trackCapacity !== undefined) {
    const trackCapacity = Number(raw.trackCapacity);
    if (
      !Number.isInteger(trackCapacity) ||
      trackCapacity < 1 ||
      trackCapacity > 250000
    ) {
      errors.push('trackCapacity must be an integer between 1 and 250000');
    } else {
      out.trackCapacity = trackCapacity;
    }
  }
  if (raw.pipelineNodes !== undefined) {
    const check = validateCreateF01Input({
      title: 'valid-placeholder-title',
      pipelineNodes: raw.pipelineNodes,
    });
    if (!check.ok) {
      errors.push(...check.errors);
    } else {
      out.pipelineNodes = check.value.pipelineNodes;
    }
  }
  if (Object.keys(out).length === 0 && errors.length === 0) {
    errors.push('At least one updatable field must be provided');
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: out };
}

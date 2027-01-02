import { fromDegreesInto } from '../../geo/ellipsoid.js';

// Keep the globe's own projection and horizon test. Only pack finite,
// visible points for a single instanced draw, including on high-DPI screens.
export function projectTracks(rows, query, width, height, out) {
  const ecef = new Float64Array(Math.min(rows.length, out.length / 2) * 3);
  let size = 0;
  const point = { x: 0, y: 0, z: 0 };
  for (const row of rows) {
    if (size >= ecef.length) break;
    if (
      !Number.isFinite(row.lat) ||
      !Number.isFinite(row.lon) ||
      Math.abs(row.lat) > 90 ||
      Math.abs(row.lon) > 180
    )
      continue;
    fromDegreesInto(row.lon, row.lat, row.altitudeM ?? 0, point);
    if (query.isOccluded(point)) continue;
    ecef[size++] = point.x;
    ecef[size++] = point.y;
    ecef[size++] = point.z;
  }
  if (!size || !width || !height) return 0;
  query.projectMany(ecef.subarray(0, size), out.subarray(0, (size / 3) * 2));
  let count = 0;
  for (let i = 0; i < size / 3; i++) {
    const x = out[2 * i],
      y = out[2 * i + 1];
    if (!(x >= 0 && x <= width && y >= 0 && y <= height)) continue;
    out[2 * count] = (2 * x) / width - 1;
    out[2 * count + 1] = 1 - (2 * y) / height;
    count++;
  }
  return count;
}

const shader = `
@group(0) @binding(0) var<storage, read> tracks: array<vec2<f32>>;
@vertex fn vertex(@builtin(vertex_index) vertexID: u32, @builtin(instance_index) id: u32) -> @builtin(position) vec4<f32> {
 let corners = array<vec2<f32>,3>(vec2<f32>(0.0,0.006),vec2<f32>(-0.003,-0.003),vec2<f32>(0.003,-0.003));
 return vec4<f32>(tracks[id] + corners[vertexID],0.0,1.0);
}
@fragment fn fragment() -> @location(0) vec4<f32> {return vec4<f32>(0.14,0.9,0.84,1.0);}`;

export function drawTracks(device, canvas, format, capacity) {
  const context = canvas.getContext('webgpu');
  if (!context || capacity * 8 > device.limits.maxStorageBufferBindingSize)
    throw Error('GPU capacity');
  context.configure({ device, format, alphaMode: 'premultiplied' });
  const module = device.createShaderModule({ code: shader });
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module, entryPoint: 'vertex' },
    fragment: { module, entryPoint: 'fragment', targets: [{ format }] },
  });
  const buffer = device.createBuffer({
    size: capacity * 8,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer } }],
  });
  return {
    draw(positions, count) {
      if (count) device.queue.writeBuffer(buffer, 0, positions, 0, count * 2);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: context.getCurrentTexture().createView(),
            clearValue: [0, 0, 0, 0],
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3, count);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    destroy() {
      buffer.destroy();
      context.unconfigure();
    },
  };
}

export function connectTrackPlan(ports, plan, target, onState) {
  const { canvas, frame, query, camera, dataManager, tileset } = ports;
  let cancelled = false,
    dirty = true,
    revision = null,
    depth = 0;
  const points = new Float32Array(plan.trackCapacity * 2);
  let tracks = [],
    count = 0;
  const refresh = () => {
    dirty = true;
    frame.requestRender('track pipeline');
  };
  const offTiles = tileset?.tileLoadProgressEvent?.addEventListener(
    (pending, processing) => {
      if (cancelled) return;
      depth = pending + processing;
      onState(count, depth);
      if (!depth) refresh();
    },
  );
  const offMove = camera?.on('changed', refresh, { threshold: 0.0001 });
  const offEnd = camera?.on('moveEnd', refresh);
  const render = () => {
    if (cancelled) return;
    const layer = dataManager.layers.get('flights');
    const version = layer?.enabled
      ? layer.module?.getStats?.()?.lastUpdate
      : null;
    if (version !== revision) {
      revision = version;
      dirty = true;
    }
    if (!dirty) return;
    dirty = false;
    const ingest = () => {
      tracks = layer?.enabled
        ? layer.module.getAnalystRecords(plan.trackCapacity)
        : [];
    };
    const project = () => {
      count = projectTracks(
        tracks,
        query,
        canvas.clientWidth,
        canvas.clientHeight,
        points,
      );
    };
    const draw = () => target.draw(points, count);
    const stages = new Map([
      ['ingest', ingest],
      ['lod-cull', project],
      ['webgpu-draw', draw],
    ]);
    for (const id of plan.dag.topologicalOrder) {
      if (!stages.has(id)) continue;
      for (const [stage, action] of stages) {
        action();
        stages.delete(stage);
        if (stage === id) break;
      }
    }
    for (const action of stages.values()) action();
    onState(count, depth);
  };
  const off = frame.on('postRender', render);
  refresh();
  return () => {
    if (cancelled) return;
    cancelled = true;
    off();
    offMove?.();
    offEnd?.();
    offTiles?.();
    target.destroy();
  };
}

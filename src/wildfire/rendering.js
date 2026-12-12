import { fromDegrees } from '../geo/ellipsoid.js';
import { hexColor } from '../render/color.js';

const FIRE = '#ff802e';
const SMOKE = '#9adfff';
const ecef = ({ lon, lat, height }) => fromDegrees(lon, lat, height ?? 0);
let serial = 0;

/** The footprint, outline and lifted smoke trails never intercept globe picks. */
export function createSpreadDrawing(draw) {
  const prefix = 'wildfire:' + ++serial;
  const spec = (kind, drawOrder) => ({
    id: prefix + ':' + kind,
    drawOrder,
    pickable: false,
    clampTo: 'both',
  });
  const fills = draw.shapes(spec('footprints', 1));
  const lines = draw.lines(spec('outlines', 2));
  const trails = draw.lines(spec('plume', 3));
  const marker = draw.points({ ...spec('origin', 4), horizonCull: true });

  function show(origin, preview) {
    marker.set([
      {
        id: 'origin',
        pos: { ...origin, height: 0 },
        height: 'clampGround',
        pixelSize: 11,
        color: hexColor(FIRE, 1),
        outlineWidth: 2,
        outlineColor: [1, 1, 1, 1],
        disableDepthTest: Infinity,
      },
    ]);
    const shapes = [];
    const outlines = [];
    function footprint(id, { ring }, color, opacity, dashed) {
      shapes.push({
        id,
        geometry: { kind: 'polygon', rings: [ring] },
        height: 'clampGround',
        fill: hexColor(color, opacity),
      });
      outlines.push({
        id,
        positions: [...ring, ring[0]].map(ecef),
        widthPx: dashed ? 2 : 3,
        mode: 'draped',
        style: dashed
          ? { kind: 'dash', color: hexColor(color, 0.95), length: 14 }
          : { kind: 'solid', color: hexColor(color, 1) },
      });
    }
    if (preview) {
      footprint('smoke', preview.smoke, SMOKE, 0.18, true);
      footprint('fire', preview.fire, FIRE, 0.48, false);
    }
    fills.set(shapes);
    lines.set(outlines);
    trails.set(
      (preview?.paths ?? []).map((path, i) => ({
        id: 'trail-' + i,
        positions: path.map(ecef),
        mode: '3d',
        widthPx: i === 1 ? 4 : 2,
        style: { kind: 'glow', color: hexColor(SMOKE, 0.8), power: 0.35 },
      })),
    );
  }
  return {
    show,
    destroy() {
      for (const set of [marker, trails, lines, fills]) set.dispose();
    },
  };
}

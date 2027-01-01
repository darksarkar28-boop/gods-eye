import * as C from 'cesium';
import { floodOffsets, FLOOD_WIDTH } from '../../viewFlood.js';
import { heightsFor } from './heights.js';
import { cesiumPhotorealOf } from './globe.js';

// Reflect the scene's environment cube across a moving, tangent-space wave
// normal. Scene depth clips the water against terrain and opaque buildings.
const waterShader = `
czm_material czm_getMaterial(czm_materialInput inputData) {
  czm_material water = czm_getDefaultMaterial(inputData);
  vec2 uv = inputData.st;
  float phase = float(czm_frameNumber) * 0.017;
  vec3 ripple = normalize(vec3(0.065 * sin(uv.x * 155.0 + uv.y * 41.0 + phase),
    0.045 * cos(uv.y * 138.0 - uv.x * 29.0 + phase * 1.3), 1.0));
  vec3 n = normalize(inputData.tangentToEyeMatrix * ripple);
  vec3 eye = normalize(inputData.positionToEyeEC);
  vec3 direction = czm_inverseViewRotation * reflect(-eye, n);
  vec3 sky = texture(czm_environmentMap, direction).rgb;
  float fresnel = 0.12 + 0.7 * pow(1.0 - max(dot(n, eye), 0.0), 5.0);
  water.diffuse = vec3(0.035, 0.34, 0.48) * (1.0 - fresnel);
  water.emission = sky * fresnel;
  water.normal = n;
  water.specular = 0.75;
  water.shininess = 72.0;
  water.alpha = 0.68 + fresnel * 0.25;
  return water;
}`;

export function openFloodSurface(viewer, frame, invalidate) {
  const { scene, camera, canvas } = viewer;
  if (scene.mode !== C.SceneMode.SCENE3D) return null;
  const screen = new C.Cartesian2(
    canvas.clientWidth / 2,
    canvas.clientHeight / 2,
  );
  const ray = camera.getPickRay(screen);
  const globe = scene.globe;
  if (!ray || !globe) return null;
  const photo = cesiumPhotorealOf(scene)?.show === true;
  const centre =
    (photo && scene.pickPositionSupported && scene.pickPosition(screen)) ||
    (globe.show && globe.pick(ray, scene)) ||
    camera.pickEllipsoid(screen);
  if (!centre) return null;
  const ellipsoid = globe.ellipsoid;
  const origin = ellipsoid.scaleToGeodeticSurface(centre);
  const location = ellipsoid.cartesianToCartographic(origin);
  const local = C.Transforms.eastNorthUpToFixedFrame(origin, ellipsoid);
  const inverse = C.Matrix4.inverseTransformation(local, new C.Matrix4());
  const points = floodOffsets().map(({ east, north }) =>
    ellipsoid.cartesianToCartographic(
      C.Matrix4.multiplyByPoint(
        local,
        new C.Cartesian3(east, north, 0),
        new C.Cartesian3(),
      ),
    ),
  );
  const service = heightsFor(scene);
  const offMorph = invalidate && scene.morphStart?.addEventListener(invalidate);
  let water;
  let release;
  let previousDepth;

  return {
    location: {
      lon: C.Math.toDegrees(location.longitude),
      lat: C.Math.toDegrees(location.latitude),
    },
    focus() {
      camera.flyToBoundingSphere(
        new C.BoundingSphere(centre, FLOOD_WIDTH / Math.SQRT2),
        {
          offset: new C.HeadingPitchRange(
            camera.heading,
            -Math.PI / 3,
            FLOOD_WIDTH * 1.7,
          ),
          duration: 0.8,
        },
      );
    },
    async sample(signal) {
      signal.throwIfAborted();
      // Terrain gives bare-earth area even under buildings. With a photomesh
      // alone the exposed surface (including rooftops) is the available datum.
      const provider = scene.terrainProvider ?? globe.terrainProvider;
      let sampled = [];
      if (provider && !(provider instanceof C.EllipsoidTerrainProvider)) {
        try {
          sampled = await service.batch(points, { against: 'terrain' });
        } catch {
          // Custom providers without an availability index can still have
          // resident terrain tiles. A missing tile stays unknown.
          sampled = points.map((p) => service.now(p, { against: 'terrain' }));
        }
      }
      if (
        !Number.isFinite(sampled[Math.floor(points.length / 2)]) &&
        photo &&
        service.supported().surface
      ) {
        sampled = [];
        // Limit simultaneous off-screen depth picks and stop scheduling on close.
        for (let i = 0; i < points.length; i += 8) {
          signal.throwIfAborted();
          sampled.push(...(await service.batch(points.slice(i, i + 8))));
        }
      }
      signal.throwIfAborted();
      return points.map((p, i) => {
        if (!Number.isFinite(sampled[i])) return null;
        const surface = new C.Cartographic(p.longitude, p.latitude, sampled[i]);
        return C.Matrix4.multiplyByPoint(
          inverse,
          ellipsoid.cartographicToCartesian(surface),
          new C.Cartesian3(),
        ).z;
      });
    },
    setLevel(height) {
      const transform = C.Matrix4.multiplyByTranslation(
        local,
        new C.Cartesian3(0, 0, height),
        new C.Matrix4(),
      );
      const matrix = C.Matrix4.multiplyByScale(
        transform,
        new C.Cartesian3(FLOOD_WIDTH, FLOOD_WIDTH, 1),
        transform,
      );
      if (!water) {
        const support = C.MaterialAppearance.MaterialSupport.ALL;
        water = scene.primitives.add(
          new C.Primitive({
            geometryInstances: new C.GeometryInstance({
              geometry: new C.PlaneGeometry({
                vertexFormat: support.vertexFormat,
              }),
            }),
            appearance: new C.MaterialAppearance({
              materialSupport: support,
              translucent: true,
              faceForward: true,
              material: new C.Material({
                fabric: { type: 'LocalFloodWater', source: waterShader },
                translucent: true,
              }),
            }),
            modelMatrix: matrix,
            asynchronous: false,
            allowPicking: false,
          }),
        );
        previousDepth = globe.depthTestAgainstTerrain;
        globe.depthTestAgainstTerrain = true;
        release = frame.holdContinuous('flood-water');
      } else {
        water.modelMatrix = matrix;
      }
      scene.requestRender();
    },
    destroy() {
      offMorph?.();
      if (!water) return;
      release?.();
      scene.primitives.remove(water);
      water = null;
      globe.depthTestAgainstTerrain = previousDepth;
      scene.requestRender();
    },
  };
}

// The Human Body world: procedural textures, geometry and the levels built from them.
// index.html imports LEVELS and buildSkinCanvases from here.
import * as THREE from 'https://unpkg.com/three@0.158.0/build/three.module.js';

const DETAIL_FADE = 0.5;          // seconds for the skin detail to fade in

const clamp = THREE.MathUtils.clamp;
const rand = THREE.MathUtils.randFloat;
const randSpread = THREE.MathUtils.randFloatSpread;

// Removes a level's objects and frees their GPU resources.
function disposeLevel(root, textures) {
  root.traverse((object) => {
    object.geometry?.dispose();
    object.material?.dispose();
    if (object.isInstancedMesh) object.dispose();
  });
  root.clear();
  for (const texture of textures) texture.dispose();
}

// ───────────────────────── Shader additions ───────────────────────
// Adds a change to a lit material's shader, keeping any added before it. Every addition must go through here:
// assigning onBeforeCompile directly would replace the others. `tag` names the code that `inject` puts in, and
// must differ if that code does, because materials with the same tags share one compiled program.
function chainShader(material, tag, inject) {
  const previous = material.onBeforeCompile;
  const tags = [...(material.userData.shaderTags ?? []), tag];
  material.userData.shaderTags = tags;
  material.onBeforeCompile = function (shader, renderer) {
    previous.call(this, shader, renderer);
    inject(shader, renderer);
  };
  const key = tags.join('|');
  material.customProgramCacheKey = () => key;
  return material;
}

// One colour per object, not per level, so that nothing changes colour during a cross-fade.
const RIM = {
  skin: 0xffb49a,      // warm peach-pink
  epidermis: 0xffb45a, // soft amber
  dermis: 0xff7a80,    // warm rose
  blood: 0xc8101c,     // deep red
  whiteCell: 0xbfdcff, // cool blue-white
  organelle: 0x66d9e8, // soft cyan
  nucleus: 0xa070ff,   // violet
};

// A glow along edges that turn away from the camera, suggesting light scattered through from behind.
// Artistic, NOT TO SCALE: real cells have no such outline. `power` sets how tight the edge is, `strength`
// how bright. It follows the shape of the surface and ignores bump detail.
function addRimLight(material, color, power = 1.75, strength = 0.25) {
  const uniforms = {
    rimColor: { value: new THREE.Color(color) },
    rimPower: { value: power },
    rimStrength: { value: strength },
  };
  return chainShader(material, 'rim', (shader) => {
    const declare = '#include <common>';
    const apply = '#include <emissivemap_fragment>';
    if (![declare, apply].every((anchor) => shader.fragmentShader.includes(anchor))) {
      console.warn('Rim light skipped: the shader is not the expected three.js r158 one', material.type);
      return;
    }
    Object.assign(shader.uniforms, uniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace(declare, `${declare}
        uniform vec3 rimColor;
        uniform float rimPower, rimStrength;`)
      .replace(apply, `${apply}
        totalEmissiveRadiance += rimColor * rimStrength
          * pow(1.0 - saturate(dot(nonPerturbedNormal, normalize(vViewPosition))), rimPower);`);
  });
}

// ───────────────────────── Surface detail ─────────────────────────
// Fine texture worked out in the shader from noise: no images, geometry or draw calls. It tilts the shading
// normal and varies the roughness. Artistic, NOT TO SCALE: the grain is sized to be seen, not measured.
// Each kind sets `grad`, the slope of an imagined height field, and `shade`, its change in roughness.
const DETAIL_FIELDS = {
  // Skin: round pits with a fine grain between them
  pores: `
    vec4 a = detailNoise(q), b = detailNoise(q * 2.7 + 11.0);
    float t = clamp((a.x - 0.25) / 0.4, 0.0, 1.0);
    grad = -15.0 * t * (1.0 - t) * 0.25 * a.yzw + 0.3 * b.yzw;
    shade = t * t * (3.0 - 2.0 * t);`,
  // Epidermis: a mosaic of polygonal cells with shallow grooves between them, across q.xy
  mosaic: `
    vec2 i = floor(q.xy), f = fract(q.xy), near = vec2(8.0), next = vec2(8.0), seed = vec2(0.0);
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec2 cell = i + vec2(x, y);
        vec2 at = vec2(x, y) + 0.15 + 0.7 * vec2(detailHash(vec3(cell, 1.0)), detailHash(vec3(cell, 2.0))) - f;
        if (dot(at, at) < dot(near, near)) { next = near; near = at; seed = cell; }
        else if (dot(at, at) < dot(next, next)) next = at;
      }
    }
    float t = clamp((length(next) - length(near)) / 0.2, 0.0, 1.0);
    grad = vec3(6.0 * t * (1.0 - t) * (normalize(near) - normalize(next)), 0.0);
    shade = mix(1.0, 1.2 * detailHash(vec3(seed, 3.0)) - 0.6, t * t * (3.0 - 2.0 * t));`,
  // Dermis: strands, once the domain is stretched along the fibre
  strands: `
    vec4 a = detailNoise(q), b = detailNoise(q * 2.1 + 5.0);
    grad = a.yzw + 0.6 * b.yzw;
    shade = a.x;`,
  // Vessel lining: gentle swells
  waves: `
    vec4 a = detailNoise(q), b = detailNoise(q * 2.3 + 3.0);
    grad = a.yzw + 0.4 * b.yzw;
    shade = a.x;`,
  // White cell membrane: irregular crests and folds
  membrane: `
    vec4 a = detailNoise(q + 0.5 * detailNoise(q * 0.5 + 9.0).x), b = detailNoise(q * 2.6 + 4.0);
    float s = sqrt(a.x * a.x + 0.02);
    grad = -2.0 * (1.0 - s) * (a.x / s) * a.yzw + 0.3 * b.yzw;
    shade = 0.5 - s;`,
  // Chromatin: dense irregular granules
  granules: `
    vec4 a = detailNoise(q), b = detailNoise(q * 2.3 + 7.0);
    grad = a.yzw + 0.8 * b.yzw;
    shade = a.x + 0.5 * b.x;`,
  // Cytoplasm: soft, gel-like patches of shine
  gel: `
    grad = vec3(0.0);
    shade = detailNoise(q).x + 0.5 * detailNoise(q * 2.2 + 13.0).x;`,
};

// Where the noise is looked up. It is fixed to the object, so the detail moves and turns with it.
const DETAIL_SPACES = {
  local: `vec3 at = position;
    #ifdef USE_INSTANCING
      at += float(gl_InstanceID) * 7.31; // so that no two copies match
    #endif`,
  placed: `vec3 at = (instanceMatrix * vec4(position, 1.0)).xyz;`, // instanced meshes that never move
  sphere: `vec3 at = normalize(position);`, // the same on any sphere-like mesh, whatever its size or triangles
};

// `scale` is noise cells per unit, `bump` the strength of the tilt and `rough` of the roughness change.
// `shift` slides the pattern along x.
function addDetail(material, kind, { space = 'local', scale, bump = 0, rough = 0 }) {
  const stretch = new THREE.Vector3().fromArray(Array.isArray(scale) ? scale : [scale, scale, scale]);
  const shift = { value: 0 };
  const uniforms = {
    detailStretch: { value: stretch },
    detailShift: shift,
    detailBump: { value: bump },
    detailRough: { value: rough },
  };
  material.userData.detailShift = shift;
  return chainShader(material, `detail-${kind}-${space}`, (shader) => {
    const vertex = ['#include <common>', '#include <begin_vertex>'];
    const fragment = ['#include <common>', '#include <roughnessmap_fragment>', '#include <normal_fragment_maps>'];
    if (!vertex.every((anchor) => shader.vertexShader.includes(anchor))
      || !fragment.every((anchor) => shader.fragmentShader.includes(anchor))) {
      console.warn('Surface detail skipped: the shader is not the expected three.js r158 one', material.type);
      return;
    }
    Object.assign(shader.uniforms, uniforms);
    const after = (text, anchor, code) => text.replace(anchor, `${anchor}\n${code}`); // the include stays

    shader.vertexShader = after(shader.vertexShader, vertex[0], `
      uniform vec3 detailStretch;
      uniform float detailShift;
      varying vec3 vDetailAt;
      varying mat3 vDetailFrame;`);
    shader.vertexShader = after(shader.vertexShader, vertex[1], `
      {
        ${DETAIL_SPACES[space]}
        vDetailAt = (at + vec3(detailShift, 0.0, 0.0)) * detailStretch;
        mat3 frame = mat3(modelViewMatrix);
        #ifdef USE_INSTANCING
          ${space === 'placed' ? '' : 'frame = frame * mat3(instanceMatrix);'}
        #endif
        // Directions only: how much the zoom magnifies the object must not change the slopes
        vDetailFrame = mat3(normalize(frame[0]), normalize(frame[1]), normalize(frame[2]));
      }`);

    shader.fragmentShader = after(shader.fragmentShader, fragment[0], `
      uniform vec3 detailStretch;
      uniform float detailBump, detailRough;
      varying vec3 vDetailAt;
      varying mat3 vDetailFrame;

      float detailHash(vec3 p) {
        p = 17.0 * fract(p * 0.3183099 + vec3(0.1, 0.2, 0.3));
        return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
      }
      // Value noise from -1 to 1 in x, with its exact slope in yzw
      vec4 detailNoise(vec3 x) {
        vec3 i = floor(x), f = fract(x);
        vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
        vec3 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
        float a = detailHash(i), b = detailHash(i + vec3(1, 0, 0));
        float c = detailHash(i + vec3(0, 1, 0)), d = detailHash(i + vec3(1, 1, 0));
        float e = detailHash(i + vec3(0, 0, 1)), g = detailHash(i + vec3(1, 0, 1));
        float h = detailHash(i + vec3(0, 1, 1)), k = detailHash(i + vec3(1, 1, 1));
        float k1 = b - a, k2 = c - a, k3 = e - a, k4 = a - b - c + d;
        float k5 = a - c - e + h, k6 = a - b - e + g, k7 = -a + b + c - d + e - g - h + k;
        float value = a + k1 * u.x + k2 * u.y + k3 * u.z + k4 * u.x * u.y + k5 * u.y * u.z
          + k6 * u.z * u.x + k7 * u.x * u.y * u.z;
        vec3 slope = du * vec3(k1 + k4 * u.y + k6 * u.z + k7 * u.y * u.z,
          k2 + k5 * u.z + k4 * u.x + k7 * u.z * u.x, k3 + k6 * u.x + k5 * u.y + k7 * u.x * u.y);
        return vec4(2.0 * value - 1.0, 2.0 * slope);
      }
      void detailField(vec3 q, out vec3 grad, out float shade) {${DETAIL_FIELDS[kind]}
      }`);
    shader.fragmentShader = after(shader.fragmentShader, fragment[1], `
      vec3 detailGrad;
      float detailShade;
      detailField(vDetailAt, detailGrad, detailShade);
      // Fades out where the grain is too fine for the pixels, which would otherwise sparkle
      vec3 detailWidth = fwidth(vDetailAt);
      float detailFade = clamp(1.5 - 2.0 * max(detailWidth.x, max(detailWidth.y, detailWidth.z)), 0.0, 1.0);
      roughnessFactor = clamp(roughnessFactor + detailRough * detailShade * detailFade, 0.05, 1.0);`);
    shader.fragmentShader = after(shader.fragmentShader, fragment[2], `
      {
        float widest = max(detailStretch.x, max(detailStretch.y, detailStretch.z));
        vec3 slope = vDetailFrame * (detailGrad * detailStretch / widest) * detailBump * detailFade;
        slope -= normal * dot(slope, normal); // only the part lying along the surface
        normal = normalize(normal - slope);
      }`);
  });
}

// Shared by both views of each object, so that nothing changes texture during a cross-fade
const addMembraneDetail = (material, space = 'sphere', scale = 14) =>
  addDetail(material, 'membrane', { space, scale, bump: 0.3, rough: 0.12 });
const addChromatinDetail = (material, radius) =>
  addDetail(material, 'granules', { space: 'sphere', scale: radius * 12, bump: 0.3, rough: 0.12 });
const addGelDetail = (material) => addDetail(material, 'gel', { scale: 5, rough: 0.35 });

// ──────────────────────── Procedural textures ─────────────────────
// Canvases are built once, in short slices so the page stays responsive, then cached.
// Each level entry makes (and later disposes) its own textures from them.
const canvasCache = new Map();

async function inSlices(count, work) {
  let start = performance.now();
  for (let i = 0; i < count; i++) {
    work(i);
    if (performance.now() - start > 10) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      start = performance.now();
    }
  }
}

async function buildCanvas(key, size, shade) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  const image = context.createImageData(size, size);
  await inSlices(size, (y) => {
    for (let x = 0; x < size; x++) {
      const [r, g, b] = shade(x / size, y / size);
      image.data.set([r, g, b, 255], (y * size + x) * 4);
    }
  });
  context.putImageData(image, 0, 0);
  canvasCache.set(key, canvas);
}

function makeTexture(key, repeatX, repeatY) {
  const texture = new THREE.CanvasTexture(canvasCache.get(key));
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeatX, repeatY);
  texture.anisotropy = 4;
  return texture;
}

// Deterministic 0–1 value for a lattice point, wrapped so that textures tile seamlessly.
function hash(x, y, period, seed) {
  const n = Math.sin(((x + period) % period) * 127.1 + ((y + period) % period) * 311.7 + seed * 74.7) * 43758.5453;
  return n - Math.floor(n);
}

function valueNoise(u, v, period, seed) {
  const x = u * period, y = v * period;
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = THREE.MathUtils.smoothstep(x - xi, 0, 1), fy = THREE.MathUtils.smoothstep(y - yi, 0, 1);
  const top = THREE.MathUtils.lerp(hash(xi, yi, period, seed), hash(xi + 1, yi, period, seed), fx);
  const bottom = THREE.MathUtils.lerp(hash(xi, yi + 1, period, seed), hash(xi + 1, yi + 1, period, seed), fx);
  return THREE.MathUtils.lerp(top, bottom, fy);
}

// Skin microrelief: fine polygonal plateaus with shallow, rounded grooves, plus pore-like grain.
function skinHeight(u, v) {
  const period = 32;
  // Warp the lookup so the grooves are irregular rather than geometric
  const x = u * period + (valueNoise(u, v, 56, 1) - 0.5) * 0.7;
  const y = v * period + (valueNoise(u, v, 56, 2) - 0.5) * 0.7;
  const xi = Math.floor(x), yi = Math.floor(y);
  let nearest = 9, second = 9;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = xi + dx, cy = yi + dy;
      const distance = Math.hypot(cx + hash(cx, cy, period, 3) - x, cy + hash(cx, cy, period, 4) - y);
      if (distance < nearest) {
        second = nearest;
        nearest = distance;
      } else if (distance < second) second = distance;
    }
  }
  const ridge = THREE.MathUtils.smoothstep(second - nearest, 0, 0.55); // wide ramp: rounded ridges
  const micro = valueNoise(u, v, period * 2, 6) - 0.5;
  return clamp(1 - 0.4 * (1 - ridge) + 0.3 * micro, 0, 1);
}

// The height field is computed once and shared by the colour and bump maps.
const SKIN_SIZE = 768;
const skinHeights = new Float32Array(SKIN_SIZE * SKIN_SIZE);
const skinSample = (u, v) => skinHeights[Math.round(v * SKIN_SIZE) * SKIN_SIZE + Math.round(u * SKIN_SIZE)];

const SKIN_DEEP = [0xd4, 0x96, 0x7e];
const SKIN_LIGHT = [0xe8, 0xb4, 0xa0];
const skinColorShade = (u, v) => {
  const groove = THREE.MathUtils.smoothstep(skinSample(u, v), 0.55, 1); // spans the two skin tones
  const tone = groove * 0.8 + valueNoise(u, v, 9, 9) * 0.2; // soft patchiness
  return SKIN_DEEP.map((deep, i) => THREE.MathUtils.lerp(deep, SKIN_LIGHT[i], tone));
};
const skinBumpShade = (u, v) => {
  const h = skinSample(u, v) * 255;
  return [h, h, h];
};
// Broad warm blotches, standing in for light scattered back out from under the skin
const skinGlowShade = (u, v) => {
  const n = valueNoise(u, v, 6, 7) * 0.65 + valueNoise(u, v, 17, 8) * 0.35;
  const k = THREE.MathUtils.smoothstep(n, 0.3, 0.75);
  return [90 + 165 * k, 20 + 60 * k, 12 + 30 * k];
};

let skinReady = false;
export async function buildSkinCanvases() {
  await inSlices(SKIN_SIZE, (y) => {
    for (let x = 0; x < SKIN_SIZE; x++) {
      skinHeights[y * SKIN_SIZE + x] = skinHeight(x / SKIN_SIZE, y / SKIN_SIZE);
    }
  });
  await buildCanvas('skin-color', SKIN_SIZE, skinColorShade);
  await buildCanvas('skin-bump', SKIN_SIZE, skinBumpShade);
  await buildCanvas('skin-glow', 256, skinGlowShade);
  await buildCanvas('vessel-wall', WALL_PIXELS, wallShade);
  skinReady = true;
}

function makeBackgroundTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const context = canvas.getContext('2d');
  const gradient = context.createRadialGradient(128, 128, 0, 128, 128, 181);
  gradient.addColorStop(0, '#4a080d');
  gradient.addColorStop(1, '#120103');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 256, 256);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// ──────────────────────────── Geometry ────────────────────────────
// Evans–Fung red blood cell profile (radius 1): half-thickness as a function of distance from the axis.
function makeRedCellGeometry(radius, steps = 16, segments = 24) {
  const C0 = 0.207, C1 = 2.003, C2 = -1.123;
  const top = [];
  for (let i = 0; i <= steps; i++) {
    const r = Math.sin((i / steps) * Math.PI / 2); // denser samples at the steep rim
    const half = 0.5 * Math.sqrt(Math.max(0, 1 - r * r)) * (C0 + C1 * r * r + C2 * r ** 4);
    top.push(new THREE.Vector2(r, half));
  }
  const bottom = top.slice(0, -1).map((p) => new THREE.Vector2(p.x, -p.y));
  const profile = [...bottom, ...top.reverse()]; // bottom centre → rim → top centre
  return new THREE.LatheGeometry(profile, segments).scale(radius, radius, radius);
}

// The white cell's shape and markings, shared by the vessel view and the close-up so they read as one cell.
// Blotch centres are spread evenly over the sphere.
const WHITE_SPOTS = Array.from({ length: 22 }, (_, i) => {
  const y = 1 - (2 * i + 1) / 22, angle = i * 2.4;
  return new THREE.Vector3(Math.cos(angle) * Math.sqrt(1 - y * y), y, Math.sin(angle) * Math.sqrt(1 - y * y));
});
// Faint round purple blotches, so that its turning can be seen. n is a unit direction from the centre.
function whiteTint(n) {
  let k = 0;
  for (const spot of WHITE_SPOTS) k = Math.max(k, THREE.MathUtils.smoothstep(n.dot(spot), 0.93, 0.98));
  return [1 - 0.3 * k, 1 - 0.45 * k, 1 - 0.25 * k];
}
// Lumpy outline: v is a point on a sphere of the vessel cell's radius.
const whiteLumps = (v) => 1 + 0.04 * (Math.sin(v.x * 9) * Math.sin(v.y * 8 + 1) * Math.sin(v.z * 10 + 2)
  + 0.5 * Math.sin(v.x * 17 + 3) * Math.sin(v.y * 19) * Math.sin(v.z * 15 + 1));
let whiteRoll = 0; // how far the cell has rolled; kept here so both views agree, also after rebuilding

function makeWhiteCellGeometry(radius) {
  // Seam turned away from the camera
  const geometry = new THREE.SphereGeometry(radius, 64, 48).rotateY(-Math.PI / 2);
  const position = geometry.attributes.position;
  const colors = new Float32Array(position.count * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    v.fromBufferAttribute(position, i);
    const lumps = whiteLumps(v);
    colors.set(whiteTint(v.clone().normalize()), i * 3);
    v.multiplyScalar(lumps);
    position.setXYZ(i, v.x, v.y, v.z);
  }
  geometry.computeVertexNormals();
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

// ──────────────────────── Skin surface details ────────────────────
// Eight pores, each with one hair growing from its centre.
const PORE_RADIUS = 0.11;
const PORE_DEPTH = 0.05;
const PORE_SEGMENTS = 6;          // grid squares across a pore
const HAIR_LENGTH = 0.9;
const HAIR_LENGTH_SPREAD = 0.15;  // ± share of the length
const HAIR_ANGLE = -65;           // degrees: down and to the right
const HAIR_ANGLE_SPREAD = 10;     // ± degrees
const HAIR_RISE = 0.3;            // height of the tip above the base
const LAYOUT_SEED = 41;
const SKIN_Z = -0.5;
// Half the height of skin in view at rest: the camera is at z = 8 with a 50° field of view.
const VIEW_HALF_HEIGHT = (8 - SKIN_Z) * Math.tan(THREE.MathUtils.degToRad(25));

// A loose grid over the visible skin, leaving the centre, the level name and the top corners clear.
// Worked out once from the window's shape at page load, so that resizing never moves anything.
let skinLayout = null;
function getSkinLayout() {
  if (skinLayout) return skinLayout;
  const width = window.innerWidth || 1, height = window.innerHeight || 1;
  const aspect = width / height;
  const halfWidth = VIEW_HALF_HEIGHT * aspect;
  const [columns, rows] = aspect > 1.4 ? [4, 2] : aspect < 0.75 ? [2, 4] : [3, 3]; // 3 x 3 skips the middle
  // In shares of the half-height, -1 to 1
  const top = clamp(1 - 170 / height, 0.6, 0.85);
  const bottom = -clamp(1 - 180 / height, 0.6, 0.85);

  let seed = LAYOUT_SEED;
  const jitter = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1; // -1 to 1, repeatable
  const span = columns === 2 ? 2.2 : 1.84; // two columns sit further out, to clear the centre
  const cellWidth = (span * halfWidth) / columns;
  const cellHeight = ((top - bottom) * VIEW_HALF_HEIGHT) / rows;
  skinLayout = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      if (columns === 3 && row === 1 && column === 1) continue;
      const angle = HAIR_ANGLE + jitter() * HAIR_ANGLE_SPREAD;
      const length = 1 + jitter() * HAIR_LENGTH_SPREAD;
      const reach = HAIR_LENGTH * length;
      // Shifted back by half a hair, so that the pore and its hair sit together in the middle of the cell
      const x = (-span / 2) * halfWidth + (column + 0.5 + jitter() * 0.12) * cellWidth
        - (Math.cos(THREE.MathUtils.degToRad(angle)) * reach) / 2;
      const y = top * VIEW_HALF_HEIGHT - (row + 0.5 + jitter() * 0.12) * cellHeight
        - (Math.sin(THREE.MathUtils.degToRad(angle)) * reach) / 2;
      skinLayout.push({ x, y, angle, length });
    }
  }
  return skinLayout;
}

// Grid line positions across a plane of half-width `half`: fine across each centre, nothing in between.
function gridLines(half, centres) {
  const step = (2 * PORE_RADIUS) / PORE_SEGMENTS;
  const lines = [-half, half];
  for (const centre of centres) {
    for (let i = 0; i <= PORE_SEGMENTS; i++) lines.push(centre - PORE_RADIUS + i * step);
  }
  lines.sort((a, b) => a - b);
  return lines.filter((line, i) => i === 0 || line - lines[i - 1] > step * 0.4);
}

// A 60 x 40 plane with a shallow, smooth bowl at each pore, shaded by the scene's own lights.
function makeSkinGeometry() {
  const pores = getSkinLayout();
  const xs = gridLines(30, pores.map((pore) => pore.x));
  const ys = gridLines(20, pores.map((pore) => pore.y)).reverse(); // PlaneGeometry runs top row first
  const geometry = new THREE.PlaneGeometry(60, 40, xs.length - 1, ys.length - 1);
  const { position, normal, uv } = geometry.attributes;
  const n = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    const x = xs[i % xs.length];
    const y = ys[Math.floor(i / xs.length)];
    let z = 0, slopeX = 0, slopeY = 0;
    for (const pore of pores) {
      const dx = x - pore.x, dy = y - pore.y;
      const inside = 1 - (dx * dx + dy * dy) / PORE_RADIUS ** 2; // 1 at the middle, 0 at the rim
      if (inside <= 0) continue;
      z -= PORE_DEPTH * inside ** 2;
      const slope = (4 * PORE_DEPTH * inside) / PORE_RADIUS ** 2;
      slopeX += slope * dx;
      slopeY += slope * dy;
    }
    position.setXYZ(i, x, y, z);
    n.set(-slopeX, -slopeY, 1).normalize(); // exact normals, so few triangles still shade smoothly
    normal.setXYZ(i, n.x, n.y, n.z);
    uv.setXY(i, x / 60 + 0.5, y / 40 + 0.5);
  }
  return geometry;
}

// The crisp edge of a pore, lit like the scene's key light (upper right): the near wall under the light
// is in shade, and the far lip catches it.
function makePoreTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const context = canvas.getContext('2d');
  const shade = context.createLinearGradient(98, 30, 30, 98); // upper right → lower left
  shade.addColorStop(0, 'rgba(84, 32, 22, 0.95)');
  shade.addColorStop(0.55, 'rgba(128, 60, 42, 0.8)');
  shade.addColorStop(1, 'rgba(176, 98, 72, 0.55)');
  context.fillStyle = shade;
  context.beginPath();
  context.arc(64, 64, 48, 0, Math.PI * 2);
  context.fill();
  context.lineCap = 'round';
  context.lineWidth = 9;
  context.strokeStyle = 'rgba(255, 222, 200, 0.95)'; // lit lip, lower left
  context.beginPath();
  context.arc(64, 64, 51, Math.PI * 0.35, Math.PI * 1.15);
  context.stroke();
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// A fine tapered hair: base at the origin, running along +x and lifting away from the skin.
function makeHairGeometry() {
  const geometry = new THREE.CylinderGeometry(0.004, 0.022, HAIR_LENGTH, 5, 8, true)
    .translate(0, HAIR_LENGTH / 2, 0)
    .rotateZ(-Math.PI / 2);
  const { position } = geometry.attributes;
  for (let i = 0; i < position.count; i++) {
    const t = clamp(position.getX(i) / HAIR_LENGTH, 0, 1);
    position.setZ(i, position.getZ(i) + HAIR_RISE * t * (2 - t));
  }
  geometry.computeVertexNormals();
  return geometry;
}

// One hair per pore, and the pore edges.
function makeSkinDetails(textures) {
  const layout = getSkinLayout();
  const hairs = new THREE.InstancedMesh(
    makeHairGeometry(),
    addRimLight(new THREE.MeshStandardMaterial({ color: 0xa9785a, roughness: 0.6 }), RIM.skin),
    layout.length
  );
  const map = makePoreTexture();
  textures.push(map);
  const size = (PORE_RADIUS * 128) / 48; // the circle drawn in the texture then has PORE_RADIUS
  const pores = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(size, size),
    new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false }),
    layout.length
  );
  const dummy = new THREE.Object3D();
  layout.forEach(({ x, y, angle, length }, i) => {
    dummy.position.set(x, y, SKIN_Z + 0.002);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    pores.setMatrixAt(i, dummy.matrix);
    dummy.position.z = SKIN_Z + 0.012; // just above the pore, so its root is never painted over
    dummy.rotation.z = THREE.MathUtils.degToRad(angle);
    dummy.scale.x = length;
    dummy.updateMatrix();
    hairs.setMatrixAt(i, dummy.matrix);
  });
  return [pores, hairs];
}

// ───────────────────────── Target skin cell ──────────────────────
// The way into the skin: one flat surface cell beside the middle of the view. It is invisible at rest, fades
// in as the zoom starts, fills the screen, and then opens onto the Epidermis. Surface cells are dead and
// have no nucleus. NOT TO SCALE: several times larger than a real one, about 0.03 mm.
const TARGET = { x: 0.35, y: -0.25 };
const TARGET_RADIUS = 0.09;
const CELL_GROWTH = 150;          // magnification at which the cell is past the corners of the screen
const CELL_FULL = 0.55;           // zoom progress at which that is reached
const CELL_SEGMENTS = 168;
const CELL_BANDS = [[0, 0.55], [0.03, 0.7], [0.08, 0.9], [0.25, 1], [0.6, 1], [1, 1]]; // [from hole to edge, shade]
const CELL_CORNERS = [1.05, 0.93, 1.1, 0.95, 1.02, 0.9, 1.08]
  .map((radius, i, all) => {
    const angle = ((i + 0.25 * Math.sin(i * 5)) / all.length) * Math.PI * 2;
    return new THREE.Vector2(Math.cos(angle) * radius, Math.sin(angle) * radius);
  });
const CELL_REACH = 1.12;          // half the width of the cell's texture, in cell radii

const cellScale = (progress) => Math.pow(CELL_GROWTH, Math.min(progress / CELL_FULL, 1));

// Distance from the middle of the cell to its straight-sided edge, in the given direction.
function cellEdge(angle) {
  const x = Math.cos(angle), y = Math.sin(angle);
  for (let i = 0; i < CELL_CORNERS.length; i++) {
    const a = CELL_CORNERS[i], b = CELL_CORNERS[(i + 1) % CELL_CORNERS.length];
    const ex = b.x - a.x, ey = b.y - a.y;
    const cross = x * ey - y * ex;
    const along = (a.x * y - a.y * x) / cross; // where the ray meets this side, 0–1
    const distance = (a.x * ey - a.y * ex) / cross;
    if (along >= 0 && along <= 1 && distance > 0) return distance;
  }
  return 1;
}

let cellCanvas = null;            // drawn once, then reused
function makeCellTexture() {
  if (!cellCanvas) {
    const size = 512, half = size / 2, unit = half / CELL_REACH;
    cellCanvas = document.createElement('canvas');
    cellCanvas.width = cellCanvas.height = size;
    const context = cellCanvas.getContext('2d');
    context.fillStyle = '#c6836b'; // the lit skin around the middle of the view
    context.fillRect(0, 0, size, size);
    for (let i = 0; i < 90; i++) { // soft mottling
      const x = hash(i, 1, 997, 80) * size, y = hash(i, 2, 997, 80) * size, r = 14 + hash(i, 3, 997, 80) * 46;
      const tone = hash(i, 4, 997, 80) > 0.5 ? '232, 166, 140' : '166, 96, 80';
      const blot = context.createRadialGradient(x, y, 0, x, y, r);
      blot.addColorStop(0, `rgba(${tone}, 0.42)`);
      blot.addColorStop(1, `rgba(${tone}, 0)`);
      context.fillStyle = blot;
      context.fillRect(x - r, y - r, 2 * r, 2 * r);
    }
    context.lineCap = 'round';
    context.filter = 'blur(1px)';
    for (let i = 0; i < 46; i++) { // fine folds in the flattened cell
      const x = hash(i, 5, 997, 80) * size, y = hash(i, 6, 997, 80) * size;
      const angle = 0.5 + hash(i, 7, 997, 80) * 0.9, length = 18 + hash(i, 8, 997, 80) * 60;
      const dx = Math.cos(angle) * length, dy = Math.sin(angle) * length;
      context.lineWidth = 1.5 + hash(i, 9, 997, 80) * 2.5;
      context.strokeStyle = i % 2 ? 'rgba(146, 78, 64, 0.32)' : 'rgba(240, 184, 158, 0.36)';
      context.beginPath();
      context.moveTo(x, y);
      context.quadraticCurveTo(x + dx / 2 - dy * 0.2, y + dy / 2 + dx * 0.2, x + dx, y + dy);
      context.stroke();
    }
    for (let i = 0; i < 260; i++) { // keratin grain
      context.fillStyle = i % 3 ? 'rgba(140, 72, 60, 0.3)' : 'rgba(242, 190, 164, 0.4)';
      context.beginPath();
      context.arc(hash(i, 10, 997, 80) * size, hash(i, 11, 997, 80) * size,
        1 + hash(i, 12, 997, 80) * 2.4, 0, Math.PI * 2);
      context.fill();
    }
    const outline = (shrink) => {
      context.beginPath();
      CELL_CORNERS.forEach((corner, i) => context[i ? 'lineTo' : 'moveTo'](
        half + corner.x * unit * shrink, half - corner.y * unit * shrink));
      context.closePath();
    };
    context.lineJoin = 'round';
    context.lineWidth = 10;
    context.strokeStyle = 'rgba(238, 178, 152, 0.7)'; // raised border
    outline(0.95);
    context.stroke();
    context.lineWidth = 7;
    context.strokeStyle = 'rgba(122, 62, 50, 0.75)'; // groove between this cell and its neighbours
    outline(1);
    context.stroke();
  }
  const texture = new THREE.CanvasTexture(cellCanvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

// The grooves between the surrounding cells: lines only, so the skin below still shows.
function makeNeighbourTexture() {
  const size = 512, half = size / 2, unit = size / 10; // the decal is ten cell radii across
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  context.lineCap = 'round';
  context.filter = 'blur(0.7px)';
  const corner = (ring, i) => {
    const count = CELL_CORNERS.length;
    const base = CELL_CORNERS[i % count];
    const reach = [1, 2.3, 3.6][ring] * (ring ? 0.88 + 0.24 * hash(i % count, ring, 997, 81) : 1);
    const turn = ring * 0.21;
    return [half + (base.x * Math.cos(turn) - base.y * Math.sin(turn)) * reach * unit,
      half - (base.x * Math.sin(turn) + base.y * Math.cos(turn)) * reach * unit];
  };
  const line = (from, to, alpha) => {
    context.strokeStyle = `rgba(122, 62, 50, ${alpha})`;
    context.beginPath();
    context.moveTo(...from);
    context.lineTo(...to);
    context.stroke();
  };
  context.lineWidth = 2;
  for (let i = 0; i < CELL_CORNERS.length; i++) {
    line(corner(0, i), corner(1, i), 0.55);
    line(corner(1, i), corner(1, i + 1), 0.45);
    line(corner(1, i), corner(2, i), 0.3);
    line(corner(2, i), corner(2, i + 1), 0.15);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// A flat cell of radius 1 with an opening in the middle. Unlit and painted over everything, so that both
// levels draw exactly the same picture.
function makeTargetCell(textures) {
  const map = makeCellTexture();
  textures.push(map);
  const count = (CELL_SEGMENTS + 1) * CELL_BANDS.length;
  const index = [];
  for (let i = 0; i < CELL_SEGMENTS; i++) {
    for (let j = 0; j < CELL_BANDS.length - 1; j++) {
      const a = i * CELL_BANDS.length + j, b = a + CELL_BANDS.length;
      index.push(a, a + 1, b + 1, a, b + 1, b);
    }
  }
  const geometry = new THREE.BufferGeometry();
  for (const [name, width] of [['position', 3], ['uv', 2], ['color', 3]]) {
    geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(count * width), width));
  }
  geometry.setIndex(index);
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
    map, vertexColors: true, side: THREE.DoubleSide, transparent: true, depthTest: false, depthWrite: false,
  }));
  mesh.frustumCulled = false; // it is reshaped as it opens
  openCell(mesh, 0);
  return mesh;
}

function openCell(mesh, hole) {
  if (mesh.userData.hole === hole) return;
  mesh.userData.hole = hole;
  const { position, uv, color } = mesh.geometry.attributes;
  const rim = Math.min(1, hole / 0.05); // no rim until there is an opening
  for (let i = 0; i <= CELL_SEGMENTS; i++) {
    const angle = (i / CELL_SEGMENTS) * Math.PI * 2;
    const edge = cellEdge(angle);
    const ragged = 1 + 0.09 * Math.sin(angle * 3 + 1) + 0.05 * Math.sin(angle * 7); // not a perfect circle
    const inner = Math.min(hole * ragged, edge);
    CELL_BANDS.forEach(([out, shade], j) => {
      const radius = inner + (edge - inner) * out;
      const x = Math.cos(angle) * radius, y = Math.sin(angle) * radius;
      const k = i * CELL_BANDS.length + j;
      position.setXYZ(k, x, y, 0);
      uv.setXY(k, x / (2 * CELL_REACH) + 0.5, y / (2 * CELL_REACH) + 0.5);
      const tone = 1 + (shade - 1) * rim;
      color.setXYZ(k, tone, tone, tone);
    });
  }
  position.needsUpdate = uv.needsUpdate = color.needsUpdate = true;
}

// ───────────────────────────── Levels ─────────────────────────────
// Both the placeholder and the detailed skin get the same pores, so the fade between them does not move them
const addSkinDetail = (material) => addDetail(material, 'pores', { scale: 13, bump: 0.22, rough: 0.12 });

const skinLevel = {
  id: 'skin',
  name: 'Skin Surface',
  description: 'The outer surface of human skin.',
  clearColor: 0x2a1712,

  makeDetailMaterial() {
    const map = makeTexture('skin-color', 18, 12);
    map.colorSpace = THREE.SRGBColorSpace;
    const bumpMap = makeTexture('skin-bump', 18, 12);
    const emissiveMap = makeTexture('skin-glow', 3, 2);
    emissiveMap.colorSpace = THREE.SRGBColorSpace;
    this.textures.push(map, bumpMap, emissiveMap);
    return addSkinDetail(addRimLight(new THREE.MeshPhysicalMaterial({
      color: 0xffffff, // the map carries the skin tones
      map,
      bumpMap,
      bumpScale: 0.03,
      roughness: 0.8,
      emissive: 0xffffff,
      emissiveMap,
      emissiveIntensity: 0.16,
    }), RIM.skin));
  },

  setup(root, scene) {
    this.textures = [];
    this.overlay = null;
    this.needsDetail = !skinReady;
    const surface = new THREE.Mesh(
      makeSkinGeometry(),
      skinReady ? this.makeDetailMaterial() : addSkinDetail(addRimLight(new THREE.MeshPhysicalMaterial({
        color: 0xdfa58f, // average of the two skin tones
        roughness: 0.8,
        emissive: 0xb0401f,
        emissiveIntensity: 0.16,
      }), RIM.skin))
    );
    this.surface = surface;
    surface.position.z = SKIN_Z;

    // Soft warmth, suggesting light scattered back through the skin
    const warm = new THREE.PointLight(0xff9a60, 8.4);
    warm.position.set(-2.5, -2, 2.5); // far enough back to spread softly
    const key = new THREE.DirectionalLight(0xfff2e8, 1.6);
    key.position.set(3, 4, 5);
    const lights = [new THREE.AmbientLight(0xffe0d4, 0.9), key, warm];

    scene.add(...lights); // outside the group that the zoom magnifies, so the lighting stays put
    const neighbourMap = makeNeighbourTexture();
    this.textures.push(neighbourMap);
    this.neighbours = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshBasicMaterial({
      map: neighbourMap, transparent: true, depthTest: false, depthWrite: false,
    }));
    this.target = makeTargetCell(this.textures);
    [this.neighbours, this.target].forEach((mesh, i) => {
      mesh.position.set(TARGET.x, TARGET.y, SKIN_Z);
      mesh.scale.setScalar(TARGET_RADIUS);
      mesh.renderOrder = 1 + i;
      mesh.visible = false;
    });
    root.add(surface, ...makeSkinDetails(this.textures), this.neighbours, this.target);
  },

  // Zooming in: one cell fades into view, moves to the middle and grows until it fills the screen.
  outgoingPose(progress) {
    const shown = THREE.MathUtils.smoothstep(progress, 0.02, 0.3);
    for (const mesh of [this.neighbours, this.target]) {
      mesh.visible = shown > 0;
      mesh.material.opacity = shown;
    }
    const scale = cellScale(progress);
    const left = 1 - THREE.MathUtils.smoothstep(progress, 0, 0.3); // share of its offset from the middle
    const position = [TARGET.x * (left - scale), TARGET.y * (left - scale), SKIN_Z * (1 - scale)];
    return { scale, cameraZ: 8, position };
  },

  // Once the textures exist, fade a detailed copy in over the placeholder, then swap it in.
  fadeInDetail(delta) {
    if (!this.overlay) {
      const material = this.makeDetailMaterial();
      material.transparent = true;
      material.opacity = 0;
      this.overlay = new THREE.Mesh(this.surface.geometry, material);
      this.overlay.position.copy(this.surface.position);
      this.surface.parent.add(this.overlay);
    }
    const material = this.overlay.material;
    material.opacity = Math.min(material.opacity + delta / DETAIL_FADE, 1);
    if (material.opacity === 1) {
      material.transparent = false;
      this.surface.material.dispose();
      this.surface.material = material;
      this.overlay.removeFromParent();
      this.overlay = null;
      this.needsDetail = false;
    }
  },

  update(delta) {
    if (this.needsDetail && skinReady) this.fadeInDetail(delta);
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.surface = this.overlay = this.neighbours = this.target = null;
  },
};

// ──────────────────────────── Blood vessel ────────────────────────
// One unit is about 5.7 μm, so a red cell (8 μm) has radius 0.7.
const RED_RADIUS = 0.7;           // 8 μm across
const WHITE_RADIUS = 1.15;        // 13 μm
const PLATELET_RADIUS = 0.22;     // 2.5 μm
const PLATELET_REACH = 0.32;      // its widest point, ragged edge included
const VESSEL_RADIUS = 3.8;        // about 43 μm across
const VESSEL_AXIS_Y = 1.6;        // the tube runs left to right through (y = this, z = 0)
const VESSEL_LENGTH = 80;         // long enough that its ends stay out of sight
const WHITE_Y = VESSEL_AXIS_Y - VESSEL_RADIUS + WHITE_RADIUS; // resting on the bottom wall
const RED_COUNT = 30;
const PLATELET_COUNT = 7;
const LOOP_HALF = 16;             // cells travel from -16 to 16, then start again
const LOOP_FADE = 2;              // they shrink away over this distance at each end, so none can pop
const WALL_SLIDE = 0.45;          // units per second the wall slides left, as if following the white cell

// Everything flows left to right: fastest on the axis, slowest beside the wall.
const flowSpeed = (y, z) => 0.5 + 1.4 * (1 - Math.min(1, ((y - VESSEL_AXIS_Y) ** 2 + z * z) / VESSEL_RADIUS ** 2));

// Lanes are fixed (y, z) lines along the tube. They are far enough apart that cells in different lanes can
// never touch, and clear of the white cell. Cells sharing a lane share its speed, so they never meet.
function makeLanes() {
  const red = [];
  for (let row = 0; row < 4; row++) {
    const z = 0.9 - row * 1.32; // nothing far in front, where it would hide the white cell
    for (let column = -3; column <= 3; column++) {
      const y = VESSEL_AXIS_Y + (column + (row % 2) / 2) * 1.52;
      if (Math.hypot(y - VESSEL_AXIS_Y, z) > VESSEL_RADIUS - RED_RADIUS - 0.08) continue;
      if (Math.hypot(y - WHITE_Y, z) < WHITE_RADIUS + RED_RADIUS + 0.15) continue;
      red.push({ y, z, speed: flowSpeed(y, z) });
    }
  }
  const platelet = [];
  const radius = VESSEL_RADIUS - PLATELET_REACH - 0.05; // platelets travel beside the wall
  for (let degrees = -90; degrees <= 90 && platelet.length < PLATELET_COUNT; degrees += 3) {
    const y = VESSEL_AXIS_Y + radius * Math.sin(THREE.MathUtils.degToRad(degrees));
    const z = -radius * Math.cos(THREE.MathUtils.degToRad(degrees));
    const near = (lane, gap) => Math.hypot(lane.y - y, lane.z - z) < gap;
    if (near({ y: WHITE_Y, z: 0 }, WHITE_RADIUS + PLATELET_REACH + 0.1)) continue;
    if (red.some((lane) => near(lane, RED_RADIUS * 1.05 + PLATELET_REACH))) continue;
    if (platelet.some((lane) => near(lane, 1))) continue;
    platelet.push({ y, z, speed: flowSpeed(y, z) });
  }
  return { red, platelet };
}

// Shares `count` cells among the lanes, spread along each lane.
function fillLanes(lanes, count) {
  const cells = [];
  lanes.forEach((lane, index) => {
    const inLane = Math.floor(count / lanes.length) + (index < count % lanes.length ? 1 : 0);
    const spacing = (2 * LOOP_HALF) / inLane;
    const start = rand(0, spacing);
    for (let i = 0; i < inLane; i++) {
      cells.push({ lane, x: -LOOP_HALF + start + i * spacing }); // evenly spaced, and they stay that way
    }
  });
  return cells.sort((a, b) => a.lane.z - b.lane.z); // far to near, so translucent cells blend correctly
}

// Endothelium: long flat cells lined up with the flow, each with an oval nucleus. Texture x runs around
// the tube and y along it; y tiles.
const WALL_PIXELS = 384;
const WALL_TILE = 12;             // units of tube length per texture repeat
const WALL_CELLS = { around: 9, along: 3 };
function wallShade(u, v) {
  const { around, along } = WALL_CELLS;
  const x = u * around + (valueNoise(u, v, 12, 11) - 0.5) * 0.5;
  const y = v * along + (valueNoise(u, v, 12, 12) - 0.5) * 0.3;
  let nearest = 9, second = 9, nucleus = 9;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const column = Math.floor(x) + dx, row = Math.floor(y - (column & 1) / 2) + dy;
      const wrapped = ((row % along) + along) % along; // the same cell at both edges of the tile
      const cx = column + 0.5 + (hash(column, wrapped, along * 7, 13) - 0.5) * 0.4;
      const cy = row + (column & 1) / 2 + 0.5 + (hash(column, wrapped, along * 7, 14) - 0.5) * 0.4;
      const distance = Math.hypot(x - cx, (y - cy) * 1.6);
      if (distance < nearest) {
        second = nearest;
        nearest = distance;
        nucleus = Math.hypot((x - cx) / 0.22, (y - cy) / 0.14);
      } else if (distance < second) second = distance;
    }
  }
  const border = 1 - THREE.MathUtils.smoothstep(second - nearest, 0.02, 0.14);
  const core = 1 - THREE.MathUtils.smoothstep(nucleus, 0.75, 1.15);
  const grain = (valueNoise(u, v, 48, 15) - 0.5) * 18;
  return [128, 36, 44].map((base, i) => clamp(
    THREE.MathUtils.lerp(THREE.MathUtils.lerp(base, [196, 100, 96][i], border), [84, 20, 52][i], core) + grain, 0, 255));
}

// The inside of a tube lying left to right, open towards the camera.
function makeVesselWall(textures) {
  if (!canvasCache.has('vessel-wall')) { // reached before the background painting finished
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = WALL_PIXELS;
    const context = canvas.getContext('2d');
    const image = context.createImageData(WALL_PIXELS, WALL_PIXELS);
    for (let y = 0; y < WALL_PIXELS; y++) {
      for (let x = 0; x < WALL_PIXELS; x++) {
        image.data.set([...wallShade(x / WALL_PIXELS, y / WALL_PIXELS), 255], (y * WALL_PIXELS + x) * 4);
      }
    }
    context.putImageData(image, 0, 0);
    canvasCache.set('vessel-wall', canvas);
  }
  const map = makeTexture('vessel-wall', 1, VESSEL_LENGTH / WALL_TILE);
  map.colorSpace = THREE.SRGBColorSpace;
  textures.push(map);
  // 200° of a cylinder, centred on the far side
  const geometry = new THREE.CylinderGeometry(VESSEL_RADIUS, VESSEL_RADIUS, VESSEL_LENGTH, 64, 1, true,
    THREE.MathUtils.degToRad(80), THREE.MathUtils.degToRad(200))
    .rotateZ(Math.PI / 2)
    .translate(0, VESSEL_AXIS_Y, 0);
  const material = addDetail(addRimLight(new THREE.MeshStandardMaterial({
    map, bumpMap: map, bumpScale: 0.04, roughness: 0.6, side: THREE.BackSide,
  }), RIM.blood), 'waves', { scale: [0.8, 1.8, 1.8], bump: 0.2, rough: 0.1 }); // stretched along the flow
  return new THREE.Mesh(geometry, material);
}

// The thickness of the wall where it is cut open, along the bottom. It starts below the lip, so it
// never covers the white cell.
function makeVesselRim() {
  const lip = THREE.MathUtils.degToRad(280); // the wall's lower end
  const geometry = new THREE.PlaneGeometry(VESSEL_LENGTH, 0.45); // vertices: top pair, then bottom pair
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(
    [1, 1, 1, 1, 1, 1, 0.04, 0.02, 0.02, 0.04, 0.02, 0.02], 3));
  const rim = new THREE.Mesh(geometry,
    addRimLight(new THREE.MeshStandardMaterial({ color: 0xa04a4e, vertexColors: true, roughness: 0.8 }), RIM.blood));
  rim.position.set(0, VESSEL_AXIS_Y + VESSEL_RADIUS * Math.sin(lip) - 0.225, VESSEL_RADIUS * Math.cos(lip));
  return rim;
}

// A small flat disc with a ragged outline.
function makePlateletGeometry() {
  const geometry = new THREE.IcosahedronGeometry(PLATELET_RADIUS, 1);
  const { position } = geometry.attributes;
  const v = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    v.fromBufferAttribute(position, i);
    const angle = Math.atan2(v.z, v.x);
    const ragged = 1 + 0.14 * Math.sin(angle * 3 + 1) + 0.08 * Math.sin(angle * 5);
    position.setXYZ(i, v.x * ragged, v.y * 0.38, v.z * ragged);
  }
  geometry.computeVertexNormals();
  return geometry;
}

const bloodLevel = {
  id: 'vessel',
  name: 'Blood Vessel',
  description: 'Red cells and platelets flowing past a white cell that rolls along the vessel wall.',
  clearColor: 0x2b0306,

  setup(root, scene) {
    this.textures = [makeBackgroundTexture()];
    scene.background = this.textures[0];
    scene.fog = new THREE.Fog(0x2b0306, 7, 22);

    const wall = makeVesselWall(this.textures);
    this.wallMap = wall.material.map;
    this.wallShift = wall.material.userData.detailShift;

    const lanes = makeLanes();
    this.cells = new THREE.InstancedMesh(
      makeRedCellGeometry(RED_RADIUS, 12, 28),
      addRimLight(new THREE.MeshStandardMaterial({
        color: 0xcc2222, roughness: 0.4, metalness: 0.0, transparent: true, opacity: 0.85,
      }), RIM.blood),
      RED_COUNT
    );
    this.cellData = fillLanes(lanes.red, RED_COUNT).map((cell) => ({
      ...cell,
      rotation: new THREE.Euler(rand(0, Math.PI * 2), rand(0, Math.PI * 2), rand(0, Math.PI * 2)),
      tumble: new THREE.Vector2(randSpread(0.7), randSpread(0.7)),
      scale: rand(0.95, 1.05),
    }));

    this.platelets = new THREE.InstancedMesh(
      makePlateletGeometry(),
      addRimLight(new THREE.MeshStandardMaterial({ color: 0xf0d9a8, roughness: 0.6 }), RIM.blood),
      PLATELET_COUNT
    );
    this.plateletData = fillLanes(lanes.platelet, PLATELET_COUNT).map((cell) => ({
      ...cell,
      rotation: new THREE.Euler(rand(0.5, 1.6), rand(0, Math.PI * 2), rand(-0.6, 0.6)),
      tumble: new THREE.Vector2(randSpread(0.8), randSpread(0.8)),
      scale: rand(0.85, 1.15),
    }));

    this.whiteCell = new THREE.Mesh(
      makeWhiteCellGeometry(WHITE_RADIUS),
      addMembraneDetail(addRimLight(
        new THREE.MeshPhysicalMaterial({ color: 0xeeeedd, vertexColors: true, roughness: 0.7 }), RIM.whiteCell))
    );
    this.whiteCell.position.set(0, WHITE_Y, 0);
    this.whiteCell.userData.radius = WHITE_RADIUS; // lets the zoom match the close-up's outline to it

    const key = new THREE.DirectionalLight(0xffe2c4, 2.4);
    key.position.set(4, 5, 6);
    const fill = new THREE.DirectionalLight(0x9db8ff, 0.8);
    fill.position.set(-6, -2, 3);
    root.add(new THREE.AmbientLight(0xff6a6a, 0.8), key, fill);

    this.dummy = new THREE.Object3D();
    root.add(wall, makeVesselRim(), this.cells, this.platelets, this.whiteCell);
    this.focusObject = this.whiteCell; // the zoom heads for this cell

    this.lining = makeVesselLining(); // the wall from the Dermis level, not yet opened
    scene.add(this.lining); // not in the group that the zoom scales
    this.update(0);
  },

  // Coming in: the wall takes over the screen, then opens in the middle onto the flowing blood.
  incomingPose(progress) {
    const size = liningSize(progress);
    const corner = 8 * Math.tan(THREE.MathUtils.degToRad(25)) * Math.hypot(1, window.innerWidth / window.innerHeight);
    const opening = clamp((progress - 0.62) / 0.33, 0, 1);
    const { uniforms } = this.lining.material;
    uniforms.opacity.value = 1;
    uniforms.hole.value = (1.15 * corner * opening ** 1.6) / size;
    this.lining.visible = opening < 1;
    this.lining.scale.setScalar(size);
    return { scale: 0.75 + 0.25 * THREE.MathUtils.smoothstep(progress, 0.6, 1), cameraZ: 8 };
  },

  // Fades in while the wall is filling the screen, drawn the same size in both levels.
  blendWeight: (progress) => THREE.MathUtils.smoothstep(progress, LINING_FULL - 0.09, LINING_FULL + 0.04),

  // Moves cells along their lanes and writes their instance matrices.
  flow(mesh, cells, delta) {
    cells.forEach((cell, i) => {
      cell.x += cell.lane.speed * delta;
      if (cell.x >= LOOP_HALF) cell.x -= 2 * LOOP_HALF;
      cell.rotation.x += cell.tumble.x * delta;
      cell.rotation.z += cell.tumble.y * delta;
      const fade = clamp((LOOP_HALF - Math.abs(cell.x)) / LOOP_FADE, 0, 1);
      this.dummy.position.set(cell.x, cell.lane.y, cell.lane.z);
      this.dummy.rotation.copy(cell.rotation);
      this.dummy.scale.setScalar(cell.scale * fade);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(i, this.dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  },

  update(delta) {
    this.lining.visible = false; // only incomingPose, which runs after this, shows it
    this.flow(this.cells, this.cellData, delta);
    this.flow(this.platelets, this.plateletData, delta);
    // The wall slides left and the white cell turns clockwise at the matching rate: rolling, no skidding
    this.wallMap.offset.y = (this.wallMap.offset.y - (WALL_SLIDE * delta) / WALL_TILE) % 1;
    this.wallShift.value += WALL_SLIDE * delta; // the waves travel with the painted cells
    whiteRoll = (whiteRoll - (WALL_SLIDE * delta) / WHITE_RADIUS) % (Math.PI * 2);
    this.whiteCell.rotation.z = whiteRoll;
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.wallMap = this.cells = this.cellData = this.platelets = this.plateletData = null;
    this.lining.geometry.dispose(); // it sits outside root
    this.lining.material.dispose();
    this.whiteCell = this.lining = null;
  },
};

// ─────────────────────── White blood cell surface ─────────────────
// Modelled on scanning electron microscope images: folds, ruffles and finger-like microvilli. The colour
// is artistic (those images are greyscale) and matches the white cell in the vessel.
// The cell is 13 μm across and the view about 10 μm tall at the depth of its outline.
const DOME_RADIUS = 4.85;         // drawing units for the cell's 6.5 μm radius
const VIEW_HALF = Math.tan(THREE.MathUtils.degToRad(25)); // half the view height per unit of distance (50° camera)
const DOME_OUTLINE = 1.3;         // outline radius in half view heights: 13 μm across a 10 μm view
const DOME_CENTRE = -0.42;        // height of the cell's centre on screen at rest, in half view heights
const DOME_DISTANCE = DOME_RADIUS / Math.sin(Math.atan(DOME_OUTLINE * VIEW_HALF)); // camera to centre
const DOME_Y = DOME_CENTRE * DOME_DISTANCE * VIEW_HALF;
const DOME_Z = 8 - DOME_DISTANCE; // the resting camera is at z = 8
const DOME_FRONT = DOME_Z + Math.sqrt(DOME_RADIUS ** 2 - DOME_Y ** 2); // surface at the middle of the screen
const DOME_CAP = THREE.MathUtils.degToRad(80); // only the side facing the camera is built
const CAP_RINGS = 52, CAP_SEGMENTS = 112;
const ZOOM_MATCH = 0.45;          // zoom progress up to which the outline tracks the vessel's white cell
const FOLD_COUNT = 20;
const RUFFLE_COUNT = 8;
const VILLUS_COUNT = 300;         // 270 along the folds, the rest scattered
const PROTEIN_COUNT = 100;
const SPRITE_COUNT = 8;

const seeded = (i, k) => hash(i, k, 997, 31); // the same surface every time it is rebuilt

// Raised ridges, each a short arc over the sphere with a slight wiggle.
function makeFolds() {
  return Array.from({ length: FOLD_COUNT }, (_, i) => {
    const z = 1 - ((i + 0.5) / FOLD_COUNT) * (1 - Math.cos(THREE.MathUtils.degToRad(66)));
    const angle = i * 2.4;
    const middle = new THREE.Vector3(Math.cos(angle) * Math.sqrt(1 - z * z), Math.sin(angle) * Math.sqrt(1 - z * z), z);
    const tangent = new THREE.Vector3(1, 0, 0).applyAxisAngle(new THREE.Vector3(0, 0, 1), seeded(i, 1) * Math.PI);
    tangent.addScaledVector(middle, -tangent.dot(middle)).normalize();
    return {
      middle, tangent,
      side: new THREE.Vector3().crossVectors(middle, tangent),
      half: 0.22 + 0.2 * seeded(i, 2),     // half length, radians
      width: 0.04 + 0.02 * seeded(i, 3),
      height: 0.24 + 0.18 * seeded(i, 4),
      phase: seeded(i, 5) * Math.PI * 2,
    };
  });
}

const foldWiggle = (fold, along) => 0.035 * Math.sin(along * 14 + fold.phase);

// Unit direction of a point on a fold, `across` radians to the side of its crest.
function foldDirection(fold, along, across) {
  const offset = across - foldWiggle(fold, along);
  return fold.middle.clone().multiplyScalar(Math.cos(along)).addScaledVector(fold.tangent, Math.sin(along))
    .multiplyScalar(Math.cos(offset)).addScaledVector(fold.side, Math.sin(offset));
}

// Distance from the cell's centre to its surface in unit direction n.
function domeRadius(folds, n) {
  let ridge = 0;
  for (const fold of folds) {
    const x = n.dot(fold.tangent), y = n.dot(fold.middle);
    const along = Math.atan2(x, y);
    if (Math.abs(along) >= fold.half) continue;
    const across = Math.asin(clamp(n.dot(fold.side), -1, 1)) + foldWiggle(fold, along);
    ridge = Math.max(ridge,
      fold.height * Math.exp(-((across / fold.width) ** 2)) * (1 - (along / fold.half) ** 2));
  }
  return DOME_RADIUS * whiteLumps(n.clone().multiplyScalar(WHITE_RADIUS)) + ridge;
}

function makeIndexedGeometry(positions, colors, index) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  return geometry;
}

// The camera-facing cap of the cell, centred on the origin with its pole towards +z.
function makeDomeGeometry(folds) {
  const positions = [], colors = [], index = [];
  const add = (polar, angle) => {
    const n = new THREE.Vector3(Math.sin(polar) * Math.cos(angle), Math.sin(polar) * Math.sin(angle), Math.cos(polar));
    const radius = domeRadius(folds, n);
    // Crests a little lighter, so that the folds stand out
    const crest = 0.97 + 0.16 * clamp((radius / whiteLumps(n.clone().multiplyScalar(WHITE_RADIUS)) - DOME_RADIUS) / 0.35, 0, 1);
    colors.push(...whiteTint(n).map((c) => c * crest));
    positions.push(...n.multiplyScalar(radius).toArray());
  };
  add(0, 0);
  for (let ring = 1; ring <= CAP_RINGS; ring++) {
    for (let i = 0; i < CAP_SEGMENTS; i++) add((ring / CAP_RINGS) * DOME_CAP, (i / CAP_SEGMENTS) * Math.PI * 2);
  }
  const at = (ring, i) => 1 + (ring - 1) * CAP_SEGMENTS + (i % CAP_SEGMENTS);
  for (let i = 0; i < CAP_SEGMENTS; i++) index.push(0, at(1, i), at(1, i + 1));
  for (let ring = 1; ring < CAP_RINGS; ring++) {
    for (let i = 0; i < CAP_SEGMENTS; i++) {
      index.push(at(ring, i), at(ring + 1, i), at(ring + 1, i + 1), at(ring, i), at(ring + 1, i + 1), at(ring, i + 1));
    }
  }
  return makeIndexedGeometry(positions, colors, index);
}

// Thin curled sheets standing on some of the folds.
function makeRuffleGeometry(folds) {
  const ALONG = 16, UP = 5;
  const positions = [], colors = [], index = [];
  for (let r = 0; r < RUFFLE_COUNT; r++) {
    const fold = folds[r * 2 + 1];
    const height = 0.42 + 0.24 * seeded(r, 6);
    const first = positions.length / 3;
    for (let i = 0; i <= ALONG; i++) {
      const t = (i / ALONG) * 2 - 1;
      const n = foldDirection(fold, t * fold.half, 0);
      const base = n.clone().multiplyScalar(domeRadius(folds, n) - 0.04);
      const taper = Math.sqrt(1 - t * t) * (1 + 0.18 * Math.sin(t * 9 + fold.phase)); // uneven free edge
      for (let j = 0; j <= UP; j++) {
        const v = j / UP;
        positions.push(...base.clone().addScaledVector(n, height * taper * v)
          .addScaledVector(fold.side, 0.6 * height * taper * v * v).toArray());
        colors.push(...whiteTint(n));
      }
    }
    for (let i = 0; i < ALONG; i++) {
      for (let j = 0; j < UP; j++) {
        const a = first + i * (UP + 1) + j, b = a + UP + 1;
        index.push(a, b, b + 1, a, b + 1, a + 1);
      }
    }
  }
  return makeIndexedGeometry(positions, colors, index);
}

// Places one instanced shape on the surface for each entry: { n, axis, radius, length }.
function makeSurfaceBumps(folds, geometry, material, entries) {
  const mesh = new THREE.InstancedMesh(geometry, material, entries.length);
  const dummy = new THREE.Object3D();
  const up = new THREE.Vector3(0, 1, 0);
  const color = new THREE.Color();
  entries.forEach(({ n, axis, radius, length }, i) => {
    dummy.position.copy(n).multiplyScalar(domeRadius(folds, n) - 0.035); // sunk a little, so none floats
    dummy.quaternion.setFromUnitVectors(up, axis);
    dummy.scale.set(radius, length, radius);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    mesh.setColorAt(i, color.setRGB(...whiteTint(n)));
  });
  return mesh;
}

const scatteredDirection = (i, k) => {
  const z = 1 - seeded(i, k) * (1 - Math.cos(THREE.MathUtils.degToRad(66)));
  const angle = seeded(i, k + 1) * Math.PI * 2;
  return new THREE.Vector3(Math.cos(angle) * Math.sqrt(1 - z * z), Math.sin(angle) * Math.sqrt(1 - z * z), z);
};

// Microvilli: rounded fingers, mostly clustered along the folds, with varied height and tilt.
// Drawn close to real size (about 0.1 μm thick and 0.3 μm long), slightly thicker so they show.
function makeMicrovilli(folds, material) {
  const profile = [[1, 0], [0.92, 0.72], [0.62, 0.94], [0, 1]].map(([x, y]) => new THREE.Vector2(x, y));
  const entries = Array.from({ length: VILLUS_COUNT }, (_, i) => {
    let n;
    if (i < VILLUS_COUNT * 0.9) {
      const fold = folds[i % folds.length];
      const spread = seeded(i, 8) + seeded(i, 9) - 1; // bunched towards the crest
      n = foldDirection(fold, (seeded(i, 7) * 2 - 1) * fold.half, spread * fold.width * 1.4);
    } else n = scatteredDirection(i, 10);
    const lean = new THREE.Vector3(seeded(i, 12) - 0.5, seeded(i, 13) - 0.5, seeded(i, 14) - 0.5);
    const axis = n.clone().addScaledVector(lean, 1.1).normalize();
    return { n, axis, radius: 0.045 + 0.02 * seeded(i, 15), length: 0.14 + 0.26 * seeded(i, 16) };
  });
  return makeSurfaceBumps(folds, new THREE.LatheGeometry(profile, 5), material, entries);
}

// Membrane proteins. NOT TO SCALE: real ones are about 10 nm, roughly a tenth of the size drawn here.
function makeProteins(folds) {
  const entries = Array.from({ length: PROTEIN_COUNT }, (_, i) => {
    const n = scatteredDirection(i, 20);
    const radius = 0.03 + 0.012 * seeded(i, 22);
    return { n, axis: n, radius, length: radius * 1.6 };
  });
  return makeSurfaceBumps(folds, new THREE.IcosahedronGeometry(1, 0),
    addRimLight(new THREE.MeshStandardMaterial({ color: 0xe6c9d8, roughness: 0.6 }), RIM.whiteCell), entries);
}

// Out-of-focus red cells far behind: a soft disc with a paler middle, in the vessel's reds.
function makeBlurredCellTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const context = canvas.getContext('2d');
  const gradient = context.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(128, 18, 22, 0.8)');
  gradient.addColorStop(0.55, 'rgba(184, 32, 34, 0.85)');
  gradient.addColorStop(0.75, 'rgba(160, 24, 30, 0.6)');
  gradient.addColorStop(1, 'rgba(120, 12, 20, 0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 128, 128);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

const wbcSurfaceLevel = {
  clearColor: 0x2b0306,

  setup(root, scene) {
    this.textures = [makeBackgroundTexture(), makeBlurredCellTexture()];
    scene.background = this.textures[0];

    const folds = makeFolds();
    const skin = () => addMembraneDetail(addRimLight(
      new THREE.MeshPhysicalMaterial({ color: 0xeeeedd, vertexColors: true, roughness: 0.7 }), RIM.whiteCell));
    const ruffleMaterial = skin();
    ruffleMaterial.side = THREE.DoubleSide;
    ruffleMaterial.emissive.setHex(0x4a2c38); // thin sheets let light through: their far side is not dark
    this.cell = new THREE.Group();
    this.cell.position.set(0, DOME_Y, DOME_Z);
    this.cell.add(
      new THREE.Mesh(makeDomeGeometry(folds), skin()),
      new THREE.Mesh(makeRuffleGeometry(folds), ruffleMaterial),
      makeMicrovilli(folds, addRimLight(
        new THREE.MeshPhysicalMaterial({ color: 0xeeeedd, roughness: 0.7 }), RIM.whiteCell)),
      makeProteins(folds),
    );

    this.cells = new THREE.InstancedMesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.textures[1], transparent: true, opacity: 0.75, depthWrite: false }),
      SPRITE_COUNT
    );
    this.cells.frustumCulled = false; // they drift
    this.cellData = [
      [-13, 5.5, -11, 5.2], [-10.5, -3, -9, 4.4], [-15, -6, -12, 5], [-7, 7, -13, 4.6],
      [8, 6, -10, 4.8], [13, 1, -12, 5.4], [10.5, -5, -9, 4.2], [16, 6.5, -13, 5],
    ].map(([x, y, z, size], i) => ({
      x, y, z, size, speed: 0.25 + 0.3 * seeded(i, 30), squash: 0.55 + 0.45 * seeded(i, 31), turn: seeded(i, 32) * 3,
    }));

    const key = new THREE.DirectionalLight(0xffe2c4, 2.4);
    key.position.set(4, 5, 6);
    const fill = new THREE.DirectionalLight(0x9db8ff, 0.8);
    fill.position.set(-6, -2, 3);
    root.add(new THREE.AmbientLight(0xff6a6a, 0.8), key, fill, this.cells, this.cell);

    this.focusObject = new THREE.Object3D(); // the surface at the middle of the screen: the dive goes here
    this.focusObject.position.set(0, 0, DOME_FRONT);

    this.dummy = new THREE.Object3D();
    this.time = 0;
    this.update(0);
  },

  update(delta) {
    this.time += delta;
    // Turned as far as the vessel's cell has rolled, plus a very slight rocking
    this.cell.rotation.set(0.015 * Math.sin(this.time * 0.4), 0.02 * Math.sin(this.time * 0.31), whiteRoll);
    this.cellData.forEach((cell, i) => {
      cell.x += cell.speed * delta;
      if (cell.x > 20) cell.x -= 40;
      this.dummy.position.set(cell.x, cell.y, cell.z);
      this.dummy.rotation.set(0, 0, cell.turn);
      this.dummy.scale.set(cell.size, cell.size * cell.squash, 1);
      this.dummy.updateMatrix();
      this.cells.setMatrixAt(i, this.dummy.matrix);
    });
    this.cells.instanceMatrix.needsUpdate = true;
  },

  // Zooming in from the vessel: up to ZOOM_MATCH the dome's outline sits exactly on the white cell's,
  // then it settles into its resting place. `outline(p)` gives that cell's outline at progress p.
  incomingPose(progress, outline) {
    const matched = outline(Math.min(progress, ZOOM_MATCH));
    const t = clamp((progress - ZOOM_MATCH) / (1 - ZOOM_MATCH), 0, 1);
    const radius = matched.radius * (DOME_OUTLINE / matched.radius) ** (1 - (1 - t) ** 2);
    const y = THREE.MathUtils.lerp(matched.y, DOME_CENTRE, THREE.MathUtils.smoothstep(t, 0, 1));
    const scale = Math.sin(Math.atan(radius * VIEW_HALF)) / Math.sin(Math.atan(DOME_OUTLINE * VIEW_HALF));
    // Scale about the cell's centre, then move that centre to height y on screen
    const position = [0, y * DOME_DISTANCE * VIEW_HALF - scale * DOME_Y, (1 - scale) * DOME_Z];
    return { scale, cameraZ: 8, position };
  },

  // Short cross-fade, finished just after the outlines part, so a second outline is never clearly seen.
  blendWeight: (progress) => THREE.MathUtils.smoothstep(progress, ZOOM_MATCH - 0.13, ZOOM_MATCH + 0.05),

  // Zooming on into the cell: the camera closes in on the dome's surface and stops short of it.
  outgoingPose: (progress) => ({ scale: 1, cameraZ: DOME_FRONT + (8 - DOME_FRONT) * Math.pow(0.18, progress) }),

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.cell = this.cells = this.cellData = null;
  },
};

// ────────────────────────── Cell interior ─────────────────────────
// A generic white cell, closest to an activated lymphocyte. Shapes are realistic; colour is artistic.
// The view is about 8 μm tall, so one unit is about 1.07 μm.
const NUCLEUS_RADIUS = 2.33;      // 5 μm across
const NUCLEUS_INNER = 2.17;       // NOT TO SCALE: the gap between the two membranes is really about 0.04 μm
const WINDOW_ANGLE = THREE.MathUtils.degToRad(34); // part of the envelope cut away to show both membranes
const WINDOW_AXIS = new THREE.Vector3(0.62, 0.55, 0.56).normalize(); // upper right, clear of the middle
const PORE_COUNT = 110;
const CELL_RADIUS = 6.06;         // 13 μm across
const RIBOSOME_COUNT = 550;
const ENTRY_Z = 6;                // the membrane passed through on the way in
const ENTRY_HOLE = 5;             // opening radius at which it is past the corners of a wide screen

const UP = new THREE.Vector3(0, 1, 0);
const solid = (color, extra) => new THREE.MeshStandardMaterial({ color, roughness: 0.6, ...extra });

// A sphere with the window cut out of it.
function makeOpenSphere(radius, width, height) {
  return new THREE.SphereGeometry(radius, width, height, 0, Math.PI * 2, WINDOW_ANGLE, Math.PI - WINDOW_ANGLE)
    .applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, WINDOW_AXIS));
}

// The cut edge of one membrane.
function makeWindowLip(radius, material) {
  const lip = new THREE.Mesh(new THREE.TorusGeometry(radius * Math.sin(WINDOW_ANGLE), 0.04, 6, 56), material);
  lip.position.copy(WINDOW_AXIS).multiplyScalar(radius * Math.cos(WINDOW_ANGLE));
  lip.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), WINDOW_AXIS);
  return lip;
}

// Dense patches of DNA (chromatin), seen through the window.
function makeChromatin() {
  const geometry = new THREE.SphereGeometry(2.04, 32, 12, 0, Math.PI * 2, 0, WINDOW_ANGLE + 0.4)
    .applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, WINDOW_AXIS));
  const { position } = geometry.attributes;
  const colors = new Float32Array(position.count * 3);
  const v = new THREE.Vector3();
  const color = new THREE.Color();
  for (let i = 0; i < position.count; i++) {
    v.fromBufferAttribute(position, i);
    const patch = Math.sin(v.x * 5.1) * Math.sin(v.y * 4.3 + 1) * Math.sin(v.z * 5.7 + 2);
    color.setHex(0x6a48a4).lerp(new THREE.Color(0x2c1a50), THREE.MathUtils.smoothstep(patch, -0.15, 0.25));
    color.toArray(colors, i * 3);
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return new THREE.Mesh(geometry,
    addChromatinDetail(addRimLight(solid(0xffffff, { vertexColors: true }), RIM.nucleus), 2.04));
}

// Nuclear pores: small rings with a dark centre, drawn a little under twice their real 0.12 μm.
function makePores() {
  const rings = new THREE.InstancedMesh(new THREE.TorusGeometry(0.07, 0.028, 4, 8),
    addRimLight(solid(0xc4acec), RIM.nucleus), PORE_COUNT);
  const holes = new THREE.InstancedMesh(new THREE.CircleGeometry(0.05, 8),
    addRimLight(solid(0x2c1a50), RIM.nucleus), PORE_COUNT);
  const dummy = new THREE.Object3D();
  const n = new THREE.Vector3();
  let placed = 0;
  // Spread evenly over the side facing the camera, leaving out the window
  for (let i = 0; placed < PORE_COUNT && i < 400; i++) {
    const z = 1 - ((i + 0.5) / 165) * 1.3;
    if (z < -0.3) break;
    const around = Math.sqrt(1 - z * z);
    n.set(Math.cos(i * 2.4) * around, Math.sin(i * 2.4) * around, z);
    if (n.angleTo(WINDOW_AXIS) < WINDOW_ANGLE + 0.1) continue;
    dummy.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    dummy.position.copy(n).multiplyScalar(NUCLEUS_RADIUS + 0.01);
    dummy.updateMatrix();
    rings.setMatrixAt(placed, dummy.matrix);
    holes.setMatrixAt(placed, dummy.matrix);
    placed++;
  }
  rings.count = holes.count = placed;
  return [rings, holes];
}

// Mitochondria, 0.5 μm thick and 1.5 μm long: bean shaped, some cut open to show the folded inner membrane.
const bend = (geometry) => {
  const { position } = geometry.attributes;
  for (let i = 0; i < position.count; i++) position.setX(i, position.getX(i) + 0.45 * position.getY(i) ** 2 - 0.09);
  geometry.computeVertexNormals();
  return geometry;
};

function makeBeanShell(segments, phiStart, phiLength) {
  const radius = 0.27, straight = 0.45, profile = [];
  for (let i = 0; i <= 6; i++) {
    const a = (i / 6) * Math.PI / 2;
    profile.push(new THREE.Vector2(radius * Math.sin(a), -straight - radius * Math.cos(a)));
  }
  for (let i = 1; i < 8; i++) profile.push(new THREE.Vector2(radius, -straight + (i / 8) * 2 * straight));
  for (let i = 6; i >= 0; i--) {
    const a = (i / 6) * Math.PI / 2;
    profile.push(new THREE.Vector2(radius * Math.sin(a), straight + radius * Math.cos(a)));
  }
  return bend(new THREE.LatheGeometry(profile, segments, phiStart, phiLength));
}

function makeCristae() {
  const points = [];
  for (let i = 0; i <= 14; i++) {
    const side = i === 0 || i === 14 ? 0 : i % 2 ? 0.17 : -0.17;
    points.push(new THREE.Vector3(side, -0.6 + (i / 14) * 1.2, -0.05));
  }
  return bend(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 56, 0.04, 5));
}

// [x, y, z, turn, cut open] - all well outside the nucleus
const MITOCHONDRIA = [
  [-4.5, 2.3, 0, 0.9, true], [4.6, -2.1, 0.3, 1.1, true], [-4.6, -1.8, -0.5, -0.7, false],
  [4.3, 2.5, -1, -0.9, false], [-2.9, -3.1, 0.4, 1.5, false], [2.5, 3.2, -1.5, 1.4, true],
  [-5, 0.3, -1.2, 0.2, true], [5.1, 0.5, -1, -0.25, false],
];

function makeMitochondria() {
  const closed = makeBeanShell(14, 0, Math.PI * 2);
  const open = makeBeanShell(8, Math.PI / 2, Math.PI); // the back half
  const cristae = makeCristae();
  const outer = addGelDetail(addRimLight(solid(0xd07838), RIM.organelle));
  const inside = addGelDetail(addRimLight(solid(0x8a3c20, { side: THREE.DoubleSide }), RIM.organelle));
  const fold = addGelDetail(addRimLight(solid(0xf6b070), RIM.organelle));
  return MITOCHONDRIA.map(([x, y, z, turn, cut]) => {
    const group = new THREE.Group();
    if (cut) group.add(new THREE.Mesh(open, inside), new THREE.Mesh(cristae, fold));
    else group.add(new THREE.Mesh(closed, outer));
    if (cut) { // the cut edge, in the outer colour
      const edge = [];
      const p = open.attributes.position;
      const rows = p.count / 9; // 8 segments make 9 copies of the profile
      for (let i = 0; i < rows; i++) edge.push(new THREE.Vector3().fromBufferAttribute(p, i));
      for (let i = rows - 1; i >= 0; i--) edge.push(new THREE.Vector3().fromBufferAttribute(p, 8 * rows + i));
      const loop = new THREE.CatmullRomCurve3(edge, true);
      group.add(new THREE.Mesh(new THREE.TubeGeometry(loop, 48, 0.035, 5, true), outer));
    }
    group.position.set(x, y, z);
    group.rotation.z = turn;
    return group;
  });
}

// Rough ER: folded sheets wrapped around the nucleus, tilted so that their faces show.
// [radius, start angle, span]. Thickness is exaggerated; real sheets are under 0.1 μm thick.
const ER_SHEETS = [
  [2.75, 0.5, 1.5], [3.2, 0.2, 1.3], [2.8, 2.5, 1.4], [3.25, 2.2, 1.6],
  [2.75, 4.1, 1.3], [3.2, 3.9, 1.5], [3.65, 2.7, 1.0], [3.6, 5.5, 1.1],
];
const ER_ALONG = 48, ER_ACROSS = 5;

function erPoint([radius, start, span], index, u, v, target) {
  const angle = start + u * span;
  const r = radius + 0.13 * Math.sin(angle * 11 + index) + 0.34 * v;
  return target.set(Math.cos(angle) * r, Math.sin(angle) * r, v * 1.1 - 0.55 + 0.12 * Math.sin(angle * 7 + index * 2));
}

function makeEndoplasmicReticulum() {
  const positions = [], colors = [], index = [];
  const point = new THREE.Vector3();
  ER_SHEETS.forEach((sheet, s) => {
    const first = positions.length / 3;
    for (let i = 0; i <= ER_ALONG; i++) {
      // Rounded ends
      const u = i / ER_ALONG, width = Math.min(1, Math.sin(Math.PI * clamp(u, 0.02, 0.98)) * 3);
      for (let j = 0; j <= ER_ACROSS; j++) {
        positions.push(...erPoint(sheet, s, u, 0.5 + (j / ER_ACROSS - 0.5) * width, point).toArray());
        colors.push(1, 1, 1);
      }
    }
    for (let i = 0; i < ER_ALONG; i++) {
      for (let j = 0; j < ER_ACROSS; j++) {
        const a = first + i * (ER_ACROSS + 1) + j, b = a + ER_ACROSS + 1;
        index.push(a, b, b + 1, a, b + 1, a + 1);
      }
    }
  });
  return new THREE.Mesh(makeIndexedGeometry(positions, colors, index),
    addGelDetail(addRimLight(solid(0xb85878, { side: THREE.DoubleSide, emissive: 0x2a0c18 }), RIM.organelle)));
}

// Ribosomes on the ER. NOT TO SCALE: drawn about three times their real 0.025 μm.
function makeRibosomes() {
  const mesh = new THREE.InstancedMesh(new THREE.OctahedronGeometry(0.035, 0),
    addRimLight(solid(0xf4cede), RIM.organelle), RIBOSOME_COUNT);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < RIBOSOME_COUNT; i++) {
    const s = i % ER_SHEETS.length;
    erPoint(ER_SHEETS[s], s, 0.04 + 0.92 * seeded(i, 40), seeded(i, 41), dummy.position);
    dummy.position.z += 0.045;
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  return mesh;
}

// The membrane passed through on the way in: a sheet in the cell's colour with an opening that widens.
// Its rim is drawn as two pale layers with a dark line between. NOT TO SCALE: really under 0.01 μm thick.
const ENTRY_SPOKES = 64;
const ENTRY_BANDS = [ // [distance out from the rim, towards the camera, brightness]
  [0, -0.04, 1.15], [0.025, 0.02, 1.15], [0.045, 0, 0.45], [0.065, 0.02, 1.15], [0.11, 0.01, 1],
  // Evenly spaced across the screen, so that the shading does not smear into streaks
  ...Array.from({ length: 14 }, (_, i) => [0.3 + i * 0.28, 0, 1]), [14, 0, 1],
];

function makeEntryMembrane() {
  const count = ENTRY_SPOKES * ENTRY_BANDS.length;
  const index = [];
  for (let i = 0; i < ENTRY_SPOKES; i++) {
    for (let j = 0; j < ENTRY_BANDS.length - 1; j++) {
      const a = i * ENTRY_BANDS.length + j, b = ((i + 1) % ENTRY_SPOKES) * ENTRY_BANDS.length + j; // closed ring
      index.push(a, a + 1, b + 1, a, b + 1, b);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  geometry.setIndex(index);
  const mesh = new THREE.Mesh(geometry, addMembraneDetail(addRimLight(new THREE.MeshPhysicalMaterial({
    color: 0xeeeedd, vertexColors: true, roughness: 0.7, side: THREE.DoubleSide,
  }), RIM.whiteCell), 'local', 3));
  mesh.position.z = ENTRY_Z;
  mesh.frustumCulled = false; // it is reshaped as it opens
  return mesh;
}

function openEntryMembrane(mesh, hole) {
  const { position, color } = mesh.geometry.attributes;
  const rim = Math.min(1, hole / 0.3); // no rim until there is an opening
  const n = new THREE.Vector3();
  for (let i = 0; i < ENTRY_SPOKES; i++) {
    const angle = (i / ENTRY_SPOKES) * Math.PI * 2;
    const ragged = 1 + 0.09 * Math.sin(angle * 3 + 1) + 0.05 * Math.sin(angle * 7); // not a perfect circle
    ENTRY_BANDS.forEach(([out, lift, bright], j) => {
      const radius = hole * ragged + out;
      const x = Math.cos(angle) * radius, y = Math.sin(angle) * radius;
      const lumps = 0.06 * Math.sin(x * 4.3 + 1) * Math.sin(y * 3.7) + 0.03 * Math.sin(x * 9 + y * 7);
      const k = i * ENTRY_BANDS.length + j;
      position.setXYZ(k, x, y, lumps + lift * rim);
      const tint = whiteTint(n.set(x * 0.45, y * 0.45, 1).normalize());
      const shade = 1 + (bright - 1) * rim;
      color.setXYZ(k, tint[0] * shade, tint[1] * shade, tint[2] * shade);
    });
  }
  position.needsUpdate = color.needsUpdate = true;
  mesh.geometry.computeVertexNormals();
}

// What is in and on the nucleus envelope, as seen from the cytoplasm. Also used on the way into the Nucleus level, so the two line up.
function makeNucleusParts() {
  const lip = addRimLight(solid(0xe4d4ff), RIM.nucleus);
  const [rings, holes] = makePores();
  return {
    inner: new THREE.Mesh(makeOpenSphere(NUCLEUS_INNER, 40, 24),
      addChromatinDetail(addRimLight(solid(0x5c409a, { side: THREE.DoubleSide }), RIM.nucleus), NUCLEUS_INNER)),
    lips: [makeWindowLip(NUCLEUS_RADIUS, lip), makeWindowLip(NUCLEUS_INNER, lip)],
    chromatin: makeChromatin(), rings, holes,
  };
}

// Camera distance from the nucleus centre while zooming from Cell Interior into the Nucleus.
const nucleusCameraZ = (progress) => NUCLEUS_RADIUS + (8 - NUCLEUS_RADIUS) * Math.pow(0.06, progress);

const cellInteriorLevel = {
  clearColor: 0x23101f,

  setup(root, scene) {
    this.textures = [makeGradientTexture(['#2a1426', '#44223a', '#26111f'])];
    scene.background = this.textures[0];

    const nucleus = makeNucleusParts();
    this.entry = makeEntryMembrane();
    this.entry.visible = false;
    this.mitochondria = makeMitochondria();

    const key = new THREE.DirectionalLight(0xffe2c4, 2.4);
    key.position.set(4, 5, 6);
    const fill = new THREE.DirectionalLight(0x9db8ff, 0.8);
    fill.position.set(-6, -2, 3);
    // Grouped so that each moves as one thing
    this.chromatin = nucleus.chromatin;
    this.nucleus = new THREE.Group().add(
      new THREE.Mesh(makeOpenSphere(NUCLEUS_RADIUS, 56, 32),
        addChromatinDetail(addRimLight(solid(0x7c5cb8, { side: THREE.DoubleSide }), RIM.nucleus), NUCLEUS_RADIUS)),
      nucleus.inner, ...nucleus.lips, nucleus.chromatin, nucleus.rings, nucleus.holes,
    );
    this.reticulum = new THREE.Group().add(makeEndoplasmicReticulum(), makeRibosomes()); // ribosomes stay on it

    root.add(
      new THREE.AmbientLight(0xff6a6a, 0.8), key, fill,
      this.nucleus, this.reticulum, ...this.mitochondria,
      // The edge of the cell, just in view at the sides
      new THREE.Mesh(new THREE.TorusGeometry(CELL_RADIUS, 0.07, 5, 96),
        addRimLight(solid(0xd9b8b4), RIM.whiteCell)),
      this.entry,
    );

    this.focusObject = new THREE.Object3D(); // the middle of the nucleus
    this.time = 0;
  },

  update(delta) {
    this.time += delta;
    const t = this.time;
    // Each mitochondrion sways, drifts and swells out of step with the others
    this.mitochondria.forEach((group, i) => {
      const [x, y, z, turn] = MITOCHONDRIA[i];
      group.rotation.z = turn + 0.08 * Math.sin(t * 0.5 + i * 2);
      group.position.set(x + 0.11 * Math.sin(t * 0.4 + i * 1.7), y + 0.11 * Math.sin(t * 0.33 + i * 2.9), z);
      group.scale.setScalar(1 + 0.027 * Math.sin(t * 0.7 + i * 2.3));
    });
    this.reticulum.rotation.z = 0.024 * Math.sin(t * 0.3);
    this.reticulum.scale.setScalar(1 + 0.011 * Math.sin(t * 0.55 + 1));
    this.breathe(1);
  },

  // Moves the nucleus; `amount` runs from 1, in full, to 0, at rest. It must be at rest before the Nucleus
  // level is first drawn, because that level's copy of the envelope does not move.
  breathe(amount) {
    this.nucleus.scale.setScalar(1 + 0.011 * amount * Math.sin(this.time * 0.7));
    this.chromatin.quaternion.setFromAxisAngle(WINDOW_AXIS, 0.135 * amount * Math.sin(this.time * 0.35));
  },

  // Coming in: the camera approaches the membrane, which opens once it has taken over the screen.
  incomingPose(progress) {
    this.entry.visible = progress < 1;
    const opening = clamp((progress - 0.6) / 0.35, 0, 1);
    openEntryMembrane(this.entry, ENTRY_HOLE * opening ** 1.6);
    return { scale: 1, cameraZ: 8 + 4 * (1 - progress) ** 2 };
  },

  // Fades in while the dome of the previous level fills the screen, so no outline is doubled.
  blendWeight: (progress) => THREE.MathUtils.smoothstep(progress, 0.4, 0.58),

  // Going on: the camera closes in on the nucleus and stops short of it.
  outgoingPose(progress) {
    this.entry.visible = false;
    this.breathe(1 - THREE.MathUtils.smoothstep(progress, 0, 0.35));
    return { scale: 1, cameraZ: nucleusCameraZ(progress) };
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.entry = this.mitochondria = this.nucleus = this.chromatin = this.reticulum = null;
  },
};

// ──────────────────────────── Nucleus ─────────────────────────────
// Inside the nucleus, cut through like a section in an electron microscope image. Colour is artistic.
// The view is about 5 μm tall, so one unit is about 0.67 μm.
const SECTION_OUTER = 3.65;       // the cut envelope; the nucleus is about 5 μm across
const SECTION_INNER = 3.47;       // NOT TO SCALE: the two membranes are really about 0.04 μm apart
const SECTION_PORES = 16;
const WALL_PORES = 60;
const FIBRE_COUNT = 96;
const CLUMP_COUNT = 300;
const GRANULE_COUNT = 300;
const NUCLEOLUS = new THREE.Vector3(-0.55, 0.25, 0.2);
const NUCLEOLUS_RADIUS = 0.9;     // about 1.2 μm across

// The cut edge of the envelope: two membranes with a gap at each pore, joined by the pore complex.
function makeSection() {
  const step = (Math.PI * 2) / SECTION_PORES;
  const gap = 0.07;               // radians, about 0.17 μm
  const material = addRimLight(solid(0xd9c6fa), RIM.nucleus);
  const meshes = [SECTION_OUTER, SECTION_INNER].map((radius) => new THREE.InstancedMesh(
    new THREE.TorusGeometry(radius, 0.045, 5, 16, step - gap), material, SECTION_PORES));
  const nubs = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(0.075, 1),
    addRimLight(solid(0xb596e4), RIM.nucleus), SECTION_PORES * 2);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < SECTION_PORES; i++) {
    dummy.position.set(0, 0, 0);
    dummy.rotation.set(0, 0, i * step + gap / 2);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    meshes.forEach((mesh) => mesh.setMatrixAt(i, dummy.matrix));
    for (const side of [0, 1]) {
      const angle = i * step + (side ? gap / 2 : -gap / 2);
      const radius = (SECTION_OUTER + SECTION_INNER) / 2;
      dummy.position.set(Math.cos(angle) * radius, Math.sin(angle) * radius, 0);
      dummy.rotation.set(0, 0, angle);
      dummy.scale.set(1.7, 0.6, 1); // bridges the two membranes
      dummy.updateMatrix();
      nubs.setMatrixAt(i * 2 + side, dummy.matrix);
    }
  }
  return [...meshes, nubs];
}

// The far half of the envelope, seen from inside, with its pores.
function makeFarWall() {
  const wall = new THREE.Mesh(
    new THREE.SphereGeometry(SECTION_OUTER, 48, 24, 0, Math.PI * 2, 0, Math.PI / 2).rotateX(-Math.PI / 2),
    addChromatinDetail(addRimLight(solid(0x4a2f78, { side: THREE.BackSide }), RIM.nucleus), SECTION_OUTER));
  const rings = new THREE.InstancedMesh(new THREE.TorusGeometry(0.09, 0.035, 4, 8),
    addRimLight(solid(0x8d6fc4), RIM.nucleus), WALL_PORES);
  const holes = new THREE.InstancedMesh(new THREE.CircleGeometry(0.065, 8),
    addRimLight(solid(0x1c0f38), RIM.nucleus), WALL_PORES);
  const dummy = new THREE.Object3D();
  const towards = new THREE.Vector3(0, 0, 1);
  const n = new THREE.Vector3();
  for (let i = 0; i < WALL_PORES; i++) {
    const z = -(i + 0.5) / WALL_PORES * 0.92 - 0.06;
    const around = Math.sqrt(1 - z * z);
    n.set(Math.cos(i * 2.4) * around, Math.sin(i * 2.4) * around, z);
    dummy.position.copy(n).multiplyScalar(SECTION_OUTER - 0.03);
    dummy.quaternion.setFromUnitVectors(towards, n.clone().negate());
    dummy.updateMatrix();
    rings.setMatrixAt(i, dummy.matrix);
    holes.setMatrixAt(i, dummy.matrix);
  }
  return [wall, rings, holes];
}

// Chromatin fibres, looser towards the middle. NOT TO SCALE: drawn about five times as thick as the
// 0.01 μm fibre. Four wiggly shapes are repeated at random turns.
function makeFibres() {
  const colour = [0x9f7cd8, 0x8660c0, 0xb493e2, 0x7450ae];
  const dummy = new THREE.Object3D();
  return colour.map((hex, shape) => {
    const points = Array.from({ length: 8 }, (_, i) => new THREE.Vector3(
      -0.7 + i * 0.2 + (seeded(i, 50 + shape) - 0.5) * 0.3,
      (seeded(i, 60 + shape) - 0.5) * 0.5,
      (seeded(i, 70 + shape) - 0.5) * 0.5));
    const count = FIBRE_COUNT / colour.length;
    const mesh = new THREE.InstancedMesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 24, 0.035, 4),
      addRimLight(solid(hex), RIM.nucleus), count);
    for (let i = 0; i < count; i++) {
      const k = i * colour.length + shape;
      // Spread evenly over the disc, kept inside the envelope
      const radius = 2.75 * Math.sqrt((k + 0.5) / FIBRE_COUNT), angle = k * 2.4;
      dummy.position.set(Math.cos(angle) * radius, Math.sin(angle) * radius, -1.5 + 1.4 * seeded(k, 80));
      dummy.rotation.set(seeded(k, 81) * 6.3, seeded(k, 82) * 6.3, seeded(k, 83) * 6.3);
      dummy.scale.setScalar(0.75 + 0.35 * seeded(k, 84));
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    return mesh;
  });
}

// Dense chromatin (heterochromatin) packed against the envelope, as in lymphocytes.
function makeClumps() {
  const geometry = new THREE.IcosahedronGeometry(1, 0);
  const { position, normal } = geometry.attributes;
  for (let i = 0; i < position.count; i++) { // smooth shading: soft clumps, not faceted stones
    normal.setXYZ(i, position.getX(i), position.getY(i), position.getZ(i));
  }
  const mesh = new THREE.InstancedMesh(geometry, addDetail(addRimLight(solid(0x4b2a7c), RIM.nucleus),
    'granules', { space: 'placed', scale: 14, bump: 0.35, rough: 0.12 }), CLUMP_COUNT);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < CLUMP_COUNT; i++) {
    const angle = (i / CLUMP_COUNT) * Math.PI * 2 + (seeded(i, 90) - 0.5) * 0.1;
    // Thicker in some places than others
    const depth = 0.3 + 0.35 * Math.max(0, Math.sin(angle * 5 + 1) + Math.sin(angle * 3));
    const radius = SECTION_INNER - 0.12 - seeded(i, 91) * depth;
    dummy.position.set(Math.cos(angle) * radius, Math.sin(angle) * radius, -0.5 + 0.7 * seeded(i, 92));
    dummy.rotation.set(seeded(i, 93) * 6.3, seeded(i, 94) * 6.3, 0);
    dummy.scale.setScalar(0.08 + 0.12 * seeded(i, 95));
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  return mesh;
}

// The nucleolus, where ribosomes are assembled: a dense lumpy body with a grainy surface.
function makeNucleolus() {
  const lumps = (n) => NUCLEOLUS_RADIUS
    * (1 + 0.09 * Math.sin(n.x * 5 + 1) * Math.sin(n.y * 6) * Math.sin(n.z * 4 + 2) + 0.04 * Math.sin(n.x * 11 + n.y * 9));
  const geometry = new THREE.IcosahedronGeometry(1, 12);
  const { position, normal } = geometry.attributes;
  const n = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    n.fromBufferAttribute(position, i).normalize();
    normal.setXYZ(i, n.x, n.y, n.z); // smooth shading
    n.multiplyScalar(lumps(n));
    position.setXYZ(i, n.x, n.y, n.z);
  }
  const body = new THREE.Mesh(geometry, addDetail(addRimLight(solid(0x5a1e8c, { emissive: 0x1c0630 }), RIM.nucleus),
    'granules', { scale: 12, bump: 0.35, rough: 0.12 }));
  body.position.copy(NUCLEOLUS);
  const granules = new THREE.InstancedMesh(new THREE.OctahedronGeometry(0.055, 0),
    addRimLight(solid(0x9a58c8), RIM.nucleus), GRANULE_COUNT);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < GRANULE_COUNT; i++) {
    const y = 1 - (2 * i + 1) / GRANULE_COUNT, around = Math.sqrt(1 - y * y);
    n.set(Math.cos(i * 2.4) * around, y, Math.sin(i * 2.4) * around);
    dummy.position.copy(n).multiplyScalar(lumps(n)).add(NUCLEOLUS);
    dummy.scale.setScalar(0.6 + 0.9 * seeded(i, 96));
    dummy.updateMatrix();
    granules.setMatrixAt(i, dummy.matrix);
  }
  return [body, granules];
}

// The envelope on the way in: the same sphere as in Cell Interior, with the pore nearest the middle
// widening until it is past the screen. NOT TO SCALE: a real pore does not stretch.
const SHELL_SPOKES = 64;
const SHELL_AXIS = new THREE.Vector3(Math.sqrt(1 - (1 - (0.5 / 165) * 1.3) ** 2), 0, 1 - (0.5 / 165) * 1.3); // pore 0
const SHELL_RIM = [[0, 1.9], [0.008, 1.9], [0.014, 0.45], [0.02, 1.7], [0.032, 1]]; // [angle out, brightness]
const SHELL_STEPS = 26;

function makeShell() {
  const bands = SHELL_RIM.length + SHELL_STEPS;
  const index = [];
  for (let i = 0; i < SHELL_SPOKES; i++) {
    for (let j = 0; j < bands - 1; j++) {
      const a = i * bands + j, b = ((i + 1) % SHELL_SPOKES) * bands + j;
      index.push(a, b + 1, a + 1, a, b, b + 1); // facing outwards
    }
  }
  const geometry = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'color']) {
    geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(SHELL_SPOKES * bands * 3), 3));
  }
  geometry.setIndex(index);
  const mesh = new THREE.Mesh(geometry,
    addChromatinDetail(
      addRimLight(solid(0x7c5cb8, { vertexColors: true, side: THREE.DoubleSide }), RIM.nucleus), NUCLEUS_RADIUS));
  mesh.frustumCulled = false; // it is reshaped as the pore opens
  return mesh;
}

// hole: the opening's angle from the pore's axis. 0 is closed.
function openShell(mesh, hole) {
  const { position, normal, color } = mesh.geometry.attributes;
  const across = new THREE.Vector3(0, 1, 0);
  const side = new THREE.Vector3().crossVectors(across, SHELL_AXIS);
  const n = new THREE.Vector3(), away = new THREE.Vector3();
  const rim = Math.min(1, hole / 0.022);
  const bands = SHELL_RIM.length + SHELL_STEPS;
  for (let i = 0; i < SHELL_SPOKES; i++) {
    const turn = (i / SHELL_SPOKES) * Math.PI * 2;
    for (let j = 0; j < bands; j++) {
      const inRim = j < SHELL_RIM.length;
      const edge = hole + SHELL_RIM[SHELL_RIM.length - 1][0];
      const polar = inRim ? hole + SHELL_RIM[j][0] : edge + (2.5 - edge) * ((j - SHELL_RIM.length + 1) / SHELL_STEPS);
      const bright = inRim ? 1 + (SHELL_RIM[j][1] - 1) * rim : 1;
      n.copy(SHELL_AXIS).multiplyScalar(Math.cos(polar))
        .addScaledVector(across, Math.sin(polar) * Math.cos(turn))
        .addScaledVector(side, Math.sin(polar) * Math.sin(turn));
      // Cut out the same window as Cell Interior: points inside it move to its edge
      const from = n.angleTo(WINDOW_AXIS);
      if (from < WINDOW_ANGLE) {
        away.copy(n).addScaledVector(WINDOW_AXIS, -n.dot(WINDOW_AXIS)).normalize();
        n.copy(WINDOW_AXIS).multiplyScalar(Math.cos(WINDOW_ANGLE)).addScaledVector(away, Math.sin(WINDOW_ANGLE));
      }
      const k = i * bands + j;
      normal.setXYZ(k, n.x, n.y, n.z);
      position.setXYZ(k, n.x * NUCLEUS_RADIUS, n.y * NUCLEUS_RADIUS, n.z * NUCLEUS_RADIUS);
      color.setXYZ(k, bright, bright, bright);
    }
  }
  position.needsUpdate = normal.needsUpdate = color.needsUpdate = true;
}

// Size and height of the section at rest, so that the whole envelope shows above the text at the bottom.
const SECTION_REACH = 3.7;        // outermost point of the envelope, pore complexes included
const TEXT_PIXELS = 84;           // height of the level name, scale and end message in index.html
const EDGE_PIXELS = 8;
function fitSection() {
  const width = window.innerWidth || 1, height = window.innerHeight || 1;
  const unitsPerPixel = (2 * 8 * VIEW_HALF) / height; // at z = 0, seen by the resting camera
  const room = Math.min(height - TEXT_PIXELS - EDGE_PIXELS, width - 2 * EDGE_PIXELS);
  return {
    scale: clamp((room * unitsPerPixel) / (2 * SECTION_REACH), 0.1, 1),
    y: ((TEXT_PIXELS - EDGE_PIXELS) / 2) * unitsPerPixel, // the middle of the space above the text
  };
}

const nucleusLevel = {
  clearColor: 0x23101f,

  setup(root, scene) {
    this.textures = [makeGradientTexture(['#2a1426', '#44223a', '#26111f'])];
    scene.background = this.textures[0];

    const fibres = makeFibres();
    this.clumps = makeClumps();
    this.nucleolus = makeNucleolus();
    this.inside = new THREE.Group();
    this.inside.add(...makeSection(), ...makeFarWall(), ...fibres, this.clumps, ...this.nucleolus);

    // Where each fibre lies at rest, which it drifts about
    const placed = new THREE.Matrix4();
    this.fibreData = fibres.flatMap((mesh, shape) => Array.from({ length: mesh.count }, (_, i) => {
      mesh.getMatrixAt(i, placed);
      const position = new THREE.Vector3(), turn = new THREE.Quaternion(), size = new THREE.Vector3();
      placed.decompose(position, turn, size);
      return { mesh, i, position, turn, size, phase: (i * fibres.length + shape) * 2.4 };
    }));
    this.dummy = new THREE.Object3D();
    this.twist = new THREE.Quaternion();

    // The nucleus seen from outside, shown only on the way in and out
    this.parts = makeNucleusParts();
    this.shell = makeShell(); // the envelope itself, reshaped as the pore opens
    this.outside = new THREE.Group();
    this.outside.add(this.shell, this.parts.inner, ...this.parts.lips, this.parts.chromatin,
      this.parts.rings, this.parts.holes);
    this.outside.visible = false;

    // Where each pore is, so that those in the opening can be taken away
    const matrix = new THREE.Matrix4();
    this.pores = Array.from({ length: this.parts.rings.count }, (_, i) => {
      this.parts.rings.getMatrixAt(i, matrix);
      return { matrix: matrix.clone(), n: new THREE.Vector3().setFromMatrixPosition(matrix).normalize() };
    });
    this.poreCount = this.parts.rings.count;

    const key = new THREE.DirectionalLight(0xffe2c4, 2.4);
    key.position.set(4, 5, 6);
    const fill = new THREE.DirectionalLight(0x9db8ff, 0.8);
    fill.position.set(-6, -2, 3);
    root.add(new THREE.AmbientLight(0xff6a6a, 0.8), key, fill, this.inside, this.outside);
    this.time = 0;
  },

  update(delta) {
    this.time += delta;
    const t = this.time;
    this.inside.rotation.z = 0.016 * Math.sin(t * 0.3);

    // Fibres drift, and twist about their own length
    const along = new THREE.Vector3(1, 0, 0);
    for (const { mesh, i, position, turn, size, phase } of this.fibreData) {
      this.dummy.position.set(position.x + 0.07 * Math.sin(t * 0.45 + phase),
        position.y + 0.07 * Math.sin(t * 0.37 + phase * 1.7), position.z);
      this.dummy.quaternion.copy(turn).multiply(this.twist.setFromAxisAngle(along, 0.16 * Math.sin(t * 0.5 + phase)));
      this.dummy.scale.copy(size);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(i, this.dummy.matrix);
      mesh.instanceMatrix.needsUpdate = true;
    }

    // Moved only as a whole: the grain on each clump is tied to its place, and would slide if it moved alone
    this.clumps.scale.setScalar(1 + 0.008 * Math.sin(t * 0.6));

    const swell = 1 + 0.027 * Math.sin(t * 0.8);
    const [body, granules] = this.nucleolus;
    body.scale.setScalar(swell);
    granules.scale.setScalar(swell);
    granules.position.copy(NUCLEOLUS).multiplyScalar(1 - swell); // keeps them centred on the body
  },

  // Coming in: the camera stays put and the nucleus comes to it, matching what Cell Interior shows.
  // Once the envelope fills the screen, one pore widens and the inside appears through it.
  incomingPose(progress) {
    const { rings, holes, inner, lips, chromatin } = this.parts;
    const covered = progress >= 0.64; // the envelope now hides everything behind it
    this.outside.visible = progress < 0.995;
    this.outside.position.z = 8 - nucleusCameraZ(progress);
    this.inside.visible = covered;
    const fit = fitSection();
    const settle = THREE.MathUtils.smoothstep(progress, 0.68, 1);
    this.inside.scale.setScalar(fit.scale * (0.8 + 0.2 * settle));
    this.inside.position.y = fit.y * settle;
    for (const part of [inner, chromatin, ...lips]) part.visible = !covered;

    const opening = clamp((progress - 0.68) / 0.3, 0, 1);
    // It starts at the size of the pore it replaces
    const hole = opening > 0 ? 0.022 + 0.68 * opening ** 1.7 : 0;
    openShell(this.shell, hole);
    const gone = new THREE.Matrix4().makeScale(0, 0, 0);
    this.pores.forEach((pore, i) => {
      const taken = opening > 0 && pore.n.angleTo(SHELL_AXIS) < hole + 0.07;
      rings.setMatrixAt(i, taken ? gone : pore.matrix);
      holes.setMatrixAt(i, taken ? gone : pore.matrix);
    });
    rings.instanceMatrix.needsUpdate = holes.instanceMatrix.needsUpdate = true;
    // Once covered, only the pores near the middle of the view are still on screen
    rings.count = holes.count = covered ? 30 : this.poreCount;
    return { scale: 1, cameraZ: 8 };
  },

  blendWeight: (progress) => THREE.MathUtils.smoothstep(progress, 0.4, 0.58),

  // At rest. This is the last level, so there is no dive onwards.
  outgoingPose() {
    this.outside.visible = false;
    this.inside.visible = true;
    const fit = fitSection();
    this.inside.scale.setScalar(fit.scale);
    this.inside.position.y = fit.y;
    return { scale: 1, cameraZ: 8 };
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.inside = this.outside = this.shell = this.parts = this.pores = null;
    this.clumps = this.nucleolus = this.fibreData = null;
  },
};

// Vertical colour gradient, top to bottom, for scene backgrounds.
function makeGradientTexture(colors) {
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 256;
  const context = canvas.getContext('2d');
  const gradient = context.createLinearGradient(0, 0, 0, 256);
  colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
  context.fillStyle = gradient;
  context.fillRect(0, 0, 4, 256);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// ─────────────────────── Basement membrane ───────────────────────
// The thin sheet under the basal cells, and the way from the Epidermis into the Dermis. It is hidden at
// rest, fades in as the zoom starts, fills the screen and opens. NOT TO SCALE: a real one is about 0.1 μm
// thick, far too thin to see here.
const MEMBRANE_SPOT = { x: -0.15, y: -2.3 }; // under the gap between two basal cells
const MEMBRANE_HALF = 0.05;                  // half its thickness
const MEMBRANE_GROWTH = 100;                 // magnification at which it is past the top and bottom of the screen
const MEMBRANE_FULL = 0.55;                  // zoom progress at which that is reached

const membraneScale = (progress) => Math.pow(MEMBRANE_GROWTH, Math.min(progress / MEMBRANE_FULL, 1));

// Drawn by a shader rather than a texture, so it stays sharp at any magnification. Unlit and painted over
// everything, so that both levels draw exactly the same picture. `hole` is a radius in the mesh's own units.
function makeBasementMembrane() {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      opacity: { value: 0 },
      hole: { value: 0 },
      base: { value: new THREE.Color(0xa45a66) },
      light: { value: new THREE.Color(0xdca29c) },
      dark: { value: new THREE.Color(0x66303e) },
      thickness: { value: MEMBRANE_HALF },
    },
    vertexShader: /* glsl */`
      varying vec2 p;
      void main() {
        p = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */`
      uniform float opacity, hole, thickness;
      uniform vec3 base, light, dark;
      varying vec2 p;

      float random(vec2 cell) { return fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 q) {
        vec2 i = floor(q), f = fract(q);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(random(i), random(i + vec2(1, 0)), f.x),
                   mix(random(i + vec2(0, 1)), random(i + vec2(1, 1)), f.x), f.y);
      }
      // A net of fine fibres, faded out where it would be too small to draw cleanly
      float fibres(vec2 q, float detail) {
        float ridge = 1.0 - abs(2.0 * noise(q) - 1.0);
        return (smoothstep(0.7, 0.98, ridge) - 0.25) * clamp(1.5 - detail * 3.0, 0.0, 1.0);
      }

      void main() {
        float wave = 0.02 * sin(p.x * 2.3) + 0.008 * (sin(p.x * 11.0 + 1.0) - sin(1.0));
        float across = (p.y - wave) / thickness;          // -1 to 1 across the sheet
        float soft = fwidth(across);
        float inside = 1.0 - smoothstep(1.0 - soft, 1.0 + soft, abs(across));

        float angle = atan(p.y, p.x);
        float ragged = 1.0 + 0.09 * sin(angle * 3.0 + 1.0) + 0.05 * sin(angle * 7.0);
        float radius = hole * ragged;
        float edge = max(length(fwidth(p)), 1e-6);
        float opened = hole > 0.0 ? smoothstep(radius - edge, radius + edge, length(p)) : 1.0;

        float detail = length(fwidth(p));
        float coarse = fibres(p * 55.0, detail * 55.0) + fibres(p.yx * 63.0 + 19.0, detail * 63.0);
        float fine = fibres(p * 170.0 + 7.0, detail * 170.0) + fibres(p.yx * 190.0 + 3.0, detail * 190.0);
        float mottle = noise(p * 26.0) - 0.5;
        vec3 color = mix(base, light, clamp(coarse * 0.55 + fine * 0.3, 0.0, 1.0));
        color = mix(color, dark, clamp(-mottle * 0.8 - coarse * 0.35, 0.0, 1.0));
        color = mix(color, dark, smoothstep(0.65, 1.0, abs(across)) * 0.55);  // denser faces
        if (hole > 0.0) color = mix(color, dark, 1.0 - smoothstep(radius, radius * 1.3 + edge, length(p)));

        gl_FragColor = vec4(color, opacity * inside * opened);
        #include <colorspace_fragment>
      }`,
    transparent: true, depthTest: false, depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(30, 4 * MEMBRANE_HALF), material);
  mesh.renderOrder = 10;
  mesh.frustumCulled = false;
  return mesh;
}

// ───────────────────────────── Epidermis ──────────────────────────
// Side view of the layers: flat dead cells on top, plump living basal cells at the bottom.
// rx/ry are cell half-width and half-height; only living cells have a nucleus.
const EPIDERMIS_ROWS = [
  { y: 2.35, rx: 0.85, ry: 0.13, tilt: 0.1, color: 0xf1e0c8, nucleus: false },
  { y: 1.75, rx: 0.70, ry: 0.27, tilt: 0.07, color: 0xecc6ac, nucleus: true },
  { y: 0.90, rx: 0.56, ry: 0.42, tilt: 0.05, color: 0xe4a594, nucleus: true },
  { y: -0.15, rx: 0.50, ry: 0.52, tilt: 0.04, color: 0xdc8580, nucleus: true },
  { y: -1.45, rx: 0.38, ry: 0.70, tilt: 0.03, color: 0xd25a68, nucleus: true },
];
const HALF_WIDTH = 10; // wide enough for an ultrawide window
const FLAKE_COUNT = 40;

const epidermisLevel = {
  clearColor: 0x2a120d,

  setup(root, scene) {
    this.textures = [makeGradientTexture(['#1c0d0b', '#3a150f', '#a8481f'])];
    scene.background = this.textures[0];

    const cells = [];
    EPIDERMIS_ROWS.forEach((row, index) => {
      const spacing = row.rx * 1.92;
      for (let x = -HALF_WIDTH + (index % 2) * row.rx; x <= HALF_WIDTH; x += spacing) {
        cells.push({ row, x: x + randSpread(0.06), y: row.y + randSpread(0.08), size: rand(0.92, 1.08) });
      }
    });
    const living = cells.filter((cell) => cell.row.nucleus);

    const body = new THREE.InstancedMesh(
      new THREE.SphereGeometry(1, 16, 10),
      addDetail(addRimLight(new THREE.MeshStandardMaterial({ roughness: 0.65 }), RIM.epidermis),
        'mosaic', { space: 'placed', scale: 6, bump: 0.2, rough: 0.25 }),
      cells.length
    );
    const nuclei = new THREE.InstancedMesh(
      new THREE.SphereGeometry(1, 8, 6),
      addRimLight(new THREE.MeshStandardMaterial({ color: 0x7a3a62, roughness: 0.6 }), RIM.nucleus),
      living.length
    );
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    cells.forEach(({ row, x, y, size }, i) => {
      dummy.position.set(x, y, 0);
      dummy.rotation.set(0, 0, randSpread(row.tilt * 2));
      dummy.scale.set(row.rx * size, row.ry * size, 0.45);
      dummy.updateMatrix();
      body.setMatrixAt(i, dummy.matrix);
      body.setColorAt(i, color.setHex(row.color).offsetHSL(0, 0, randSpread(0.05)));
    });
    // The basal cells beside the way down are seen very close, so they get a much rounder copy
    const close = cells.map((cell, i) => i).filter((i) => cells[i].row === EPIDERMIS_ROWS.at(-1)
      && Math.abs(cells[i].x - MEMBRANE_SPOT.x) < 1.5);
    const rounded = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 48, 28), body.material, close.length);
    const matrix = new THREE.Matrix4(), hidden = new THREE.Matrix4().makeScale(0, 0, 0);
    close.forEach((i, k) => {
      body.getMatrixAt(i, matrix);
      rounded.setMatrixAt(k, matrix);
      body.getColorAt(i, color);
      rounded.setColorAt(k, color);
      body.setMatrixAt(i, hidden);
    });
    living.forEach(({ row, x, y }, i) => {
      const radius = Math.min(row.rx, row.ry) * 0.42;
      dummy.position.set(x, y, 0.42);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(radius * 1.15, radius, radius * 0.5);
      dummy.updateMatrix();
      nuclei.setMatrixAt(i, dummy.matrix);
    });

    // Loose flakes drifting down past the cells
    this.flakes = new THREE.InstancedMesh(
      new THREE.IcosahedronGeometry(0.045, 0),
      new THREE.MeshBasicMaterial({ color: 0xfff0dc, transparent: true, opacity: 0.6, depthWrite: false }),
      FLAKE_COUNT
    );
    this.flakeData = Array.from({ length: FLAKE_COUNT }, () => ({
      x: rand(-7, 7), y: rand(-2.4, 3.2), speed: rand(0.12, 0.3), phase: rand(0, Math.PI * 2),
    }));

    const key = new THREE.DirectionalLight(0xfff0e6, 1.3);
    key.position.set(2, 3, 5);
    const back = new THREE.DirectionalLight(0xff8a3c, 2.4); // warm light from below and behind
    back.position.set(0, -5, -1);
    root.add(new THREE.AmbientLight(0xffe0d6, 0.75), key, back, body, rounded, nuclei, this.flakes);

    this.membrane = makeBasementMembrane();
    scene.add(this.membrane); // placed by outgoingPose, so that it matches the Dermis level's copy

    this.passage = makeTargetCell(this.textures); // the cell from the Skin level, not yet opened
    this.passage.position.z = SKIN_Z;
    this.passage.renderOrder = 10;
    scene.add(this.passage); // not in the group that the zoom scales

    this.dummy = dummy;
    this.time = 0;
    this.update(0);
  },

  // Coming in: the cell takes over the screen, then opens in the middle and we pass through.
  incomingPose(progress) {
    const size = TARGET_RADIUS * cellScale(progress);
    const halfHeight = VIEW_HALF_HEIGHT; // of the view, at the depth of the cell
    const corner = halfHeight * Math.hypot(1, window.innerWidth / window.innerHeight);
    const opening = clamp((progress - 0.62) / 0.33, 0, 1);
    this.passage.visible = opening < 1;
    this.passage.scale.setScalar(size);
    openCell(this.passage, (1.15 * corner * opening ** 1.6) / size);
    return { scale: 0.75 + 0.25 * THREE.MathUtils.smoothstep(progress, 0.6, 1), cameraZ: 8 };
  },

  // Fades in while the cell is filling the screen, drawn the same size in both levels.
  blendWeight: (progress) => THREE.MathUtils.smoothstep(progress, CELL_FULL - 0.09, CELL_FULL + 0.04),

  // Going on: down between the basal cells to the membrane, which grows until it fills the screen.
  outgoingPose(progress) {
    const scale = membraneScale(progress);
    const left = 1 - THREE.MathUtils.smoothstep(progress, 0, 0.35); // share of its offset from the middle
    const { x, y } = MEMBRANE_SPOT;
    const shown = THREE.MathUtils.smoothstep(progress, 0.02, 0.22);
    this.membrane.visible = shown > 0;
    this.membrane.material.uniforms.opacity.value = shown;
    this.membrane.scale.setScalar(scale);
    this.membrane.position.set(x * left, y * left, 0);
    // Gone early, before they would loom as large white shapes
    this.flakes.material.opacity = 0.6 * (1 - THREE.MathUtils.smoothstep(progress, 0.01, 0.09));
    return { scale, cameraZ: 8, position: [x * (left - scale), y * (left - scale), 0] };
  },

  update(delta) {
    this.passage.visible = false; // only incomingPose, which runs after this, shows it
    this.membrane.visible = false; // likewise outgoingPose
    this.time += delta;
    this.dummy.scale.setScalar(1);
    this.flakeData.forEach((flake, i) => {
      flake.y -= flake.speed * delta;
      if (flake.y < -2.4) flake.y = 3.2;
      this.dummy.position.set(flake.x + Math.sin(this.time * 0.8 + flake.phase) * 0.12, flake.y, 0.7);
      this.dummy.rotation.set(this.time * flake.speed * 3, flake.phase, 0);
      this.dummy.updateMatrix();
      this.flakes.setMatrixAt(i, this.dummy.matrix);
    });
    this.flakes.instanceMatrix.needsUpdate = true;
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.passage.geometry.dispose(); // it sits outside root
    this.passage.material.dispose();
    this.membrane.geometry.dispose();
    this.membrane.material.dispose();
    this.textures = this.flakes = this.flakeData = this.passage = this.membrane = null;
  },
};

// ───────────────────────── Vessel lining ─────────────────────────
// The way from the Dermis into the Blood Vessel: the zoom closes on the side of the small vessel, its lining
// cells fade in until they fill the screen, and they open onto the blood. Filling the screen also hides the
// turn from a vessel running down the view to one running across it. NOT TO SCALE: the Dermis strand is
// drawn as a capillary, but the vessel inside is venule-sized.
const LINING_HALF = 0.34;          // the radius of the Dermis strand
const LINING_X = -2.2;             // where that strand crosses the middle height
const LINING_FRONT = 0.37;         // depth of the side facing the camera there
const LINING_GROWTH = 40;          // magnification at which the wall is well past the edges of the screen
const LINING_FULL = 0.55;          // zoom progress at which that is reached

const liningScale = (progress) => Math.pow(LINING_GROWTH, Math.min(progress / LINING_FULL, 1));
// The decal sits 8 units from the camera, a little further off than the vessel wall it covers
const liningSize = (progress) => liningScale(progress) * (8 / (8 - LINING_FRONT));

// A decal along the strand: flat lining cells, each with a nucleus, long in the direction of flow. Drawn by
// a shader so that it stays sharp, unlit so that both levels draw exactly the same picture.
function makeVesselLining() {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      opacity: { value: 0 },
      hole: { value: 0 },
      base: { value: new THREE.Color(0x9c151c) },
      seam: { value: new THREE.Color(0xd4655c) },
      deep: { value: new THREE.Color(0x620a14) },
      radius: { value: LINING_HALF },
      depth: { value: 8 - LINING_FRONT }, // camera to the zoom point, in the strand's own units
      shift: { value: 0 },                // how far the zoom point still is from the middle
      bend: { value: 0 },                 // 1 while the whole strand is in view, 0 once the wall fills it
    },
    // The strand bends towards and away from the camera, so the decal is given the same perspective
    vertexShader: /* glsl */`
      uniform float depth, shift, bend;
      varying vec2 p;
      void main() {
        p = position.xy;
        float nearer = 0.3 * sin(p.y * 1.7) * bend;
        float k = depth / max(depth - nearer, 0.4 * depth);
        vec2 moved = vec2((shift + p.x) * k - shift, p.y * k);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(moved, 0.0, 1.0);
      }`,
    fragmentShader: /* glsl */`
      uniform float opacity, hole, radius, depth, bend;
      uniform vec3 base, seam, deep;
      varying vec2 p;

      vec2 random2(vec2 cell) {
        return fract(sin(vec2(dot(cell, vec2(127.1, 311.7)), dot(cell, vec2(269.5, 183.3)))) * 43758.5453);
      }

      void main() {
        float across = p.x - 0.4 * sin(p.y * 1.1);       // distance from the strand's centre line
        vec2 q = vec2(across * 22.0, p.y * 10.0);        // one unit per cell
        q += 0.12 * vec2(sin(q.y * 2.3), sin(q.x * 2.9)); // wavy cell borders
        vec2 i = floor(q), f = fract(q);
        float first = 9.0, second = 9.0;
        vec2 toSeed = vec2(0.0);
        for (int y = -1; y <= 1; y++) {
          for (int x = -1; x <= 1; x++) {
            vec2 step = vec2(float(x), float(y));
            vec2 offset = step + 0.15 + 0.7 * random2(i + step) - f;
            float distance = length(offset);
            if (distance < first) { second = first; first = distance; toSeed = offset; }
            else if (distance < second) second = distance;
          }
        }
        float soft = max(fwidth(q.x), fwidth(q.y));
        float fine = clamp(1.6 - soft * 3.0, 0.0, 1.0);  // no detail where it is too small to draw cleanly
        float border = (1.0 - smoothstep(0.05, 0.11 + soft, second - first)) * fine;
        float nucleus = (1.0 - smoothstep(0.2 - soft, 0.24 + soft, length(toSeed * vec2(1.35, 0.85)))) * fine;
        vec2 cell = floor(q + toSeed);
        vec3 color = base * (0.86 + 0.28 * random2(cell).x * fine);
        color = mix(color, deep, nucleus * 0.85);
        color = mix(color, seam, border * 0.75);

        float edge = max(length(fwidth(p)), 1e-6);
        // A round strand looks narrower than its front face would, seen from close by
        float outline = radius * mix(1.0, depth / (depth + radius), bend);
        float inside = 1.0 - smoothstep(outline * 0.75, outline * 0.98, abs(across));
        // Only near the zoom point: further along, depth differs and the decal would drift off the strand
        inside *= 1.0 - smoothstep(1.2, 2.4, abs(p.y));
        float angle = atan(p.y, p.x);
        float ragged = 1.0 + 0.09 * sin(angle * 3.0 + 1.0) + 0.05 * sin(angle * 7.0);
        float open = hole * ragged;
        float opened = hole > 0.0 ? smoothstep(open - edge, open + edge, length(p)) : 1.0;
        if (hole > 0.0) color = mix(color, deep, 1.0 - smoothstep(open, open * 1.3 + edge, length(p)));

        gl_FragColor = vec4(color, opacity * inside * opened);
        #include <colorspace_fragment>
      }`,
    transparent: true, depthTest: false, depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 12, 4, 480), material);
  mesh.renderOrder = 10;
  mesh.frustumCulled = false;
  return mesh;
}

// ─────────────────────────────── Dermis ───────────────────────────
// A loose weave of collagen, with a capillary and a nerve fibre running down through it.
const COLLAGEN_COUNT = 30;

// A wavy path along y that passes through the origin, so a tube on it stays centred on its mesh.
function wavyCurve(swayX, rateX, swayZ, rateZ) {
  const points = [];
  for (let y = -6; y <= 6; y += 0.5) {
    points.push(new THREE.Vector3(Math.sin(y * rateX) * swayX, y, Math.sin(y * rateZ) * swayZ));
  }
  return new THREE.CatmullRomCurve3(points);
}

function makeStrand(x, curve, radius, material) {
  const mesh = new THREE.Mesh(new THREE.TubeGeometry(curve, 100, radius, 12), material);
  mesh.position.x = x;
  return mesh;
}

const dermisLevel = {
  clearColor: 0x2a1418,

  setup(root, scene) {
    this.textures = [makeGradientTexture(['#24101a', '#3c1c22', '#2a1012'])];
    scene.background = this.textures[0];
    scene.fog = new THREE.Fog(0x2a1418, 8, 15);

    const fibre = [];
    for (let x = -12; x <= 12; x += 1) {
      fibre.push(new THREE.Vector3(x, Math.sin(x * 0.9) * 0.35, Math.cos(x * 0.7) * 0.2));
    }
    this.collagen = new THREE.InstancedMesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(fibre), 96, 0.11, 6),
      addDetail(addRimLight(new THREE.MeshStandardMaterial({ color: 0xeaddc0, roughness: 0.75 }), RIM.dermis),
        'strands', { scale: [1.2, 18, 18], bump: 0.45, rough: 0.12 }), // long along the fibre, fine across it
      COLLAGEN_COUNT
    );
    // Two crossing families, spread evenly up the view and kept behind the capillary and nerve
    this.fibreData = Array.from({ length: COLLAGEN_COUNT }, (_, i) => ({
      x: randSpread(3),
      y: -4.5 + (i / (COLLAGEN_COUNT - 1)) * 9 + randSpread(0.6),
      z: rand(-3.8, -0.9),
      angle: (i % 2 ? 0.45 : -0.38) + randSpread(0.25),
      roll: rand(0, Math.PI * 2),
      thickness: rand(0.7, 1.3),
      phase: rand(0, Math.PI * 2),
    }));

    const capillary = makeStrand(-2.2, wavyCurve(0.4, 1.1, 0.3, 1.7), 0.34,
      addRimLight(new THREE.MeshStandardMaterial({ color: 0xc01c24, roughness: 0.35 }), RIM.dermis));
    const nerve = makeStrand(2.2, wavyCurve(0.25, 1.6, 0.2, 2.3), 0.12,
      addRimLight(new THREE.MeshStandardMaterial({
        color: 0xc8dc40, roughness: 0.5, emissive: 0x8a9c18, emissiveIntensity: 0.35,
      }), RIM.dermis));
    this.lining = makeVesselLining();
    scene.add(this.lining); // placed by outgoingPose, so that it matches the Blood Vessel level's copy

    const key = new THREE.DirectionalLight(0xfff0e0, 1.8);
    key.position.set(-3, 4, 5);
    const rim = new THREE.DirectionalLight(0xff8a70, 0.8);
    rim.position.set(5, -2, 1);
    root.add(new THREE.AmbientLight(0xffd8d0, 0.7), key, rim, this.collagen, capillary, nerve);

    this.membrane = makeBasementMembrane(); // the sheet from the Epidermis level, not yet opened
    scene.add(this.membrane); // not in the group that the zoom scales

    this.dummy = new THREE.Object3D();
    this.time = 0;
    this.update(0);
  },

  // Coming in: the membrane takes over the screen, then opens in the middle and we pass through.
  incomingPose(progress) {
    const scale = membraneScale(progress);
    const corner = 8 * Math.tan(THREE.MathUtils.degToRad(25)) * Math.hypot(1, window.innerWidth / window.innerHeight);
    const opening = clamp((progress - 0.62) / 0.33, 0, 1);
    const { uniforms } = this.membrane.material;
    uniforms.opacity.value = 1;
    uniforms.hole.value = (1.15 * corner * opening ** 1.6) / scale;
    this.membrane.visible = opening < 1;
    this.membrane.scale.setScalar(scale);
    return { scale: 0.75 + 0.25 * THREE.MathUtils.smoothstep(progress, 0.6, 1), cameraZ: 8 };
  },

  // Fades in while the membrane is filling the screen, drawn the same size in both levels.
  blendWeight: (progress) => THREE.MathUtils.smoothstep(progress, MEMBRANE_FULL - 0.09, MEMBRANE_FULL + 0.04),

  // Going on: the camera closes on the side of the vessel, and its lining cells appear.
  outgoingPose(progress) {
    const scale = liningScale(progress);
    const left = 1 - THREE.MathUtils.smoothstep(progress, 0, 0.35); // share of its offset from the middle
    const cameraZ = LINING_FRONT + (8 - LINING_FRONT) / scale;
    const shown = THREE.MathUtils.smoothstep(progress, 0.12, 0.45);
    this.lining.visible = shown > 0;
    const { uniforms } = this.lining.material;
    uniforms.opacity.value = shown;
    uniforms.depth.value = (8 - LINING_FRONT) / scale;
    uniforms.shift.value = LINING_X * left;
    uniforms.bend.value = 1 - THREE.MathUtils.smoothstep(progress, 0.3, 0.45);
    this.lining.scale.setScalar(liningSize(progress));
    this.lining.position.set(LINING_X * left * liningSize(progress), 0, cameraZ - 8);
    return { scale: 1, cameraZ, position: [-LINING_X * (1 - left), 0, 0] };
  },

  update(delta) {
    this.lining.visible = false; // only outgoingPose, which runs after this, shows it
    this.membrane.visible = false; // only incomingPose, which runs after this, shows it
    this.time += delta;
    this.fibreData.forEach((f, i) => {
      const sway = Math.sin(this.time * 0.5 + f.phase);
      this.dummy.position.set(f.x, f.y + sway * 0.05, f.z);
      this.dummy.rotation.set(f.roll, 0, f.angle + sway * 0.015, 'ZYX'); // roll about the fibre first
      this.dummy.scale.set(1, f.thickness, f.thickness);
      this.dummy.updateMatrix();
      this.collagen.setMatrixAt(i, this.dummy.matrix);
    });
    this.collagen.instanceMatrix.needsUpdate = true;
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.membrane.geometry.dispose(); // it sits outside root
    this.membrane.material.dispose();
    this.lining.geometry.dispose();
    this.lining.material.dispose();
    this.textures = this.collagen = this.fibreData = this.membrane = this.lining = null;
  },
};

// ──────────────────────────── Placeholders ────────────────────────
// Stand-ins until each real scene is built: a ring of small shapes in the level's colour, and either
// one central shape or several side by side. The first of those is the one the zoom heads into.
const RING_COUNT = 24;

function placeholder({ background, color, shapes }) {
  return {
    clearColor: background,

    setup(root) {
      this.textures = [];
      const material = (hex) => new THREE.MeshStandardMaterial({ color: hex, roughness: 0.6 });
      const key = new THREE.DirectionalLight(0xffffff, 2);
      key.position.set(3, 4, 5);
      root.add(new THREE.AmbientLight(0xffffff, 0.8), key);

      this.ring = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(0.25, 0), material(color), RING_COUNT);
      const dummy = new THREE.Object3D();
      for (let i = 0; i < RING_COUNT; i++) {
        const angle = (i / RING_COUNT) * Math.PI * 2;
        dummy.position.set(Math.cos(angle) * 5, Math.sin(angle) * 3, -1);
        dummy.rotation.set(angle, angle * 2, 0);
        dummy.updateMatrix();
        this.ring.setMatrixAt(i, dummy.matrix);
      }
      root.add(this.ring);

      const list = shapes ?? [{ geometry: () => new THREE.TorusKnotGeometry(0.9, 0.3, 96, 12), color }];
      this.shapes = list.map((shape, i) => {
        const mesh = new THREE.Mesh(shape.geometry(), material(shape.color));
        mesh.position.x = (i - (list.length - 1) / 2) * 4.4;
        root.add(mesh);
        return mesh;
      });
      this.focusObject = this.shapes[0];
    },

    update(delta) {
      this.ring.rotation.z += delta * 0.05;
      for (const mesh of this.shapes) mesh.rotation.y += delta * 0.4;
    },

    teardown(root) {
      disposeLevel(root, this.textures);
    },
  };
}

// ───────────────────────────── Level tree ─────────────────────────
// createScene() builds a fresh, independent copy of a level; dispose() frees everything it made.
function defineLevel(behaviour, { id, name, scaleLabel, child = null }) {
  return {
    id, name, scaleLabel, child,
    createScene() {
      const instance = Object.create(behaviour); // per-scene state lands here, not on the shared object
      const scene = new THREE.Scene();
      const root = new THREE.Group(); // geometry and lights: the dive scales this
      scene.add(root);
      instance.setup(root, scene);
      return {
        scene,
        root,
        camera: new THREE.PerspectiveCamera(50, 1, 0.1, 100),
        clearColor: behaviour.clearColor,
        focusObject: instance.focusObject ?? null,
        // Optional: a level may set its own camera path or cross-fade (see SceneManager)
        incomingPose: instance.incomingPose?.bind(instance),
        outgoingPose: instance.outgoingPose?.bind(instance),
        blendWeight: instance.blendWeight?.bind(instance),
        update: (delta) => instance.update(delta),
        dispose: () => instance.teardown(root),
      };
    },
  };
}

// One path, from the first entry down through each level's child. The levels at the end are not on it.
export const LEVELS = [
  defineLevel(skinLevel, {
    id: 'skin', name: 'Skin Surface', scaleLabel: '~5 mm', child: 'epidermis',
  }),
  defineLevel(epidermisLevel, {
    id: 'epidermis', name: 'Epidermis', scaleLabel: '~0.5 mm', child: 'dermis',
  }),
  defineLevel(dermisLevel, {
    id: 'dermis', name: 'Dermis', scaleLabel: '~100 μm', child: 'vessel',
  }),
  defineLevel(bloodLevel, {
    id: 'vessel', name: 'Blood Vessel', scaleLabel: '~50 μm', child: 'wbc-surface',
  }),
  defineLevel(wbcSurfaceLevel, {
    id: 'wbc-surface', name: 'White Blood Cell Surface', scaleLabel: '~10 μm', child: 'cell-interior',
  }),
  defineLevel(cellInteriorLevel, {
    id: 'cell-interior', name: 'Cell Interior', scaleLabel: '~8 μm', child: 'nucleus',
  }),
  defineLevel(nucleusLevel, {
    id: 'nucleus', name: 'Nucleus', scaleLabel: '~5 μm',
  }),

  // Off the path for now
  defineLevel(placeholder({ background: 0x14200c, color: 0xc8d848 }), {
    id: 'nerve', name: 'Nerve Fiber', scaleLabel: '~20 μm', child: 'synapse',
  }),
  defineLevel(placeholder({ background: 0x0c1c24, color: 0x6fd0e0 }), {
    id: 'synapse', name: 'Synapse', scaleLabel: '~1 μm',
  }),
  defineLevel(placeholder({ background: 0x2a1408, color: 0xd07838 }), {
    id: 'mitochondria', name: 'Mitochondrion', scaleLabel: '~1 μm',
  }),
];

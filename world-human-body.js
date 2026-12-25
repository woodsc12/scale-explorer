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
    new THREE.MeshStandardMaterial({ color: 0xa9785a, roughness: 0.6 }),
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

// ───────────────────────────── Levels ─────────────────────────────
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
    return new THREE.MeshPhysicalMaterial({
      color: 0xffffff, // the map carries the skin tones
      map,
      bumpMap,
      bumpScale: 0.03,
      roughness: 0.8,
      emissive: 0xffffff,
      emissiveMap,
      emissiveIntensity: 0.16,
    });
  },

  setup(root) {
    this.textures = [];
    this.overlay = null;
    this.needsDetail = !skinReady;
    const surface = new THREE.Mesh(
      makeSkinGeometry(),
      skinReady ? this.makeDetailMaterial() : new THREE.MeshPhysicalMaterial({
        color: 0xdfa58f, // average of the two skin tones
        roughness: 0.8,
        emissive: 0xb0401f,
        emissiveIntensity: 0.16,
      })
    );
    this.surface = surface;
    surface.position.z = SKIN_Z;

    // Soft warmth, suggesting light scattered back through the skin
    const warm = new THREE.PointLight(0xff9a60, 8.4);
    warm.position.set(-2.5, -2, 2.5); // far enough back to spread softly
    const key = new THREE.DirectionalLight(0xfff2e8, 1.6);
    key.position.set(3, 4, 5);
    const lights = [new THREE.AmbientLight(0xffe0d4, 0.9), key, warm];

    root.add(surface, ...makeSkinDetails(this.textures), ...lights);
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
    this.textures = this.surface = this.overlay = null;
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
  const material = new THREE.MeshStandardMaterial({
    map, bumpMap: map, bumpScale: 0.04, roughness: 0.75, side: THREE.BackSide,
  });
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
    new THREE.MeshStandardMaterial({ color: 0xa04a4e, vertexColors: true, roughness: 0.8 }));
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

    const lanes = makeLanes();
    this.cells = new THREE.InstancedMesh(
      makeRedCellGeometry(RED_RADIUS, 12, 28),
      new THREE.MeshStandardMaterial({
        color: 0xcc2222, roughness: 0.4, metalness: 0.0, transparent: true, opacity: 0.85,
      }),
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
      new THREE.MeshStandardMaterial({ color: 0xf0d9a8, roughness: 0.6 }),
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
      new THREE.MeshPhysicalMaterial({ color: 0xeeeedd, vertexColors: true, roughness: 0.7 })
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
    this.update(0);
  },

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
    this.flow(this.cells, this.cellData, delta);
    this.flow(this.platelets, this.plateletData, delta);
    // The wall slides left and the white cell turns clockwise at the matching rate: rolling, no skidding
    this.wallMap.offset.y = (this.wallMap.offset.y - (WALL_SLIDE * delta) / WALL_TILE) % 1;
    whiteRoll = (whiteRoll - (WALL_SLIDE * delta) / WHITE_RADIUS) % (Math.PI * 2);
    this.whiteCell.rotation.z = whiteRoll;
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.wallMap = this.cells = this.cellData = this.platelets = this.plateletData = null;
    this.whiteCell = null;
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
    new THREE.MeshStandardMaterial({ color: 0xe6c9d8, roughness: 0.6 }), entries);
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
    const skin = () => new THREE.MeshPhysicalMaterial({ color: 0xeeeedd, vertexColors: true, roughness: 0.7 });
    const ruffleMaterial = skin();
    ruffleMaterial.side = THREE.DoubleSide;
    ruffleMaterial.emissive.setHex(0x4a2c38); // thin sheets let light through: their far side is not dark
    this.cell = new THREE.Group();
    this.cell.position.set(0, DOME_Y, DOME_Z);
    this.cell.add(
      new THREE.Mesh(makeDomeGeometry(folds), skin()),
      new THREE.Mesh(makeRuffleGeometry(folds), ruffleMaterial),
      makeMicrovilli(folds, new THREE.MeshPhysicalMaterial({ color: 0xeeeedd, roughness: 0.7 })),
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
  outgoingPose: (progress) => ({ scale: 1, cameraZ: DOME_FRONT + (8 - DOME_FRONT) * Math.pow(0.28, progress) }),

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.cell = this.cells = this.cellData = null;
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
      new THREE.MeshStandardMaterial({ roughness: 0.65 }),
      cells.length
    );
    const nuclei = new THREE.InstancedMesh(
      new THREE.SphereGeometry(1, 8, 6),
      new THREE.MeshStandardMaterial({ color: 0x7a3a62, roughness: 0.6 }),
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
    root.add(new THREE.AmbientLight(0xffe0d6, 0.75), key, back, body, nuclei, this.flakes);

    this.focusObject = new THREE.Object3D(); // lower edge of the basal layer, where the dermis begins
    this.focusObject.position.set(0, -2.15, 0);

    this.dummy = dummy;
    this.time = 0;
    this.update(0);
  },

  update(delta) {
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
    this.textures = this.flakes = this.flakeData = null;
  },
};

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
      new THREE.MeshStandardMaterial({ color: 0xeaddc0, roughness: 0.75 }),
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
      new THREE.MeshStandardMaterial({ color: 0xc01c24, roughness: 0.35 }));
    const nerve = makeStrand(2.2, wavyCurve(0.25, 1.6, 0.2, 2.3), 0.12,
      new THREE.MeshStandardMaterial({
        color: 0xc8dc40, roughness: 0.5, emissive: 0x8a9c18, emissiveIntensity: 0.35,
      }));
    this.focusObject = capillary; // leads to the blood vessel level

    const key = new THREE.DirectionalLight(0xfff0e0, 1.8);
    key.position.set(-3, 4, 5);
    const rim = new THREE.DirectionalLight(0xff8a70, 0.8);
    rim.position.set(5, -2, 1);
    root.add(new THREE.AmbientLight(0xffd8d0, 0.7), key, rim, this.collagen, capillary, nerve);

    this.dummy = new THREE.Object3D();
    this.time = 0;
    this.update(0);
  },

  update(delta) {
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
    this.textures = this.collagen = this.fibreData = null;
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
  defineLevel(placeholder({
    background: 0x101a2c,
    color: 0x88aacc,
    shapes: [
      { color: 0x6a55c0, geometry: () => new THREE.SphereGeometry(1.2, 32, 24) },
      { color: 0xa84a32, geometry: () => new THREE.CapsuleGeometry(0.55, 1.2, 8, 16) },
    ],
  }), {
    id: 'cell-interior', name: 'Cell Interior', scaleLabel: '~8 μm', child: 'nucleus',
  }),
  defineLevel(placeholder({ background: 0x140c2a, color: 0x8a6ae0 }), {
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

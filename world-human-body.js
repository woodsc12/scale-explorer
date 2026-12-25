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
function makeRedCellGeometry(radius) {
  const C0 = 0.207, C1 = 2.003, C2 = -1.123;
  const steps = 16;
  const top = [];
  for (let i = 0; i <= steps; i++) {
    const r = Math.sin((i / steps) * Math.PI / 2); // denser samples at the steep rim
    const half = 0.5 * Math.sqrt(Math.max(0, 1 - r * r)) * (C0 + C1 * r * r + C2 * r ** 4);
    top.push(new THREE.Vector2(r, half));
  }
  const bottom = top.slice(0, -1).map((p) => new THREE.Vector2(p.x, -p.y));
  const profile = [...bottom, ...top.reverse()]; // bottom centre → rim → top centre
  return new THREE.LatheGeometry(profile, 24).scale(radius, radius, radius);
}

function makeWhiteCellGeometry(radius) {
  // Seam turned away from the camera
  const geometry = new THREE.SphereGeometry(radius, 64, 48).rotateY(-Math.PI / 2);
  const position = geometry.attributes.position;
  const v = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    v.fromBufferAttribute(position, i);
    const bumps = Math.sin(v.x * 9) * Math.sin(v.y * 8 + 1) * Math.sin(v.z * 10 + 2)
                + 0.5 * Math.sin(v.x * 17 + 3) * Math.sin(v.y * 19) * Math.sin(v.z * 15 + 1);
    v.multiplyScalar(1 + 0.04 * bumps);
    position.setXYZ(i, v.x, v.y, v.z);
  }
  geometry.computeVertexNormals();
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

const BOUNDS = { x: [-7, 7], y: [-4, 4], z: [-6, 2] };
const CELL_COUNT = 18;

const bloodLevel = {
  id: 'vessel',
  name: 'Blood Vessel',
  description: 'Red and white blood cells drifting in a vessel.',
  clearColor: 0x2b0306,

  setup(root, scene) {
    this.textures = [makeBackgroundTexture()];
    scene.background = this.textures[0];
    scene.fog = new THREE.Fog(0x2b0306, 7, 22);

    this.cells = new THREE.InstancedMesh(
      makeRedCellGeometry(0.7),
      new THREE.MeshStandardMaterial({
        color: 0xcc2222, roughness: 0.4, metalness: 0.0, transparent: true, opacity: 0.85,
      }),
      CELL_COUNT
    );
    this.cellData = Array.from({ length: CELL_COUNT }, () => ({
      position: new THREE.Vector3(rand(...BOUNDS.x), rand(...BOUNDS.y), rand(...BOUNDS.z)),
      velocity: new THREE.Vector3(randSpread(0.6), randSpread(0.6), randSpread(0.3)),
      rotation: new THREE.Euler(rand(0, Math.PI * 2), rand(0, Math.PI * 2), rand(0, Math.PI * 2)),
      tumble: new THREE.Vector2(randSpread(0.9), randSpread(0.9)),
      scale: rand(0.8, 1.2),
    }));

    this.whiteCell = new THREE.Mesh(
      makeWhiteCellGeometry(1.1),
      new THREE.MeshPhysicalMaterial({ color: 0xeeeedd, roughness: 0.7 })
    );

    const key = new THREE.DirectionalLight(0xffe2c4, 2.4);
    key.position.set(4, 5, 6);
    const fill = new THREE.DirectionalLight(0x9db8ff, 0.8);
    fill.position.set(-6, -2, 3);
    root.add(new THREE.AmbientLight(0xff6a6a, 0.8), key, fill);

    this.dummy = new THREE.Object3D();
    this.time = 0;
    root.add(this.cells, this.whiteCell);
    this.focusObject = this.whiteCell; // the zoom heads for this cell
    this.update(0);
  },

  update(delta) {
    this.time += delta;
    // Far-to-near order, so the translucent cells blend correctly
    this.cellData.sort((a, b) => a.position.z - b.position.z);
    this.cellData.forEach((cell, i) => {
      cell.position.addScaledVector(cell.velocity, delta);
      for (const axis of ['x', 'y', 'z']) {
        const [min, max] = BOUNDS[axis];
        if (cell.position[axis] < min || cell.position[axis] > max) {
          cell.position[axis] = clamp(cell.position[axis], min, max);
          cell.velocity[axis] *= -1;
        }
      }
      cell.rotation.x += cell.tumble.x * delta;
      cell.rotation.z += cell.tumble.y * delta;
      this.dummy.position.copy(cell.position);
      this.dummy.rotation.copy(cell.rotation);
      this.dummy.scale.setScalar(cell.scale);
      this.dummy.updateMatrix();
      this.cells.setMatrixAt(i, this.dummy.matrix);
    });
    this.cells.instanceMatrix.needsUpdate = true;
    this.whiteCell.position.set(
      2 + Math.sin(this.time * 0.25) * 0.8,
      0.5 + Math.cos(this.time * 0.19) * 0.6,
      0
    );
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.cells = this.cellData = this.whiteCell = null;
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
  defineLevel(placeholder({ background: 0x2a1c22, color: 0xeeeedd }), {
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

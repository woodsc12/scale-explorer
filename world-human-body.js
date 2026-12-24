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
      new THREE.PlaneGeometry(60, 40),
      skinReady ? this.makeDetailMaterial() : new THREE.MeshPhysicalMaterial({
        color: 0xdfa58f, // average of the two skin tones
        roughness: 0.8,
        emissive: 0xb0401f,
        emissiveIntensity: 0.16,
      })
    );
    this.surface = surface;
    surface.position.z = -0.5;

    // Soft warmth, suggesting light scattered back through the skin
    const warm = new THREE.PointLight(0xff9a60, 8.4);
    warm.position.set(-2.5, -2, 2.5); // far enough back to spread softly
    const key = new THREE.DirectionalLight(0xfff2e8, 1.6);
    key.position.set(3, 4, 5);
    const lights = [new THREE.AmbientLight(0xffe0d4, 0.9), key, warm];

    this.particles = new THREE.InstancedMesh(
      new THREE.IcosahedronGeometry(0.14, 0),
      new THREE.MeshStandardMaterial({ color: 0xfff0e0, roughness: 0.6, flatShading: true }),
      5
    );
    this.particleData = Array.from({ length: 5 }, (_, i) => ({
      angle: (i / 5) * Math.PI * 2,
      radius: rand(1.5, 3.2),
      z: rand(0.5, 2.0),
      spin: rand(0.2, 0.6),
    }));
    this.dummy = new THREE.Object3D();
    this.time = 0;
    root.add(surface, this.particles, ...lights);
    this.update(0);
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
    this.time += delta;
    this.particleData.forEach((p, i) => {
      const angle = p.angle + this.time * 0.12;
      this.dummy.position.set(Math.cos(angle) * p.radius * 1.4, Math.sin(angle) * p.radius * 0.8, p.z);
      this.dummy.rotation.set(this.time * p.spin, this.time * p.spin * 0.7, 0);
      this.dummy.updateMatrix();
      this.particles.setMatrixAt(i, this.dummy.matrix);
    });
    this.particles.instanceMatrix.needsUpdate = true;
  },

  teardown(root) {
    disposeLevel(root, this.textures);
    this.textures = this.surface = this.overlay = this.particles = this.particleData = null;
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

// ──────────────────────────── Placeholders ────────────────────────
// Stand-ins until each real scene is built: a ring of small shapes in the level's colour, and either
// one central shape or, at a branch point, one shape per path.
const RING_COUNT = 24;

function placeholder({ background, color, branches }) {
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

      if (branches) {
        this.branchObjects = branches.map((branch, i) => {
          const mesh = new THREE.Mesh(branch.geometry(), material(branch.color));
          mesh.position.x = (i - (branches.length - 1) / 2) * 4.4;
          root.add(mesh);
          return { childId: branch.childId, mesh };
        });
      } else {
        this.centre = new THREE.Mesh(new THREE.TorusKnotGeometry(0.9, 0.3, 96, 12), material(color));
        this.focusObject = this.centre;
        root.add(this.centre);
      }
    },

    update(delta) {
      this.ring.rotation.z += delta * 0.05;
      if (this.centre) this.centre.rotation.y += delta * 0.4;
      for (const { mesh } of this.branchObjects ?? []) mesh.rotation.y += delta * 0.3;
    },

    teardown(root) {
      disposeLevel(root, this.textures);
    },
  };
}

// ───────────────────────────── Level tree ─────────────────────────
// createScene() builds a fresh, independent copy of a level; dispose() frees everything it made.
function defineLevel(behaviour, { id, name, scaleLabel, children = [], defaultChild = children[0] ?? null }) {
  return {
    id, name, scaleLabel, children, defaultChild,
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
        branchObjects: instance.branchObjects ?? [],
        focusObject: instance.focusObject ?? null,
        update: (delta) => instance.update(delta),
        dispose: () => instance.teardown(root),
      };
    },
  };
}

// The first entry is the top of the tree.
export const LEVELS = [
  defineLevel(skinLevel, {
    id: 'skin', name: 'Skin Surface', scaleLabel: '~5 mm', children: ['epidermis'],
  }),
  defineLevel(placeholder({ background: 0x3a1f1c, color: 0xe8b4a0 }), {
    id: 'epidermis', name: 'Epidermis', scaleLabel: '~0.5 mm', children: ['dermis'],
  }),
  defineLevel(placeholder({
    background: 0x2e1a20,
    color: 0xeee2cc,
    branches: [
      { childId: 'vessel', color: 0xcc2222, geometry: () => new THREE.CylinderGeometry(0.45, 0.45, 3, 20) },
      { childId: 'nerve', color: 0xc8d848, geometry: () => new THREE.CylinderGeometry(0.22, 0.22, 3, 12) },
    ],
  }), {
    id: 'dermis', name: 'Dermis', scaleLabel: '~100 μm', children: ['vessel', 'nerve'], defaultChild: 'vessel',
  }),
  defineLevel(bloodLevel, {
    id: 'vessel', name: 'Blood Vessel', scaleLabel: '~50 μm', children: ['wbc'],
  }),
  defineLevel(placeholder({ background: 0x14200c, color: 0xc8d848 }), {
    id: 'nerve', name: 'Nerve Fiber', scaleLabel: '~20 μm', children: ['synapse'],
  }),
  defineLevel(placeholder({ background: 0x2a1c22, color: 0xeeeedd }), {
    id: 'wbc', name: 'White Blood Cell Surface', scaleLabel: '~10 μm', children: ['cell-interior'],
  }),
  defineLevel(placeholder({ background: 0x0c1c24, color: 0x6fd0e0 }), {
    id: 'synapse', name: 'Synapse', scaleLabel: '~1 μm',
  }),
  defineLevel(placeholder({
    background: 0x101a2c,
    color: 0x88aacc,
    branches: [
      { childId: 'nucleus', color: 0x6a55c0, geometry: () => new THREE.SphereGeometry(1.2, 32, 24) },
      { childId: 'mitochondria', color: 0xa84a32, geometry: () => new THREE.CapsuleGeometry(0.55, 1.2, 8, 16) },
    ],
  }), {
    id: 'cell-interior', name: 'Cell Interior', scaleLabel: '~8 μm',
    children: ['nucleus', 'mitochondria'], defaultChild: 'nucleus',
  }),
  defineLevel(placeholder({ background: 0x140c2a, color: 0x8a6ae0 }), {
    id: 'nucleus', name: 'Nucleus', scaleLabel: '~5 μm',
  }),
  defineLevel(placeholder({ background: 0x2a1408, color: 0xd07838 }), {
    id: 'mitochondria', name: 'Mitochondrion', scaleLabel: '~1 μm',
  }),
];

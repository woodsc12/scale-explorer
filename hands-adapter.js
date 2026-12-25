// Hand input: one hand pushes toward or pulls away from the camera to zoom, the other points left
// or right to choose a path. Implements the InputAdapter interface: init(), read(delta), destroy().
// Camera frames are processed in this browser tab by MediaPipe; this code does not send them anywhere.

const VISION_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18';
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const DETECT_HZ = 30;
// MediaPipe's handedness label for each job. Its docs say the labels match the user's own hands on an
// unmirrored image, which is what it is given here. If your hands come out swapped, swap these two.
const ZOOM_HAND = 'Right';
const SELECT_HAND = 'Left';
const WRIST = 0;
const INDEX_TIP = 8;
const FINGERTIPS = [4, 8, 12, 16, 20];
const FINGER_CHAIN = [WRIST, 9, 10, 11, 12];  // hand length, unchanged by curling the fingers
const PALM_BONES = [[0, 5], [0, 9], [0, 17], [5, 17]]; // rigid: making a fist does not move them
const FIST_CLOSE = 0.55;                      // mean fingertip reach ÷ hand length
const FIST_OPEN = 0.65;                       // higher than close, so it cannot flicker
const LEVEL_DEPTH = 0.35;                     // change in ln(apparent size) worth one level
const ZOOM_SPEED = 2.5;                       // ZoomController's progress per second at intent 1
const DEPTH_ALPHA = 0.25;                     // per 30 Hz detection
const AVERAGE_FRAMES = 3;
const STILL_TOLERANCE = 0.012;                // raw depth change that counts as movement
const STILL_FRAMES = 10;                      // window of detections checked for movement
const POINT_TRIGGER = 0.08;                   // index tip to wrist, sideways, in frame widths
const POINT_RELEASE = 0.05;                   // back inside this before the next selection
const STALE_AFTER = 0.5;                      // seconds without a camera frame → stop zooming
const HINT_SECONDS = 10;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

// How close a hand is, as ln(palm size in the image ÷ palm size in metres). Both are measured in the
// image plane, so tilting or turning the hand shrinks them together and does not read as movement.
function apparentDepth(points, world, aspect) {
  const size = (list, scaleY) => PALM_BONES.reduce(
    (sum, [a, b]) => sum + Math.hypot(list[b].x - list[a].x, (list[b].y - list[a].y) * scaleY), 0);
  return Math.log(size(points, aspect) / (world ? size(world, 1) : 1));
}

// Mean fingertip distance from the wrist, relative to the length of the hand.
function openness(points, aspect) {
  const between = (a, b) => Math.hypot(
    points[a].x - points[b].x, (points[a].y - points[b].y) * aspect, (points[a].z ?? 0) - (points[b].z ?? 0));
  const length = FINGER_CHAIN.slice(1).reduce((sum, joint, i) => sum + between(FINGER_CHAIN[i], joint), 0);
  return mean(FINGERTIPS.map((tip) => between(tip, WRIST))) / length;
}

export class HandsAdapter {
  constructor({ onLost } = {}) {
    this.onLost = onLost;                     // called if the camera disappears
    this.landmarker = null;
    this.stream = null;
    this.video = null;
    this.detectHz = DETECT_HZ;
    this.lastDetect = -Infinity;
    this.lastResult = -Infinity;
    this.lastVideoTime = -1;
    this.handCount = 0;
    this.present = { zoom: false, select: false };
    this.fist = false;
    this.atBranch = false;                    // set by the app: is there a path to choose?
    this.pointArmed = true;                   // false until the pointing hand returns to neutral
    this.pointDirection = null;               // -1 or 1 until the next read() takes it
    this.reset();
  }

  // Forget the movement baseline, so that tracking resumes from wherever the hand is now.
  reset() {
    this.history = [];
    this.depth = null;
    this.recent = [];                         // last raw depths, for the stillness check
    this.zoomIntent = 0;
  }

  async init() {
    // Camera first: if permission is refused, nothing else gets downloaded
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 }, facingMode: 'user' },
      audio: false,
    });
    this.stream.getVideoTracks()[0].addEventListener('ended', () => this.onLost?.());

    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none';
    this.video.srcObject = this.stream;
    document.body.appendChild(this.video);
    await this.video.play();

    const { HandLandmarker, FilesetResolver } = await import(`${VISION_BASE}/vision_bundle.mjs`);
    const fileset = await FilesetResolver.forVisionTasks(`${VISION_BASE}/wasm`);
    const create = (delegate) => HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate },
      runningMode: 'VIDEO',
      numHands: 2,
    });
    try {
      this.landmarker = await create('GPU');
    } catch (error) {
      console.log('Hand tracking: GPU delegate unavailable, using CPU.', error);
      this.landmarker = await create('CPU');
    }
  }

  read() {
    const now = performance.now();
    // 2 ms of slack so a 60 Hz loop hits every other frame rather than every third
    if (this.landmarker && this.video.readyState >= 2 && this.video.videoWidth > 0
        && this.video.videoHeight > 0 && now - this.lastDetect >= 1000 / this.detectHz - 2
        && this.video.currentTime !== this.lastVideoTime) {
      this.lastDetect = now;
      this.lastVideoTime = this.video.currentTime;
      const aspect = this.video.videoHeight / this.video.videoWidth;
      this.processResult(this.landmarker.detectForVideo(this.video, now), now, aspect);
    }
    if (now - this.lastResult > STALE_AFTER * 1000) this.reset(); // frozen camera
    const pointDirection = this.pointDirection;
    this.pointDirection = null;               // each gesture is reported once
    return { zoomIntent: this.zoomIntent, pointDirection };
  }

  // Pure logic from here: a detection result in, zoomIntent and pointDirection out.
  processResult(result, now, aspect = 0.75) {
    const dt = this.lastResult === -Infinity ? 0 : Math.min((now - this.lastResult) / 1000, 0.2);
    this.lastResult = now;
    const hands = result.landmarks ?? [];
    const labels = result.handedness ?? result.handednesses ?? [];
    const find = (name) => hands.findIndex((_, i) => labels[i]?.[0]?.categoryName === name);
    const zoomHand = find(ZOOM_HAND);
    const selectHand = find(SELECT_HAND);
    this.handCount = Math.min(hands.length, 2);
    this.present = { zoom: zoomHand >= 0, select: selectHand >= 0 };

    if (selectHand >= 0 && this.atBranch) this.processPointing(hands[selectHand]);

    if (zoomHand < 0) {
      this.fist = false;
      this.reset();
      return;
    }
    this.processZoom(hands[zoomHand], result.worldLandmarks?.[zoomHand], dt, aspect);
  }

  processPointing(points) {
    // The camera image is not mirrored, so the user's right is toward smaller x
    const offset = points[WRIST].x - points[INDEX_TIP].x;
    if (Math.abs(offset) < POINT_RELEASE) {
      this.pointArmed = true;
    } else if (this.pointArmed && Math.abs(offset) > POINT_TRIGGER) {
      this.pointArmed = false;
      this.pointDirection = Math.sign(offset);
    }
  }

  processZoom(points, world, dt, aspect) {
    // World landmarks are true 3D, so a tilted hand is not mistaken for a fist
    const ratio = world ? openness(world, 1) : openness(points, aspect);
    this.fist = ratio < (this.fist ? FIST_OPEN : FIST_CLOSE);
    if (this.fist) {
      this.reset();                           // clutch: reposition freely
      return;
    }

    this.history.push(apparentDepth(points, world, aspect));
    if (this.history.length > AVERAGE_FRAMES) this.history.shift();
    const raw = mean(this.history);

    const previous = this.depth;
    const alpha = 1 - Math.pow(1 - DEPTH_ALPHA, dt * DETECT_HZ);
    this.depth = previous === null ? raw : previous + alpha * (raw - previous);

    // Newer half against older half: averaging keeps landmark jitter from looking like movement
    this.recent.push(raw);
    if (this.recent.length > STILL_FRAMES) this.recent.shift();
    const half = STILL_FRAMES / 2;
    const handMoving = this.recent.length === STILL_FRAMES
      && Math.abs(mean(this.recent.slice(half)) - mean(this.recent.slice(0, half))) > STILL_TOLERANCE;

    // Speed of approach, expressed as the intent that covers the same ground. Closer = zoom in.
    this.zoomIntent = handMoving && previous !== null && dt > 0
      ? clamp((this.depth - previous) / LEVEL_DEPTH / dt / ZOOM_SPEED, -1, 1) : 0;
  }

  getStatus() {
    return {
      hands: this.handCount,
      zoomHand: this.present.zoom,
      choosing: this.atBranch && this.present.select,
      fist: this.fist,
      level: this.zoomIntent,                 // -1 to +1, for the indicator bar
    };
  }

  async setLowResolution() {
    await this.stream?.getVideoTracks()[0].applyConstraints({ width: { ideal: 320 }, height: { ideal: 240 } });
  }

  setDetectRate(hz) {
    this.detectHz = hz;
  }

  destroy() {
    this.stream?.getTracks().forEach((track) => track.stop());
    if (this.video) {
      this.video.srcObject = null;
      this.video.remove();
    }
    this.landmarker?.close();
    this.stream = this.video = this.landmarker = null;
    this.reset();
  }
}

// ───────────────────────── Status indicator ───────────────────────
export class HandsStatus {
  constructor() {
    this.element = document.createElement('div');
    this.element.id = 'hands-status';
    this.element.innerHTML = '<div class="text"></div><div class="track"><div class="fill"></div></div>';
    document.body.appendChild(this.element);
    this.text = this.element.querySelector('.text');
    this.fill = this.element.querySelector('.fill');

    // Shown once per activation: a new HandsStatus is created each time hands are enabled
    this.hint = document.createElement('div');
    this.hint.textContent = 'Right hand: push/pull to zoom | Left hand: point to choose path';
    this.hint.style.cssText = 'position:fixed;top:58px;right:8px;padding:4px 8px;font:12px system-ui,sans-serif;'
      + 'color:#fff;background:rgba(0,0,0,0.55);pointer-events:none;transition:opacity 1s';
    document.body.appendChild(this.hint);
    this.hintTimer = setTimeout(() => { this.hint.style.opacity = 0; }, HINT_SECONDS * 1000);
  }

  update({ hands, zoomHand, choosing, fist, level }) {
    const [label, color] = hands === 0 ? ['❌ No hands', '#f66']
      : fist ? ['✊ Repositioning', '#8cf']
      : choosing ? ['👈👉 Point to choose', '#d9f']
      : zoomHand ? ['🤚➡️ Push to zoom', '#6f6'] : ['✋ Show right hand', '#fd5'];
    if (this.text.textContent !== label) this.text.textContent = label;
    this.text.style.color = color;
    // Grows from the centre: right = zooming in, left = zooming out
    this.fill.style.left = `${50 + Math.min(level, 0) * 50}%`;
    this.fill.style.width = `${Math.abs(level) * 50}%`;
  }

  destroy() {
    clearTimeout(this.hintTimer);
    this.element.remove();
    this.hint.remove();
  }
}

// ───────────────────────────── FPS gate ───────────────────────────
// Degrades hand tracking in steps when the frame rate stays low. "Low" is relative to what this
// device managed before hands were enabled, so a 30 Hz display does not trip it.
export class FpsGate {
  constructor(adapter, baselineFps) {
    this.adapter = adapter;
    this.threshold = Math.min(45, baselineFps * 0.75);
    this.step = 0;
    this.restart(2); // warm-up grace period
  }

  restart(grace = 0) {
    this.grace = grace;
    this.frames = 0;
    this.elapsed = 0;
    this.slowSeconds = 0;
  }

  // Returns 'give-up' when hand tracking should be abandoned.
  update(delta) {
    if (delta > 0.5) { this.restart(1); return null; } // tab was hidden or stalled
    if (this.grace > 0) { this.grace -= delta; return null; }
    this.frames += 1;
    this.elapsed += delta;
    if (this.elapsed < 1) return null;

    const fps = this.frames / this.elapsed;
    this.frames = this.elapsed = 0;
    if (fps >= this.threshold) {
      // Recovered: earlier slow spells no longer count toward giving up
      this.slowSeconds = this.step = 0;
      return null;
    }
    this.slowSeconds += 1;
    if (this.slowSeconds < 2) return null;

    this.step += 1;
    const why = `FPS gate (${fps.toFixed(0)} < ${this.threshold.toFixed(0)}), step ${this.step}:`;
    this.restart(1);
    if (this.step === 1) {
      console.log(why, 'webcam to 320x240');
      this.adapter.setLowResolution().catch((error) => console.log('Could not lower resolution:', error));
    } else if (this.step === 2) {
      console.log(why, 'detection to 15 per second');
      this.adapter.setDetectRate(15);
    } else {
      console.log(why, 'switching to scroll');
      return 'give-up';
    }
    return null;
  }
}

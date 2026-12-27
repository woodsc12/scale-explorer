// Hand input: one hand, either one, pushes toward the camera to zoom in and pulls away to zoom out.
// Implements the InputAdapter interface: init(), read(delta), destroy().
// Camera frames are processed in this browser tab by MediaPipe; this code does not send them anywhere.

const VISION_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18';
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const DETECT_HZ = 30;

// ── Tune this ──
const ZOOM_TRAVEL_INCHES = 12;                // hand movement toward or away from the camera for the whole trip
const TRIP_LEVELS = 6;                        // skin → nucleus
// Distance is estimated as CAMERA_FOCAL × real palm size ÷ palm size in the image. The focal length is in
// frame widths and assumes a 60° horizontal field of view; a wider or narrower webcam scales the travel.
const CAMERA_FOCAL = 0.5 / Math.tan((60 / 2) * Math.PI / 180);
const PALM_BONES_METRES = 0.32;               // the four PALM_BONES of an adult hand added up, if MediaPipe gives none

const WRIST = 0;
const FINGERTIPS = [4, 8, 12, 16, 20];
const FINGER_CHAIN = [WRIST, 9, 10, 11, 12];  // hand length, unchanged by curling the fingers
const PALM_BONES = [[0, 5], [0, 9], [0, 17], [5, 17]]; // rigid: making a fist does not move them
const PALM_POINTS = [WRIST, 5, 9, 17];        // their mean is where the palm is
const HAND_JUMP = 0.15;                       // palm movement between detections (frame widths) too big to be one hand
const FIST_CLOSE = 0.55;                      // mean fingertip reach ÷ hand length
const FIST_OPEN = 0.65;                       // higher than close, so it cannot flicker
const ZOOM_SPEED = 2.5;                       // ZoomController's progress per second at intent 1
const DRAIN_SECONDS = 0.05;                   // time constant for handing a movement over to the controller
const DEPTH_ALPHA = 0.25;                     // per 30 Hz detection
const AVERAGE_FRAMES = 3;
// A still hand: estimated distance stays inside a band that widens with distance, as the noise does.
const BAND_MIN_INCHES = 0.3;
const BAND_FRACTION = 0.035;                  // of the distance
const SETTLE_SECONDS = 0.3;                   // this long with almost no change ends a movement
const STALE_AFTER = 0.5;                      // seconds without a camera frame → stop zooming
const HINT_SECONDS = 10;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

// Estimated distance from the camera to the palm, in inches. Both palm sizes are measured in the image
// plane, so tilting or turning the hand shrinks them together and does not read as movement. Distance,
// unlike size, changes by the same amount for each inch moved, near or far.
function palmDistance(points, world, aspect) {
  const size = (list, scaleY) => PALM_BONES.reduce(
    (sum, [a, b]) => sum + Math.hypot(list[b].x - list[a].x, (list[b].y - list[a].y) * scaleY), 0);
  const metres = world ? size(world, 1) : PALM_BONES_METRES;
  return (CAMERA_FOCAL * metres / size(points, aspect)) / 0.0254;
}

// Mean fingertip distance from the wrist, relative to the length of the hand.
function openness(points, aspect) {
  const between = (a, b) => Math.hypot(
    points[a].x - points[b].x, (points[a].y - points[b].y) * aspect, (points[a].z ?? 0) - (points[b].z ?? 0));
  const length = FINGER_CHAIN.slice(1).reduce((sum, joint, i) => sum + between(FINGER_CHAIN[i], joint), 0);
  return mean(FINGERTIPS.map((tip) => between(tip, WRIST))) / length;
}

export class HandsAdapter {
  constructor({ onLost, stream = null } = {}) {
    this.onLost = onLost;                     // called if the camera disappears
    this.landmarker = null;
    this.stream = stream;                     // optional camera stream; this adapter owns it and stops it
    this.video = null;
    this.detectHz = DETECT_HZ;
    this.lastDetect = -Infinity;
    this.lastResult = -Infinity;
    this.lastVideoTime = -1;
    this.handCount = 0;
    this.fist = false;
    this.pending = 0;                         // levels of zoom moved by the hand, not yet handed over
    this.zoomIntent = 0;
    this.reset();
  }

  // Forget the movement baseline, so that tracking resumes from wherever the hand is now.
  // Movement already measured (pending) is still delivered.
  reset() {
    this.history = [];
    this.depth = null;                        // smoothed distance, inches
    this.anchor = null;                       // distance the zoom has accounted for
    this.moving = false;
    this.recent = [];                         // {time, depth} over the last SETTLE_SECONDS
    this.palm = null;
  }

  async init() {
    // Camera first: if permission is refused, nothing else gets downloaded
    this.stream ??= await navigator.mediaDevices.getUserMedia({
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
      numHands: 1,
    });
    try {
      this.landmarker = await create('GPU');
      this.delegate = 'GPU';
    } catch (error) {
      console.log('Hand tracking: GPU delegate unavailable, using CPU.', error);
      this.landmarker = await create('CPU');
      this.delegate = 'CPU';
    }
  }

  read(delta) {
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
    return { zoomIntent: this.drain(delta) };
  }

  // Hands the measured movement to the controller smoothly. The total is the same at any frame rate.
  drain(delta) {
    if (!(delta > 0)) return 0;
    const share = 1 - Math.exp(-delta / DRAIN_SECONDS);
    const step = Math.abs(this.pending) < 0.002 ? this.pending : this.pending * share;
    this.pending -= step;
    this.zoomIntent = step / (ZOOM_SPEED * delta); // above 1 when the hand moves fast: no speed cap
    return this.zoomIntent;
  }

  // Pure logic from here: a detection result in, pending zoom out.
  processResult(result, now, aspect = 0.75) {
    const dt = this.lastResult === -Infinity ? 0 : Math.min((now - this.lastResult) / 1000, 0.2);
    this.lastResult = now;
    const points = result.landmarks?.[0];
    this.handCount = points ? 1 : 0;
    if (!points) {
      this.fist = false;
      this.reset();                           // the next hand starts from a fresh baseline
      return;
    }

    // Position only, so a fast push (a big change of size) still zooms
    const palm = {
      x: mean(PALM_POINTS.map((i) => points[i].x)),
      y: mean(PALM_POINTS.map((i) => points[i].y)) * aspect,
    };
    if (this.palm && Math.hypot(palm.x - this.palm.x, palm.y - this.palm.y) > HAND_JUMP) this.reset();
    this.processZoom(points, result.worldLandmarks?.[0], now, dt, aspect);
    this.palm = palm;
  }

  processZoom(points, world, now, dt, aspect) {
    // World landmarks are true 3D, so a tilted hand is not mistaken for a fist
    const ratio = world ? openness(world, 1) : openness(points, aspect);
    this.fist = ratio < (this.fist ? FIST_OPEN : FIST_CLOSE);
    if (this.fist) {
      this.reset();                           // clutch: reposition freely
      return;
    }

    this.history.push(palmDistance(points, world, aspect));
    if (this.history.length > AVERAGE_FRAMES) this.history.shift();
    const raw = mean(this.history);

    const alpha = 1 - Math.pow(1 - DEPTH_ALPHA, dt * DETECT_HZ);
    this.depth = this.depth === null ? raw : this.depth + alpha * (raw - this.depth);
    if (this.anchor === null) this.anchor = this.depth;

    this.recent.push({ time: now, depth: this.depth });
    while (now - this.recent[0].time > SETTLE_SECONDS * 1000) this.recent.shift();

    const band = Math.max(BAND_MIN_INCHES, BAND_FRACTION * this.depth);
    if (!this.moving) {
      if (Math.abs(this.depth - this.anchor) <= band) return; // still
      this.moving = true;                     // the whole distance counts, including the band
    } else if (now - this.recent[0].time >= SETTLE_SECONDS * 800
        && Math.abs(this.depth - this.recent[0].depth) < band / 4) {
      this.moving = false;
    }
    // Closer = zoom in
    this.pending += (this.anchor - this.depth) / (ZOOM_TRAVEL_INCHES / TRIP_LEVELS);
    this.anchor = this.depth;
  }

  getStatus() {
    return {
      hands: this.handCount,
      fist: this.fist,
      level: clamp(this.zoomIntent, -1, 1),   // for the indicator bar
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
    this.pending = this.zoomIntent = 0;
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
    this.hint.textContent = 'Push/pull your hand to zoom | Close fist to reposition';
    this.hint.style.cssText = 'position:fixed;top:150px;right:8px;padding:4px 8px;font:12px system-ui,sans-serif;'
      + 'color:#fff;background:rgba(0,0,0,0.55);pointer-events:none;transition:opacity 1s';
    document.body.appendChild(this.hint);
    this.hintTimer = setTimeout(() => { this.hint.style.opacity = 0; }, HINT_SECONDS * 1000);
  }

  update({ hands, fist, level }) {
    const [label, color] = hands === 0 ? ['❌ No hands', '#f66']
      : fist ? ['✊ Repositioning', '#8cf'] : ['🤚➡️ Push to zoom', '#6f6'];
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

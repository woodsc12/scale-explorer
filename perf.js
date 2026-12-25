// Performance test mode, loaded only when the URL has ?perf=1.
// It keeps numbers in memory: timings, sizes and whether a hand was found. No camera images or hand
// positions are kept, and nothing is saved to disk or sent anywhere.

const WARMUP_SECONDS = 3; // ignored after page load and after the camera starts (one-off setup work)

export class PerfTest {
  rows = new Map();   // "place|hands" → totals
  detections = [];    // calls made since the last frame: { ms, found }
  gateLog = [];
  skip = WARMUP_SECONDS;
  delegate = '-';
  webcam = '-';
  adapter = null;

  constructor(renderer) {
    this.renderer = renderer;
    const gl = renderer.getContext();
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    this.chip = gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    this.buildPanel();
  }

  // Times each hand detection call by wrapping the landmarker's method.
  attach(adapter) {
    this.adapter = adapter;
    this.delegate = adapter.delegate ?? '-';
    this.skip = WARMUP_SECONDS;
    const { landmarker } = adapter;
    const detect = landmarker.detectForVideo.bind(landmarker);
    landmarker.detectForVideo = (...args) => {
      const start = performance.now();
      const result = detect(...args);
      this.detections.push({ ms: performance.now() - start, found: (result.landmarks?.length ?? 0) > 0 });
      return result;
    };
  }

  // Stands in for the adapter in the FPS gate, so that its steps are logged but never applied.
  dryRun() {
    return {
      setLowResolution: async () => this.gateNote('would lower the webcam to 320x240'),
      setDetectRate: (hz) => this.gateNote(`would lower detection to ${hz} per second`),
    };
  }

  gateNote(text) {
    console.log(`Test mode, not applied: FPS gate ${text}`);
    if (!this.gateLog.includes(text)) this.gateLog.push(text); // the gate repeats its last step
  }

  // Called once per animation frame.
  frame(seconds, zoom, handsOn) {
    const detections = this.detections;
    this.detections = [];
    if (!(seconds > 0) || seconds > 0.5) return; // first frame, or the tab was hidden
    if (this.skip > 0) { this.skip -= seconds; return; }

    const name = (id) => zoom.levels.get(id).name;
    const place = zoom.transitionProgress === 0 ? name(zoom.currentId)
      : `${name(zoom.currentId)} <> ${name(zoom.targetId)}`;
    const hands = handsOn ? 'on' : 'off';
    const key = `${place}|${hands}`;
    let row = this.rows.get(key);
    if (!row) {
      row = { place, hands, seconds: 0, frames: 0, worst: 0, calls: 0, callMs: 0, callWorst: 0, found: 0 };
      this.rows.set(key, row);
    }
    row.seconds += seconds;
    row.frames += 1;
    row.worst = Math.max(row.worst, seconds * 1000);
    for (const { ms, found } of detections) {
      row.calls += 1;
      row.callMs += ms;
      row.callWorst = Math.max(row.callWorst, ms);
      if (found) row.found += 1;
    }
    const canvas = this.renderer.domElement;
    row.canvas = `${canvas.width}x${canvas.height}`;
    const video = handsOn ? this.adapter?.video : null;
    row.webcam = video?.videoWidth ? `${video.videoWidth}x${video.videoHeight}` : '-';
  }

  report() {
    const header = ['Place', 'Hands', 'Secs', 'Avg ms', 'Worst ms', 'Detect avg ms', 'Detect worst ms',
      'Detect/s', 'Hand found %', 'Canvas px', 'Webcam px'];
    const number = (value) => value.toFixed(1);
    const body = [...this.rows.values()].map((r) => [
      r.place, r.hands, number(r.seconds), number((r.seconds * 1000) / r.frames), number(r.worst),
      r.calls ? number(r.callMs / r.calls) : '-', r.calls ? number(r.callWorst) : '-',
      r.calls ? number(r.calls / r.seconds) : '-', r.calls ? Math.round((100 * r.found) / r.calls) : '-',
      r.canvas, r.webcam,
    ]);
    const line = (cells) => `| ${cells.join(' | ')} |`;
    return [
      `Graphics chip: ${this.chip}`,
      `Hand detection delegate: ${this.delegate}`,
      `devicePixelRatio: ${window.devicePixelRatio}, renderer pixel ratio: ${this.renderer.getPixelRatio()}, `
        + `window: ${window.innerWidth}x${window.innerHeight}`,
      `FPS gate (logged only): ${this.gateLog.join('; ') || 'no steps'}`,
      '',
      line(header),
      line(header.map(() => '---')),
      ...body.map(line),
    ].join('\n');
  }

  // Small panel: the table stays hidden until asked for, so that it does not affect the timings.
  buildPanel() {
    const panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;top:36px;left:8px;z-index:1;font:12px monospace;color:#fff';
    const button = (label, onClick) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      element.style.cssText = 'margin-right:4px;cursor:pointer';
      element.addEventListener('click', () => { element.blur(); onClick(element); });
      panel.appendChild(element);
      return element;
    };
    const text = document.createElement('textarea');
    text.readOnly = true;
    text.wrap = 'off';
    text.style.cssText = 'display:none;width:min(92vw,900px);height:45vh;margin-top:4px;font:11px monospace';

    button('Copy results', async (element) => {
      text.value = this.report();
      try {
        await navigator.clipboard.writeText(text.value);
        element.textContent = 'Copied';
      } catch {
        text.style.display = 'block'; // clipboard refused: select it for Ctrl+C
        text.select();
        element.textContent = 'Press Ctrl+C';
      }
      setTimeout(() => { element.textContent = 'Copy results'; }, 2000);
    });
    button('Show/hide table', () => {
      text.value = this.report();
      text.style.display = text.style.display === 'none' ? 'block' : 'none';
    });
    button('Reset', () => {
      this.rows.clear();
      this.gateLog = [];
      text.value = this.report();
    });
    panel.appendChild(text);
    document.body.appendChild(panel);
  }
}

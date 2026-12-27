// Procedural ambient sound for each level, cross-faded with the same weight as the picture.
// Everything is synthesised with Tone.js; no audio files are loaded. Tone.js itself is only fetched the first
// time sound is switched on.

const TONE_URL = 'https://unpkg.com/tone@15.1.22/build/Tone.js';
// Subresource Integrity: the browser refuses to run the file if a single byte differs from this hash.
// Changing the version in TONE_URL means computing a new hash, and updating the CSP in index.html.
const TONE_HASH = 'sha384-NWoslxaf/3dYwQk+uGziDYJFdsjBpVlU1WpFRexuDFcIk/5PJpCbpVXia2Uikeix';

const MASTER_LEVEL = 0.8;
const FADE_CONSTANT = 0.05;       // seconds; smooths gain steps so the cross-fade cannot click
const DISPOSE_AFTER = 1;          // seconds a level stays silent before its nodes are freed
const BEAT_PERIOD = 60 / 66;      // 66 beats per minute
const HORIZON = 0.25;             // seconds; events are booked this far ahead so a slow frame cannot drop one

const random = (min, max) => min + Math.random() * (max - min);

function loadTone() {
  if (window.Tone) return Promise.resolve(window.Tone);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TONE_URL;
    script.integrity = TONE_HASH;
    script.crossOrigin = 'anonymous'; // required for the integrity check on another origin
    script.onload = () => resolve(window.Tone);
    script.onerror = () => {
      script.remove();
      reject(new Error('Tone.js could not be loaded'));
    };
    document.head.appendChild(script);
  });
}

// ─────────────────────────────── Parts ────────────────────────────
// A layer is one level's sound. Every node it makes goes through keep(), so dispose() can free them all.
// beat(time) is called on the shared heartbeat; tick(now) books the layer's own irregular events.
function makeLayer(Tone, destination) {
  const nodes = [];
  const keep = (node) => {
    nodes.push(node);
    return node;
  };
  const out = keep(new Tone.Gain(0)).connect(destination);
  return { out, keep, gain: 0, silentFor: 0, dispose: () => nodes.forEach((node) => node.dispose()) };
}

// Coloured noise through a filter. Returns both so that callers can move them.
function noiseBed(Tone, layer, { type, filter = 'lowpass', frequency, q = 0.7, level }) {
  const gain = layer.keep(new Tone.Gain(level)).connect(layer.out);
  const shape = layer.keep(new Tone.Filter({ type: filter, frequency, Q: q })).connect(gain);
  layer.keep(new Tone.Noise(type)).connect(shape).start();
  return { shape, gain };
}

// A slow oscillator that moves a parameter between two values.
function drift(Tone, layer, param, rate, min, max) {
  layer.keep(new Tone.LFO({ frequency: rate, min, max, phase: random(0, 360) })).connect(param).start();
}

function drone(Tone, layer, frequency, level, type = 'sine') {
  const gain = layer.keep(new Tone.Gain(level)).connect(layer.out);
  layer.keep(new Tone.Oscillator(frequency, type)).connect(gain).start();
  return gain;
}

// Calls play(time) at irregular intervals.
function sometimes(min, max, play) {
  let next = null;
  return (now) => {
    next ??= now + random(0.2, min);
    if (next < now) next = now + 0.05; // after a pause, do not try to catch up
    if (next < now + HORIZON) {
      play(next);
      next += random(min, max);
    }
  };
}

// Short rising sine: a bubble.
function bubbles(Tone, layer, { low, high, level, every: [min, max] }) {
  const gain = layer.keep(new Tone.Gain(level)).connect(layer.out);
  const synth = layer.keep(new Tone.Synth({
    oscillator: { type: 'sine' },
    envelope: { attack: 0.02, decay: 0.12, sustain: 0, release: 0.05 },
  })).connect(gain);
  return sometimes(min, max, (time) => {
    const pitch = random(low, high);
    synth.triggerAttackRelease(pitch, 0.12, time);
    synth.frequency.exponentialRampToValueAtTime(pitch * 1.7, time + 0.11);
  });
}

// "Lub-dub". The pitches sit mostly above 60 Hz, and a second voice an octave up keeps the beat audible on
// laptop speakers, which reproduce very little below about 100 Hz.
function heartbeat(Tone, layer, { level, cutoff }) {
  const gain = layer.keep(new Tone.Gain(level)).connect(layer.out);
  const muffle = layer.keep(new Tone.Filter(cutoff, 'lowpass')).connect(gain);
  const voice = (volume) => {
    const synth = layer.keep(new Tone.MembraneSynth({
      pitchDecay: 0.04,
      octaves: 1.5,
      envelope: { attack: 0.008, decay: 0.22, sustain: 0, release: 0.1 },
    })).connect(muffle);
    synth.volume.value = volume;
    return synth;
  };
  const low = voice(0);
  const high = voice(-10);
  return (time) => {
    for (const [offset, pitch, velocity] of [[0, 62, 1], [0.28, 74, 0.65]]) {
      low.triggerAttackRelease(pitch, 0.18, time + offset, velocity);
      high.triggerAttackRelease(pitch * 2, 0.14, time + offset, velocity);
    }
  };
}

// ─────────────────────────────── Levels ───────────────────────────
// Skin and Epidermis share this: the same wind, heard from outside and then through tissue.
function wind(Tone, layer, { cutoff, level }) {
  const body = noiseBed(Tone, layer, { type: 'pink', frequency: cutoff, level });
  drift(Tone, layer, body.shape.frequency, 0.07, cutoff * 0.6, cutoff * 1.4);
  drift(Tone, layer, body.gain.gain, 0.11, level * 0.5, level);
  return body;
}

const SOUNDS = {
  skin(Tone, layer) {
    wind(Tone, layer, { cutoff: 900, level: 0.5 });
    const whistle = noiseBed(Tone, layer, { type: 'pink', filter: 'bandpass', frequency: 1800, q: 3, level: 0.1 });
    drift(Tone, layer, whistle.shape.frequency, 0.05, 1200, 2600);
    drift(Tone, layer, whistle.gain.gain, 0.13, 0, 0.2); // gusts
  },

  epidermis(Tone, layer) {
    wind(Tone, layer, { cutoff: 320, level: 0.75 });
    const gain = layer.keep(new Tone.Gain(0.12)).connect(layer.out);
    const filter = layer.keep(new Tone.Filter(2200, 'bandpass')).connect(gain);
    const crackle = layer.keep(new Tone.NoiseSynth({
      noise: { type: 'white' },
      envelope: { attack: 0.001, decay: 0.03, sustain: 0 },
    })).connect(filter);
    layer.tick = sometimes(0.6, 2.5, (time) => crackle.triggerAttackRelease(0.03, time, random(0.3, 1)));
  },

  dermis(Tone, layer) {
    const wet = noiseBed(Tone, layer, { type: 'brown', frequency: 260, q: 4, level: 0.35 });
    drift(Tone, layer, wet.shape.frequency, 0.09, 180, 380);
    drone(Tone, layer, 98, 0.05, 'triangle');
    drone(Tone, layer, 147.5, 0.025);
    layer.tick = bubbles(Tone, layer, { low: 180, high: 420, level: 0.09, every: [0.5, 2.2] });
    layer.beat = heartbeat(Tone, layer, { level: 0.1, cutoff: 140 }); // still far off
  },

  vessel(Tone, layer) {
    const rush = noiseBed(Tone, layer, { type: 'pink', frequency: 500, level: 0.22 });
    const thump = heartbeat(Tone, layer, { level: 0.6, cutoff: 600 });
    layer.beat = (time) => {
      thump(time);
      // The flow speeds up just after each beat and eases off before the next
      rush.shape.frequency.setTargetAtTime(1100, time + 0.08, 0.07);
      rush.shape.frequency.setTargetAtTime(450, time + 0.32, 0.18);
      rush.gain.gain.setTargetAtTime(0.5, time + 0.08, 0.07);
      rush.gain.gain.setTargetAtTime(0.2, time + 0.32, 0.18);
    };
  },

  'wbc-surface'(Tone, layer) {
    layer.beat = heartbeat(Tone, layer, { level: 0.28, cutoff: 200 });
    noiseBed(Tone, layer, { type: 'brown', frequency: 300, level: 0.18 });
    // Pairs of nearly equal pitches beat against each other, which reads as a living hum
    for (const [pitch, level] of [[110, 0.05], [110.7, 0.05], [220.9, 0.015]]) drone(Tone, layer, pitch, level);
    layer.tick = bubbles(Tone, layer, { low: 500, high: 900, level: 0.025, every: [1, 3.5] });
  },

  'cell-interior'(Tone, layer) {
    const deep = noiseBed(Tone, layer, { type: 'brown', frequency: 180, level: 0.45 });
    drift(Tone, layer, deep.gain.gain, 0.06, 0.25, 0.55);
    for (const [pitch, level] of [[65.4, 0.12], [65.9, 0.12], [131.2, 0.04], [196.3, 0.012]]) {
      drone(Tone, layer, pitch, level);
    }
    layer.tick = bubbles(Tone, layer, { low: 120, high: 260, level: 0.1, every: [2.5, 7] });
  },

  nucleus(Tone, layer) {
    const air = noiseBed(Tone, layer, { type: 'pink', filter: 'bandpass', frequency: 3000, q: 2, level: 0.02 });
    drift(Tone, layer, air.gain.gain, 0.04, 0.005, 0.03);
    drone(Tone, layer, 174.6, 0.012);
    const gain = layer.keep(new Tone.Gain(0.06)).connect(layer.out);
    const echo = layer.keep(new Tone.FeedbackDelay(0.6, 0.45)).connect(gain);
    const chime = layer.keep(new Tone.Synth({
      oscillator: { type: 'sine' },
      envelope: { attack: 0.8, decay: 1.6, sustain: 0, release: 1 },
    }));
    chime.connect(gain);
    chime.connect(echo);
    // Any pitch in the range, not notes of a scale, so that it never turns into a tune
    layer.tick = sometimes(3.5, 8, (time) => chime.triggerAttackRelease(random(500, 1400), 1.5, time));
  },
};

// ───────────────────────────── Soundscape ─────────────────────────
export class Soundscape {
  on = false;
  layers = new Map(); // level id → its layer, only while audible or just faded out
  context = null;
  tone = null;
  master = null;
  nextBeat = 0;
  suspendTimer = null;

  constructor() {
    document.addEventListener('visibilitychange', () => {
      if (!this.on) return;
      if (document.hidden) this.context.suspend();
      else this.context.resume();
    });
  }

  // Must be called from a click or key press: browsers do not let a page start audio otherwise, and
  // wheel scrolling and hand gestures do not count.
  async setOn(on) {
    clearTimeout(this.suspendTimer);
    if (!on) {
      this.on = false;
      if (!this.master) return;
      this.master.gain.rampTo(0, 0.2);
      this.suspendTimer = setTimeout(() => this.context.suspend(), 400); // no audio work while muted
      return;
    }
    // Both calls happen before the first await, while the click still counts
    this.context ??= new AudioContext({ latencyHint: 'playback' }); // larger buffers: fewer dropouts
    const resumed = this.context.resume();
    if (!this.tone) await this.build();
    await resumed;
    this.on = true;
    this.master.gain.rampTo(MASTER_LEVEL, 0.6);
  }

  async build() {
    const Tone = await loadTone();
    // The "timeout" clock avoids Tone's default blob: worker, which the Content Security Policy blocks
    Tone.setContext(new Tone.Context({ context: this.context, clockSource: 'timeout' }), true);
    const limiter = new Tone.Limiter(-6).toDestination(); // a ceiling, in case layers add up
    this.master = new Tone.Gain(0).connect(limiter);
    this.tone = Tone;
  }

  // Called once a frame. weight is the upper level's share of the picture, 0–1.
  update(lowerId, upperId, weight, delta) {
    if (!this.on) return;
    // Equal-power cross-fade: unrelated sounds faded linearly would dip in loudness half way
    const angle = (upperId ? weight : 0) * Math.PI / 2;
    const wanted = new Map([[lowerId, Math.cos(angle)]]);
    if (upperId) wanted.set(upperId, Math.sin(angle));

    for (const [id, gain] of wanted) {
      if (gain > 0.001 && !this.layers.has(id) && SOUNDS[id]) {
        const layer = makeLayer(this.tone, this.master);
        SOUNDS[id](this.tone, layer);
        this.layers.set(id, layer);
      }
    }

    const now = this.tone.now();
    for (const [id, layer] of this.layers) {
      let gain = wanted.get(id) ?? 0;
      if (gain <= 0.001) gain = 0;
      if (Math.abs(gain - layer.gain) > 0.002 || (gain === 0 && layer.gain !== 0)) {
        layer.gain = gain;
        layer.out.gain.setTargetAtTime(gain, now, FADE_CONSTANT);
      }
      layer.silentFor = gain === 0 ? layer.silentFor + delta : 0;
      if (layer.silentFor > DISPOSE_AFTER) {
        layer.dispose();
        this.layers.delete(id);
      } else {
        layer.tick?.(now);
      }
    }

    // One heartbeat for every level that has one, so a cross-fade never doubles the beat
    if (this.nextBeat < now) this.nextBeat = now + 0.05;
    if (this.nextBeat < now + HORIZON) {
      for (const layer of this.layers.values()) layer.beat?.(this.nextBeat);
      this.nextBeat += BEAT_PERIOD;
    }
  }
}

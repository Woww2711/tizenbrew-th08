'use strict';
// Fakes and helpers for the test/audio-switch*.test.js files: SDL (its ScriptProcessor and
// handler), an AudioContext, AudioWorkletNodes that run the real processor source, timers.
const TH08Audio = require('../launcher/audio.js');

function loadProcessor() {
  let cls = null;
  class AudioWorkletProcessor { constructor() { this.port = { onmessage: null }; } }
  new Function('AudioWorkletProcessor', 'registerProcessor', TH08Audio.PROCESSOR_SOURCE)(AudioWorkletProcessor, (n, c) => { cls = c; });
  return cls;
}

// opts: { choice, ctxState, channels (SDL's, default 2), nodeThrows, resumeFails (how many times),
//         addModule(url) → promise, suspend(ctx) / resume(ctx) → promise (replace the defaults), handler(e, state, audio) (more SDL work, may throw) }
function rig(opts = {}) {
  const log = [];
  // sdlCalls: SDL's handler, from anywhere; spCalls: from SDL's ScriptProcessor (event fromSp).
  const state = { visible: true, failed: false, frame: 0, sdlCalls: 0, spCalls: 0, inHandler: 0, overlap: 0 };
  const timers = new Map(), timeouts = new Map(), modes = [];
  let resumeFails = opts.resumeFails || 0;
  let nextTimer = 1, now = 0;
  const Processor = loadProcessor();
  function node(name, extra) {
    return Object.assign({ name, connect(d) { log.push(name + '→' + d.name); return d; }, disconnect() { log.push(name + ' unplugged'); } }, extra);
  }
  const ctx = {
    state: opts.ctxState || 'running', sampleRate: 44100, currentTime: 1, destination: { name: 'speakers' },
    audioWorklet: { addModule(url) { log.push('addModule'); return opts.addModule ? opts.addModule(url) : Promise.resolve(); } },
    createGain() {
      return node('gain', { gain: { value: 1, setValueAtTime(v) { log.push('gain ' + v); }, linearRampToValueAtTime(v, t) { log.push('gain → ' + v + ' by ' + (t - 1).toFixed(2)); } } });
    },
    suspend() {
      log.push('suspend');
      if (opts.suspend) return opts.suspend(ctx);
      ctx.state = 'suspended';
      return Promise.resolve();
    },
    resume() {
      log.push('resume');
      if (opts.resume) return opts.resume(ctx);
      if (resumeFails > 0) { resumeFails--; return Promise.reject(new Error('InvalidStateError')); }
      ctx.state = 'running';
      return Promise.resolve();
    }
  };
  const sdl = { audioContext: ctx, audio: {} };
  // SDL's handler as the th08-web glue has it: it reads currentOutputBuffer's channels and
  // throws when a channel is not 1024 frames. Here it writes a running frame counter.
  function sdlHandler(e) {
    state.sdlCalls++;
    if (e.fromSp) state.spCalls++;
    if (state.inHandler++) state.overlap++;
    try {
      log.push(e.fromSp ? 'handler (sp)' : 'handler');
      if (opts.handler) opts.handler(e, state, audio);
      const b = e.outputBuffer, L = b.getChannelData(0), R = b.getChannelData(1);
      if (L.length !== 1024) throw new Error('Web Audio output buffer length mismatch!');
      for (let j = 0; j < 1024; j++) { L[j] = state.frame; R[j] = -state.frame; state.frame++; }
    } finally { state.inHandler--; }
  }
  const sp = node('sp', { onaudioprocess: sdlHandler });
  sdl.audio.scriptProcessorNode = sp;
  const worklets = [];
  class AudioWorkletNode {
    constructor(c, name, o) {
      log.push('new AudioWorkletNode');
      if (opts.nodeThrows) throw new Error('no worklet node');
      Object.assign(this, node('worklet'));
      this.options = o;
      this.processor = new Processor(o);
      this.port = { postMessage: (m) => { log.push('post ' + m); this.processor.port.onmessage({ data: m }); } };
      this.alive = true;
      worklets.push(this);
    }
  }
  const env = {
    AudioWorkletNode, SharedArrayBuffer,
    setInterval(f, ms) { const id = nextTimer++; timers.set(id, f); log.push('pump every ' + ms + ' ms'); return id; },
    clearInterval(id) { if (timers.delete(id)) log.push('pump stopped'); else log.push('clearInterval ' + id); },
    setTimeout(f) { const id = nextTimer++; timeouts.set(id, f); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    now: () => now, moduleUrl: () => 'blob:processor', revokeUrl() {}
  };
  const fallbacks = [], reports = [], stuck = [];
  const host = { sdl: () => sdl, failed: () => state.failed, visible: () => state.visible, choice: opts.choice,
    onFallback(r) { fallbacks.push(r); log.push('fallback'); }, onModeChange(m) { modes.push(m); },
    onStuck(on) { stuck.push(on); },
    report(kind, level, message) { reports.push(kind + ' ' + level + ' ' + message); } };
  // One callback of SDL's ScriptProcessor (a real browser may call it even when unplugged).
  const spEvent = () => ({ fromSp: true, outputBuffer: { numberOfChannels: opts.channels || 2, length: 1024,
    getChannelData: () => new Float32Array(1024) } });
  function spTick() { if (sp.onaudioprocess) sp.onaudioprocess(spEvent()); }
  const audio = TH08Audio.create(env, host);
  return {
    audio, log, state, ctx, sdl, sp, sdlHandler, worklets, fallbacks, reports, stuck, timers, timeouts, modes, spTick,
    fireTimeouts() { for (const [id, f] of [...timeouts]) { timeouts.delete(id); f(); } },
    // The browser's audio side for `ms`: every live processor plays its 128-frame quanta
    // (while the context runs), SDL's ScriptProcessor asks for 1024 frames if it has a handler.
    // Returns the left samples the newest worklet played.
    audioRuns(ms) {
      const out = [];
      if (ctx.state !== 'running') return out;
      for (let q = 0; q < Math.round(ms * 44.1 / 128); q++) {
        for (const w of worklets) {
          if (!w.alive) continue;
          const o = [new Float32Array(128), new Float32Array(128)];
          w.alive = w.processor.process([], [o], {});
          if (w === worklets[worklets.length - 1]) out.push(...o[0]);
        }
      }
      for (let k = 0; k < Math.round(ms * 44.1 / 1024); k++) spTick();
      return out;
    },
    pump(times = 1, ms = 20) { for (let i = 0; i < times; i++) { now += ms; for (const f of [...timers.values()]) f(); } },
    advance(ms) { now += ms; },
    // Lets queued work finish; SDL's ScriptProcessor calls back once in between (an attach
    // waits for one callback to learn SDL's channel count).
    async settle() {
      await new Promise((r) => setTimeout(r, 0));
      spTick();
      await new Promise((r) => setTimeout(r, 0));
    },
    ring() { const w = worklets[worklets.length - 1]; return new Int32Array(w.options.processorOptions.index); }
  };
}

const PREFILL = ['handler', 'handler', 'handler', 'handler'];   // 4 × 1024 = TARGET
const tick = () => new Promise((res) => setTimeout(res, 0));
const never = () => new Promise(() => {});
// 'done' if p settles within ms, else 'hung'.
const within = (p, ms = 50) => Promise.race([p.then(() => 'done'), new Promise((res) => setTimeout(() => res('hung'), ms))]);
// A rig with the worklet attached (by default: a running context, SDL in stereo). Tests that
// must step in during the attach use rig() themselves.
async function attached(opts) {
  const r = rig(opts);
  r.audio.ready();
  await r.settle();
  return r;
}

module.exports = { rig, attached, PREFILL, tick, never, within };

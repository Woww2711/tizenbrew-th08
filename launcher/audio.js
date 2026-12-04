'use strict';
// SDL's music and sound effects through an AudioWorklet instead of SDL's ScriptProcessor,
// which crackles on the TV at every buffer size. A timer on the page (every PUMP_MS) calls
// SDL's own audio handler with a 1024-frame stand-in buffer until TARGET frames wait in two
// shared rings (left, right); an AudioWorklet processor plays them on the audio thread. A
// failure before the worklet is heard puts SDL's ScriptProcessor back ("đường cũ"); after
// the runtime failed, nothing calls SDL any more. ES5, except the processor source (marked).
var TH08Audio = (function () {
  var QUANTUM = 1024;            // frames per SDL handler call (SDL's ScriptProcessor buffer size)
  var RING = 16384;              // frames per channel ring; a power of two (index & MASK)
  var MASK = RING - 1;
  var TARGET = 4096;             // frames kept queued (~93 ms at 44.1 kHz)
  var PUMP_MS = 20;
  var FADE_S = 0.05;
  var NAME = 'th08-sdl-output';
  var KEY = 'th08.audio';        // localStorage: 'sp' = SDL's ScriptProcessor, anything else = worklet
  // Int32 slots shared with the processor. The page writes only WRITE and EPOCH; the
  // processor owns everything else. The counters belong to one period (a minute on the
  // page): QUANTA (render quanta played), UNDER (quanta short of data, fully or partly
  // silent), MISSING (frames played as silence), BURSTS (runs of consecutive short quanta,
  // counted when a run starts), LONGEST (longest run), MIN_FILL (fewest frames queued when a
  // quantum started). The page ends a period by reading them and adding 1 to EPOCH; at its
  // next quantum the processor sees EPOCH != SEEN and clears them, RUN included: a burst
  // that spans the end of a period counts again in the new one, its length from there.
  var S = { WRITE: 0, READ: 1, RUN: 2, QUANTA: 3, UNDER: 4, MISSING: 5, BURSTS: 6, LONGEST: 7, MIN_FILL: 8,
    EPOCH: 9, SEEN: 10 };
  var SLOTS = 11, NO_MIN = 0x7fffffff;

  // Frames queued between a write and a read index. Both are Int32 that only grow and wrap
  // past 2^31 (to negative) and 2^32 (to 0): the 32-bit difference stays right across both.
  function queued(w, r) { return (w - r) | 0; }
  // How many handler calls bring `q` queued frames up to `target` without passing `ring`.
  function pumpCalls(q, target, ring) {
    if (q < 0 || q > ring) return 0;
    var n = 0;
    while (q < target && q + QUANTUM <= ring) { q += QUANTUM; n++; }
    return n;
  }

  // One render quantum on the audio thread: plays what is queued (at most outL.length frames),
  // silence for the rest, and counts the shortfall. Part of PROCESSOR_SOURCE (via toString).
  function readQuantum(I, L, R, outL, outR) {
    var epoch = Atomics.load(I, S.EPOCH);
    if (Atomics.load(I, S.SEEN) !== epoch) {         // the page took the numbers: a new period
      Atomics.store(I, S.QUANTA, 0);
      Atomics.store(I, S.UNDER, 0);
      Atomics.store(I, S.MISSING, 0);
      Atomics.store(I, S.BURSTS, 0);
      Atomics.store(I, S.LONGEST, 0);
      Atomics.store(I, S.RUN, 0);
      Atomics.store(I, S.MIN_FILL, NO_MIN);
      Atomics.store(I, S.SEEN, epoch);               // last: the page reads the counters only once SEEN = EPOCH
    }
    var n = outL.length, mask = L.length - 1;
    var r = Atomics.load(I, S.READ), w = Atomics.load(I, S.WRITE), q = (w - r) | 0;
    if (q < 0 || q > L.length) { r = w; q = 0; }     // impossible indices: drop them, play silence
    if (q < Atomics.load(I, S.MIN_FILL)) Atomics.store(I, S.MIN_FILL, q);
    var take = q < n ? q : n;
    for (var k = 0; k < n; k++) {
      var j = (r + k) & mask;
      outL[k] = k < take ? L[j] : 0;
      if (outR) outR[k] = k < take ? R[j] : 0;
    }
    Atomics.store(I, S.READ, (r + take) | 0);
    Atomics.add(I, S.QUANTA, 1);
    if (take === n) { Atomics.store(I, S.RUN, 0); return; }
    Atomics.add(I, S.UNDER, 1);
    Atomics.add(I, S.MISSING, n - take);
    var run = Atomics.add(I, S.RUN, 1) + 1;
    if (run === 1) Atomics.add(I, S.BURSTS, 1);
    if (run > Atomics.load(I, S.LONGEST)) Atomics.store(I, S.LONGEST, run);
  }

  // ES5-EXCEPTION-BEGIN
  // The AudioWorklet processor's source. The AudioWorklet scope (Chrome 66+) needs a class
  // that extends AudioWorkletProcessor: this string is the one place in the TV code with
  // newer syntax (test/service.test.js checks the rest of this file). 'stop' makes process()
  // return false, so the processor ends; it is not proof that it has (the page then makes
  // new rings for the next attach anyway).
  var PROCESSOR_SOURCE = 'var S = ' + JSON.stringify(S) + ', NO_MIN = ' + NO_MIN + ';\n' + readQuantum.toString() + '\n' +
    'class TH08SdlOutput extends AudioWorkletProcessor {\n' +
    '  constructor(options) {\n' +
    '    super();\n' +
    '    var p = options.processorOptions, self = this;\n' +
    '    this.L = new Float32Array(p.left);\n' +
    '    this.R = new Float32Array(p.right);\n' +
    '    this.I = new Int32Array(p.index);\n' +
    '    this.stopped = false;\n' +
    '    this.port.onmessage = function (e) { if (e.data === \'stop\') self.stopped = true; };\n' +
    '  }\n' +
    '  process(inputs, outputs) {\n' +
    '    if (this.stopped) return false;\n' +
    '    readQuantum(this.I, this.L, this.R, outputs[0][0], outputs[0][1]);\n' +
    '    return true;\n' +
    '  }\n' +
    '}\n' +
    'registerProcessor(' + JSON.stringify(NAME) + ', TH08SdlOutput);\n';
  // ES5-EXCEPTION-END

  // The menu's choice, 'worklet' (default) or 'sp'. Storage that is missing or throws must
  // never break the sound: storage is a function so that even reaching it is inside try.
  function readChoice(storage) {
    try { return storage().getItem(KEY) === 'sp' ? 'sp' : 'worklet'; } catch (e) { return 'worklet'; }
  }
  function writeChoice(storage, choice) {
    try { storage().setItem(KEY, choice); return true; } catch (e) { return false; }
  }

  function msg(e) { return e && e.message ? e.message : String(e); }
  function round1(x) { return Math.round(x * 10) / 10; }
  function quietly(fn) { try { fn(); } catch (e) { /* unplugging what is already unplugged */ } }

  function browserEnv() {
    return { AudioWorkletNode: window.AudioWorkletNode, SharedArrayBuffer: window.SharedArrayBuffer,
      setInterval: function (f, ms) { return window.setInterval(f, ms); },
      clearInterval: function (id) { window.clearInterval(id); },
      setTimeout: function (f, ms) { return window.setTimeout(f, ms); },
      clearTimeout: function (id) { window.clearTimeout(id); },
      now: function () { return performance.now(); },
      moduleUrl: function (src) { return URL.createObjectURL(new Blob([src], { type: 'application/javascript' })); },
      revokeUrl: function (url) { URL.revokeObjectURL(url); } };
  }

  return { browserEnv: browserEnv, readChoice: readChoice, writeChoice: writeChoice,
    queued: queued, pumpCalls: pumpCalls, readQuantum: readQuantum, PROCESSOR_SOURCE: PROCESSOR_SOURCE,
    NAME: NAME, KEY: KEY, S: S, SLOTS: SLOTS, NO_MIN: NO_MIN, QUANTUM: QUANTUM, RING: RING, TARGET: TARGET,
    PUMP_MS: PUMP_MS };
})();

if (typeof module === 'object' && module.exports) module.exports = TH08Audio;

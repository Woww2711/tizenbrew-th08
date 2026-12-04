'use strict';
const test = require('node:test');
const assert = require('node:assert');
const TH08Audio = require('../launcher/audio.js');

const { S, RING, TARGET, QUANTUM } = TH08Audio;

// Runs PROCESSOR_SOURCE the way the AudioWorklet scope does: AudioWorkletProcessor gives
// `port`, registerProcessor records the class.
function loadProcessor(atomics = Atomics) {
  const registered = {};
  class AudioWorkletProcessor { constructor() { this.port = { onmessage: null }; } }
  new Function('AudioWorkletProcessor', 'registerProcessor', 'Atomics', TH08Audio.PROCESSOR_SOURCE)(
    AudioWorkletProcessor, (name, cls) => { registered[name] = cls; }, atomics);
  return registered;
}

// Rings like the page makes them; `frames` queued from index `at`: left = 1000 + i, right = -i.
function rings(at, frames, ring = RING) {
  const left = new SharedArrayBuffer(ring * 4), right = new SharedArrayBuffer(ring * 4), index = new SharedArrayBuffer(TH08Audio.SLOTS * 4);
  const L = new Float32Array(left), R = new Float32Array(right), I = new Int32Array(index);
  for (let i = 0; i < frames; i++) { L[(at + i) & (ring - 1)] = 1000 + i; R[(at + i) & (ring - 1)] = -i; }
  I[S.READ] = at;
  I[S.WRITE] = (at + frames) | 0;
  I[S.MIN_FILL] = TH08Audio.NO_MIN;
  return { L, R, I, options: { processorOptions: { left, right, index } } };
}
function play(proc, n = 128) {
  const out = [new Float32Array(n).fill(9), new Float32Array(n).fill(9)];
  const more = proc.process([], [out], {});
  return { more, left: Array.from(out[0]), right: Array.from(out[1]) };
}
const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);

test('queued frames stay right when the Int32 indices wrap past 2^31 and 2^32', () => {
  assert.equal(TH08Audio.queued(5000, 1000), 4000);
  assert.equal(TH08Audio.queued((0x7fffff00 + 4096) | 0, 0x7fffff00), 4096);   // write wrapped to negative
  assert.equal(TH08Audio.queued(100, -100), 200);                                 // -1 → 0 (2^32)
  assert.equal(TH08Audio.queued(1000, 5000), -4000, 'a read ahead of the write is negative, never huge');
  assert.equal((0x7fffff00 + 300) & (RING - 1), ((0x7fffff00 + 300) | 0) & (RING - 1), 'ring position is the same either side of the wrap');
});

test('the pump plans whole handler calls up to the target, never past the ring', () => {
  assert.equal(TH08Audio.pumpCalls(0, TARGET, RING), TARGET / QUANTUM);
  assert.equal(TH08Audio.pumpCalls(3000, TARGET, RING), 2, '3000 → 4024 → 5048');
  assert.equal(TH08Audio.pumpCalls(TARGET, TARGET, RING), 0);
  assert.equal(TH08Audio.pumpCalls(15000, RING, RING), 1, '15000 + 1024 fits, + 2048 would not');
  assert.equal(TH08Audio.pumpCalls(RING - 100, RING, RING), 0);
  assert.equal(TH08Audio.pumpCalls(-5, TARGET, RING), 0, 'impossible indices: no calls');
  assert.equal(TH08Audio.pumpCalls(RING + 1, TARGET, RING), 0);
});

test('the processor source registers one processor that plays both channels in order', () => {
  const procs = loadProcessor();
  assert.deepEqual(Object.keys(procs), [TH08Audio.NAME]);
  const r = rings(0, 300);
  const proc = new procs[TH08Audio.NAME](r.options);
  let o = play(proc);
  assert.equal(o.more, true);
  assert.deepEqual(o.left, range(1000, 128));
  assert.deepEqual(o.right, range(0, 128).map((i) => -i || 0));
  o = play(proc);
  assert.deepEqual(o.left, range(1128, 128));
  assert.equal(r.I[S.READ], 256);
  assert.equal(r.I[S.QUANTA], 2);
  assert.equal(r.I[S.UNDER], 0);
  assert.equal(r.I[S.MIN_FILL], 172, 'fewest queued at a quantum start: 300 - 128');
});

test('a short quantum plays what there is, then silence, and counts the burst', () => {
  const procs = loadProcessor();
  const r = rings(0, 100);
  const proc = new procs[TH08Audio.NAME](r.options);
  let o = play(proc);
  assert.deepEqual(o.left, range(1000, 100).concat(new Array(28).fill(0)));
  assert.deepEqual(o.right.slice(100), new Array(28).fill(0));
  assert.deepEqual([r.I[S.UNDER], r.I[S.MISSING], r.I[S.BURSTS], r.I[S.LONGEST], r.I[S.MIN_FILL]], [1, 28, 1, 1, 100]);
  play(proc); play(proc);                                   // the same burst goes on
  assert.deepEqual([r.I[S.UNDER], r.I[S.MISSING], r.I[S.BURSTS], r.I[S.LONGEST], r.I[S.MIN_FILL]], [3, 28 + 256, 1, 3, 0]);
  for (let i = 0; i < 256; i++) r.L[(100 + i) & (RING - 1)] = 1;
  r.I[S.WRITE] = 356;
  play(proc); play(proc);                                   // data again: the burst ends
  assert.equal(r.I[S.RUN], 0);
  play(proc);                                               // a new burst
  assert.deepEqual([r.I[S.UNDER], r.I[S.BURSTS], r.I[S.LONGEST], r.I[S.QUANTA]], [4, 2, 3, 6]);
});

test('a new period (EPOCH + 1 by the page) clears the counters; a burst spanning it counts again from there', () => {
  const procs = loadProcessor();
  const r = rings(0, 0);
  const proc = new procs[TH08Audio.NAME](r.options);
  for (let i = 0; i < 10; i++) play(proc);                  // one burst of 10 short quanta
  assert.deepEqual([r.I[S.UNDER], r.I[S.BURSTS], r.I[S.LONGEST], r.I[S.RUN]], [10, 1, 10, 10]);
  Atomics.add(r.I, S.EPOCH, 1);                             // the page took the numbers
  assert.equal(r.I[S.BURSTS], 1, 'the page never writes the counters itself');
  play(proc);                                               // the same burst goes on
  assert.deepEqual([r.I[S.QUANTA], r.I[S.UNDER], r.I[S.MISSING], r.I[S.BURSTS], r.I[S.LONGEST], r.I[S.MIN_FILL]],
    [1, 1, 128, 1, 1, 0], 'counted once in the new period, its length restarted');
  play(proc);
  assert.deepEqual([r.I[S.BURSTS], r.I[S.LONGEST]], [1, 2]);
  Atomics.add(r.I, S.EPOCH, 1);
  for (let i = 0; i < 300; i++) r.L[i] = 1;
  r.I[S.WRITE] = r.I[S.READ] + 300;
  play(proc);                                               // data: a period with no burst
  assert.deepEqual([r.I[S.QUANTA], r.I[S.UNDER], r.I[S.BURSTS], r.I[S.LONGEST], r.I[S.RUN], r.I[S.MIN_FILL]], [1, 0, 0, 0, 0, 300]);
});

test('a new period is published (SEEN) only after its counters are cleared', () => {
  // The page treats the counters as the new period's once SEEN = EPOCH: at that moment they
  // must already be cleared. Atomics.store is watched to see the counters when SEEN is written.
  let seenAt = null, I = null;
  const watched = Object.assign(Object.create(Atomics), {
    store(a, i, v) { const r = Atomics.store(a, i, v); if (a.buffer === I.buffer && i === S.SEEN) seenAt = [a[S.QUANTA], a[S.UNDER], a[S.BURSTS], a[S.LONGEST], a[S.MIN_FILL]]; return r; }
  });
  const procs = loadProcessor(watched);
  const r = rings(0, 0);
  I = r.I;
  const proc = new procs[TH08Audio.NAME](r.options);
  for (let i = 0; i < 5; i++) play(proc);                   // the old period: 5 short quanta
  Atomics.add(r.I, S.EPOCH, 1);
  play(proc);
  assert.deepEqual(seenAt, [0, 0, 0, 0, TH08Audio.NO_MIN], 'nothing of the old period visible once SEEN = EPOCH');
  assert.deepEqual([r.I[S.QUANTA], r.I[S.UNDER], r.I[S.BURSTS], r.I[S.LONGEST]], [1, 1, 1, 1]);
});

test('the processor reads across the 2^31 and 2^32 wraps of its indices', () => {
  const procs = loadProcessor();
  for (const at of [0x7fffffff - 50, -60]) {
    const r = rings(at, 256);
    const proc = new procs[TH08Audio.NAME](r.options);
    assert.deepEqual(play(proc).left, range(1000, 128));
    assert.deepEqual(play(proc).left, range(1128, 128));
    assert.equal(r.I[S.READ], r.I[S.WRITE]);
    assert.equal(r.I[S.UNDER], 0, String(at));
  }
});

test('impossible indices (more than a ring queued, or read ahead of write) play silence and resync', () => {
  const procs = loadProcessor();
  for (const [at, frames] of [[0, RING + 1024], [5000, -10]]) {
    const r = rings(at, Math.max(frames, 0));
    r.I[S.WRITE] = (at + frames) | 0;
    const proc = new procs[TH08Audio.NAME](r.options);
    assert.deepEqual(play(proc).left, new Array(128).fill(0));
    assert.equal(r.I[S.READ], r.I[S.WRITE], 'read moved to write');
    assert.equal(r.I[S.UNDER], 1);
  }
});

test("'stop' ends the processor: process() returns false", () => {
  const procs = loadProcessor();
  const r = rings(0, 1000);
  const proc = new procs[TH08Audio.NAME](r.options);
  assert.equal(play(proc).more, true);
  proc.port.onmessage({ data: 'something else' });
  assert.equal(play(proc).more, true);
  proc.port.onmessage({ data: 'stop' });
  assert.equal(play(proc).more, false);
  assert.equal(r.I[S.READ], 256, 'a stopped processor reads nothing more');
});

test('the menu choice survives missing or throwing storage', () => {
  const store = {};
  const ok = () => ({ getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } });
  assert.equal(TH08Audio.readChoice(ok), 'worklet');
  assert.equal(TH08Audio.writeChoice(ok, 'sp'), true);
  assert.equal(TH08Audio.readChoice(ok), 'sp');
  store[TH08Audio.KEY] = 'garbage';
  assert.equal(TH08Audio.readChoice(ok), 'worklet');
  const throwing = () => { throw new Error('SecurityError'); };
  assert.equal(TH08Audio.readChoice(throwing), 'worklet');
  assert.equal(TH08Audio.writeChoice(throwing, 'sp'), false);
  const broken = () => ({ getItem() { throw new Error('quota'); }, setItem() { throw new Error('quota'); } });
  assert.equal(TH08Audio.readChoice(broken), 'worklet');
  assert.equal(TH08Audio.writeChoice(broken, 'worklet'), false);
});

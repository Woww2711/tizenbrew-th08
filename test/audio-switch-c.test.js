'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { rig } = require('./audio-fake.js');

const PREFILL = ['handler', 'handler', 'handler', 'handler'];
const tick = () => new Promise((res) => setTimeout(res, 0));
const never = () => new Promise(() => {});
const within = (p, ms = 50) => Promise.race([p.then(() => 'done'), new Promise((res) => setTimeout(() => res('hung'), ms))]);

async function attached(opts) {
  const r = rig(opts);
  r.audio.ready();
  await r.settle();
  return r;
}

test('a context someone else suspended and resumed later: ready() restarts the pump, frames in order', async () => {
  const r = await attached();
  r.ctx.state = 'suspended';                            // someone else
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true; await r.audio.shown();
  assert.equal(r.timers.size, 0, 'no pump into a suspended context');
  r.ctx.state = 'running';                              // someone else resumed it
  r.audio.ready();
  await r.settle();
  assert.equal(r.timers.size, 1, 'the pump runs again');
  const played = [];
  for (let i = 0; i < 100; i++) { played.push(...r.audioRuns(20)); r.pump(); }
  assert.ok(played.length > 50000);
  assert.ok(played.every((v, i) => v === played[0] + i), 'no gap, no repeat');
  assert.ok(played[0] > 1024, 'SDL\'s frames, not silence');
});

test('resume() that never settles does not wedge the queue: a switch to SP still completes', async () => {
  const r = await attached({ resume: never });
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true;
  const shown = r.audio.shown();
  await tick();
  r.fireTimeouts();                                     // the resume timeout
  assert.equal(await within(shown), 'done');
  assert.ok(r.reports.some((m) => /resume timed out/.test(m)), r.reports.join('|'));
  r.log.length = 0;
  assert.equal(await within(r.audio.setMode('sp')), 'done');
  assert.deepEqual(r.log.filter((l) => l !== 'resume'), ['pump stopped', 'post stop', 'worklet unplugged', 'gain unplugged', 'sp→speakers'].filter((l) => l !== 'pump stopped'));
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  assert.equal(r.audio.mode(), 'sp');
});

test('resume(): called again only after the earlier one was rejected', async () => {
  const r = await attached({ resume: never });
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true;
  const shown = r.audio.shown();
  await tick();
  r.fireTimeouts();
  await within(shown);
  r.audio.ready(); await tick(); r.fireTimeouts(); await tick();
  r.audio.ready(); await tick(); r.fireTimeouts(); await tick();
  assert.equal(r.log.filter((l) => l === 'resume').length, 1, 'the pending resume() is not repeated');
});

test('addModule that never settles: fallback and banner after 5 s; a retry does not register twice', async () => {
  let calls = 0;
  const r = rig({ addModule: () => { calls++; return never(); } });
  r.audio.ready();
  await r.settle();
  r.fireTimeouts();
  await r.settle();
  assert.deepEqual(r.fallbacks, ['addModule: timed out after 5 s']);
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  const done = r.audio.setMode('worklet');
  await tick();
  r.fireTimeouts();
  assert.equal(await within(done), 'done');
  assert.equal(calls, 1, 'one pending addModule per context');
  assert.equal(r.fallbacks.length, 2);
});

test('addModule rejecting after a timeout lets a later retry register again', async () => {
  let calls = 0, reject;
  const r = rig({ addModule: () => { calls++; return calls === 1 ? new Promise((_, rej) => { reject = rej; }) : Promise.resolve(); } });
  r.audio.ready();
  await r.settle();
  r.fireTimeouts();
  await r.settle();
  reject(new Error('late'));
  await tick();
  const done = r.audio.setMode('worklet');
  await r.settle();
  await done;
  assert.equal(calls, 2);
  assert.equal(r.audio.mode(), 'worklet');
});

test('suspend() timing out: ring kept, not ours yet; a late resolve while hidden empties the ring and records ownership', async () => {
  let finish;
  const r = await attached({ suspend: (ctx) => new Promise((res) => { finish = () => { ctx.state = 'suspended'; res(); }; }) });
  r.audioRuns(40); r.pump();
  const I = r.ring();
  r.state.visible = false;
  const hid = r.audio.hidden();
  await tick();
  r.fireTimeouts();
  await hid;
  assert.equal(r.timers.size, 0, 'the pump is stopped');
  assert.ok(I[1] !== I[0] && ((I[0] - I[1]) | 0) > 0, 'ring not reset while the context may still play');
  assert.ok(r.reports.some((m) => /suspend timed out/.test(m)), r.reports.join('|'));
  finish();
  await tick(); await tick();
  assert.equal(I[0], I[1], 'reset now that the context is suspended');
  r.log.length = 0;
  r.state.visible = true;
  await r.audio.shown();
  assert.deepEqual(r.log, [...PREFILL, 'resume', 'pump every 20 ms'], 'ours: resumed');
  assert.equal(r.ctx.state, 'running');
});

test('suspend() resolving late after the page is visible again: the normal show path (prefill, resume, pump)', async () => {
  let finish;
  const r = await attached({ suspend: (ctx) => new Promise((res) => { finish = () => { ctx.state = 'suspended'; res(); }; }) });
  r.state.visible = false;
  const hid = r.audio.hidden();
  await tick();
  r.fireTimeouts();
  await hid;
  r.state.visible = true;
  await r.audio.shown();
  r.log.length = 0;
  finish();
  await r.settle(); await r.settle();
  assert.ok(r.log.includes('resume'), r.log.join('|'));
  assert.equal(r.ctx.state, 'running');
  assert.equal(r.timers.size, 1);
  const played = [];
  for (let i = 0; i < 50; i++) { played.push(...r.audioRuns(20)); r.pump(); }
  assert.ok(played.every((v, i) => v === played[0] + i), 'no stale frames, no gap');
});

test('a choice of SP while addModule is pending: no probe is installed, the queue is not held', async () => {
  let release;
  const r = rig({ addModule: () => new Promise((res) => { release = res; }) });
  r.audio.ready();
  await r.settle();
  let finished = false;
  const done = r.audio.setMode('sp').then(() => { finished = true; });
  release();
  await tick(); await tick();
  assert.equal(r.sp.onaudioprocess, r.sdlHandler, 'no probe on SDL\'s callback');
  assert.ok(finished, 'nothing waits for a callback');
  await done;
});

test('SDL replacing its context while the old addModule is pending: the old failure sets nothing', async () => {
  let rejectOld;
  const r = rig({ addModule: () => new Promise((_, rej) => { rejectOld = rej; }) });
  r.audio.ready();
  await r.settle();
  const ctx2 = Object.assign({}, r.ctx, { audioWorklet: { addModule() { r.log.push('addModule 2'); return Promise.resolve(); } } });
  const sp2 = { name: 'sp', connect() {}, disconnect() { r.log.push('sp2 unplugged'); }, onaudioprocess: r.sdlHandler };
  r.sdl.audioContext = ctx2;
  r.sdl.audio.scriptProcessorNode = sp2;
  rejectOld(new Error('old context closed'));
  await tick(); await tick();
  assert.deepEqual(r.fallbacks, [], 'no banner for an old attach');
  assert.equal(r.audio.stats(false).broken, null);
  r.audio.ready();
  await tick(); await tick();
  sp2.onaudioprocess({ fromSp: true, outputBuffer: { numberOfChannels: 2, length: 1024, getChannelData: () => new Float32Array(1024) } });
  await tick(); await tick();
  assert.equal(r.audio.mode(), 'worklet', 'the new context attached');
  assert.ok(r.log.includes('addModule 2'));
});

test('a change of plan while the channel probe waits drops the probe at once', async () => {
  const r = rig();
  r.audio.ready();
  await tick(); await tick();                           // addModule done, the probe waits for SDL's callback
  assert.notEqual(r.sp.onaudioprocess, r.sdlHandler);
  const done = r.audio.setMode('sp');
  assert.equal(await within(done), 'done', 'the queue is not held for 2 s');
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  assert.deepEqual(r.fallbacks, []);
  r.fireTimeouts();                                     // the probe's 2 s timer is gone
  await r.settle();
  assert.deepEqual(r.fallbacks, []);
  assert.equal(r.audio.mode(), 'sp');
});

function lateSuspend() {
  const h = {};
  h.opts = { suspend: (ctx) => new Promise((res) => { h.finish = () => { ctx.state = 'suspended'; res(); }; }) };
  return h;
}

test('a late suspend, the page visible again: the first frame played after the resume is a new one', async () => {
  const h = lateSuspend();
  const r = await attached(h.opts);
  r.audioRuns(40); r.pump();
  r.state.visible = false;
  const hid = r.audio.hidden();
  await tick();
  r.fireTimeouts();
  await hid;
  r.state.visible = true;
  await r.audio.shown();
  const before = r.state.frame;                         // everything produced so far predates the suspend
  h.finish();
  await r.settle(); await r.settle();
  assert.equal(r.ctx.state, 'running');
  const played = [];
  for (let i = 0; i < 20; i++) { played.push(...r.audioRuns(20)); r.pump(); }
  assert.ok(played[0] >= before, 'no frame from before the suspend: ' + played[0] + ' < ' + before);
  assert.ok(played.every((v, i) => v === played[0] + i));
});

test('a late resume resolving after the next hide: the context is suspended again, ours; the next show plays', async () => {
  let calls = 0, finish;
  const r = await attached({ resume: (ctx) => {
    if (++calls > 1) { ctx.state = 'running'; return Promise.resolve(); }
    return new Promise((res) => { finish = () => { ctx.state = 'running'; res(); }; });
  } });
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true;
  const shown = r.audio.shown();
  await tick();
  r.fireTimeouts();
  await shown;                                          // the resume timed out
  r.state.visible = false; await r.audio.hidden();
  r.log.length = 0;
  finish();
  await r.settle(); await r.settle();
  assert.deepEqual(r.log.filter((l) => l === 'suspend'), ['suspend']);
  assert.equal(r.ctx.state, 'suspended', 'not left running while hidden');
  r.state.visible = true;
  await r.audio.shown();
  assert.equal(r.log.filter((l) => l === 'resume').length, 1, 'ours: resumed on the next show');
  assert.equal(r.ctx.state, 'running');
  const played = [];
  for (let i = 0; i < 20; i++) { played.push(...r.audioRuns(20)); r.pump(); }
  assert.ok(played.every((v, i) => v === played[0] + i));
});

test('a late suspend of a context SDL no longer has records no ownership', async () => {
  const h = lateSuspend();
  const r = await attached(h.opts);
  r.state.visible = false;
  const hid = r.audio.hidden();
  await tick();
  r.fireTimeouts();
  await hid;
  const ctx2 = Object.assign({}, r.ctx, { state: 'running', audioWorklet: { addModule() { return Promise.resolve(); } } });
  r.sdl.audioContext = ctx2;
  r.state.visible = true;
  r.log.length = 0;
  h.finish();
  await r.settle(); await r.settle();
  r.audio.ready();
  await r.settle(); await r.settle();
  assert.ok(!r.log.includes('resume'), 'the old context was not made ours: ' + r.log.join('|'));
});

test('SDL moving to a new node while the probe waits: the probe and its timer go at once', async () => {
  const r = rig();
  r.audio.ready();
  await tick(); await tick();
  assert.equal(r.timeouts.size, 1, 'the probe\'s timer');
  const sp2 = { name: 'sp', connect() {}, disconnect() {}, onaudioprocess: r.sdlHandler };
  r.sdl.audio.scriptProcessorNode = sp2;
  r.audio.ready();
  assert.equal(r.timeouts.size, 0, 'no timer left on the clock');
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
});

test('timeouts of a command that is no longer current report nothing', async () => {
  const a = await attached({ resume: never });
  a.state.visible = false; await a.audio.hidden();
  a.state.visible = true;
  const shown = a.audio.shown();
  await tick();
  a.audio.runtimeFailed();
  a.fireTimeouts();
  await within(shown);
  assert.ok(!a.reports.some((m) => /timed out/.test(m)), a.reports.join('|'));
  const b = await attached({ suspend: () => never() });
  b.state.visible = false;
  const hid = b.audio.hidden();
  await tick();
  b.audio.runtimeFailed();
  b.fireTimeouts();
  await within(hid);
  assert.ok(!b.reports.some((m) => /timed out/.test(m)), b.reports.join('|'));
});

test('a second hide while our suspend() is still pending does not call suspend() again', async () => {
  const h = lateSuspend();
  const r = await attached(h.opts);
  r.state.visible = false;
  const hid = r.audio.hidden();
  await tick();
  r.fireTimeouts();
  await hid;
  await r.audio.hidden();
  assert.equal(r.log.filter((l) => l === 'suspend').length, 1);
  h.finish();
  await r.settle(); await r.settle();
  assert.equal(r.ctx.state, 'suspended');
  assert.equal(r.ring()[0], r.ring()[1], 'ring reset, context ours');
});

test('a resume rejecting late, after the runtime failed, reports nothing', async () => {
  let reject;
  const r = await attached({ resume: () => new Promise((_, rej) => { reject = rej; }) });
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true;
  const shown = r.audio.shown();
  await tick();
  r.fireTimeouts();                                     // the resume timed out
  await shown;
  r.audio.runtimeFailed();
  r.reports.length = 0;
  reject(new Error('late boom'));
  await tick(); await tick();
  assert.deepEqual(r.reports, []);
});

test('a suspend rejecting after the menu chose SP reports nothing', async () => {
  let reject;
  const r = await attached({ suspend: () => new Promise((_, rej) => { reject = rej; }) });
  r.state.visible = false;
  const hid = r.audio.hidden();
  await tick();
  const sp = r.audio.setMode('sp');
  reject(new Error('late boom'));
  await hid; await sp;
  assert.ok(!r.reports.some((m) => /suspend failed/.test(m)), r.reports.join('|'));
  assert.equal(r.audio.mode(), 'sp');
});

test('a cancelled probe is no error: node gone and back before it is handled, nothing is broken, the next ready() attaches', async () => {
  const r = rig();
  r.audio.ready();
  await tick(); await tick();                           // the probe waits
  const node = r.sdl.audio.scriptProcessorNode;
  r.sdl.audio.scriptProcessorNode = undefined;
  r.audio.ready();                                      // cancels the probe
  r.sdl.audio.scriptProcessorNode = node;               // back before the cancellation is handled
  await tick(); await tick();
  assert.deepEqual(r.fallbacks, [], 'no banner');
  assert.equal(r.audio.stats(false).broken, null);
  r.audio.ready();
  await r.settle(); await r.settle();
  assert.equal(r.audio.mode(), 'worklet');
});

test('a late suspend while SDL\'s node is absent keeps the context ours; the show resumes it and plays', async () => {
  const h = lateSuspend();
  const r = await attached(h.opts);
  r.state.visible = false;
  const hid = r.audio.hidden();
  await tick();
  r.fireTimeouts();
  await hid;
  const node = r.sdl.audio.scriptProcessorNode;
  r.sdl.audio.scriptProcessorNode = undefined;
  h.finish();
  await r.settle(); await r.settle();
  r.sdl.audio.scriptProcessorNode = node;
  r.state.visible = true;
  r.log.length = 0;
  await r.audio.shown();
  assert.ok(r.log.includes('resume'), r.log.join('|'));
  assert.equal(r.ctx.state, 'running');
  const played = [];
  for (let i = 0; i < 20; i++) { played.push(...r.audioRuns(20)); r.pump(); }
  assert.ok(played.length > 10000 && played.every((v, i) => v === played[0] + i));
});

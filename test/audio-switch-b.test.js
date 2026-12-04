'use strict';
const test = require('node:test');
const assert = require('node:assert');
const TH08Audio = require('../launcher/audio.js');
const { rig } = require('./audio-fake.js');

const { S } = TH08Audio;
const PREFILL = ['handler', 'handler', 'handler', 'handler'];

async function attached(opts) {
  const r = rig(opts);
  r.audio.ready();
  await r.settle();
  return r;
}

test('a throw because the runtime failed: everything stops, SDL is never called again', async () => {
  const r = await attached({ handler(e, st) { if (st.armed) { st.failed = true; throw new Error('RuntimeError: Aborted'); } } });
  r.log.length = 0;
  r.state.armed = true;
  r.audioRuns(40);
  r.pump();
  assert.deepEqual(r.fallbacks, [], 'no fallback to a dead runtime');
  assert.equal(r.audio.mode(), 'off');
  assert.equal(r.sp.onaudioprocess, null);
  assert.ok(r.log.includes('sp unplugged'), 'SDL\'s ScriptProcessor unplugged by the abort itself');
  assert.ok(r.log.includes('worklet unplugged') && r.log.includes('gain unplugged'));
  assert.ok(!r.log.includes('sp→speakers'), 'no way back to SDL');
  const calls = r.state.sdlCalls;
  r.pump(5); r.audioRuns(200);
  await r.audio.setMode('sp'); await r.audio.setMode('worklet'); await r.audio.shown();
  r.audio.ready(); await r.settle();
  r.pump(5); r.audioRuns(200);
  assert.equal(r.state.sdlCalls, calls);
  assert.equal(r.sp.onaudioprocess, null);
});

test('the pump asks host.failed() before every SDL call', async () => {
  const r = await attached();
  const calls = r.state.sdlCalls;
  r.state.failed = true;
  r.audioRuns(40);
  r.pump();
  assert.equal(r.state.sdlCalls, calls, 'SDL was not called');
  assert.equal(r.audio.mode(), 'off');
  assert.deepEqual(r.fallbacks, []);
  assert.equal(r.sp.onaudioprocess, null);
});

test('runtimeFailed() from onAbort in the middle of a pump: no fallback, nothing more', async () => {
  const r = await attached({ handler(e, st, audio) { if (st.armed) { st.failed = true; audio.runtimeFailed(); throw new Error('Aborted'); } } });
  r.audioRuns(40);
  r.state.armed = true;                               // the abort happens inside SDL's handler
  r.pump();
  assert.deepEqual(r.fallbacks, []);
  assert.equal(r.audio.mode(), 'off');
  assert.equal(r.state.sdlCalls, 6, 'the channel probe + 4 prefill + the one that aborted');
});

test('an abort before any attach, context suspended: SDL\'s silence timer and callback are cleared', async () => {
  const r = rig({ ctxState: 'suspended' });
  r.sdl.audio.silenceTimer = 77;                      // the glue's timer for a suspended context
  r.audio.ready(); await r.settle();
  r.state.failed = true;
  r.audio.runtimeFailed();
  assert.deepEqual(r.log.filter((l) => l !== 'handler (sp)'), ['clearInterval 77', 'sp unplugged']);
  assert.equal(r.sdl.audio.silenceTimer, undefined);
  assert.equal(r.sp.onaudioprocess, null);
  assert.equal(r.audio.mode(), 'off');
});

test('hidden: pump stopped, context suspended by us, ring emptied; shown: prefill before resume', async () => {
  const r = await attached();
  r.audioRuns(40); r.pump();
  r.log.length = 0;
  r.state.visible = false;
  await r.audio.hidden();
  assert.deepEqual(r.log, ['pump stopped', 'suspend']);
  const I = r.ring();
  assert.equal(I[S.WRITE], I[S.READ], 'old frames dropped');
  r.log.length = 0;
  r.state.visible = true;
  await r.audio.shown();
  assert.deepEqual(r.log, [...PREFILL, 'resume', 'pump every 20 ms']);
  assert.equal(r.ctx.state, 'running');
});

test('a resume that fails keeps the context ours and the pump off; ready() tries again', async () => {
  const r = await attached({ resumeFails: 1 });
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true;
  r.log.length = 0;
  await r.audio.shown();
  assert.deepEqual(r.log, [...PREFILL, 'resume'], 'no pump while the context is suspended');
  assert.equal(r.ctx.state, 'suspended');
  assert.ok(r.reports.includes('audio-resume warn resume failed: InvalidStateError'));
  r.log.length = 0;
  r.audio.ready();                                     // the launcher calls it every second
  await r.settle();
  assert.deepEqual(r.log, ['resume', 'pump every 20 ms'], 'the ring was already full: no handler call');
  assert.equal(r.ctx.state, 'running');
  r.log.length = 0;
  await r.audio.shown();
  assert.ok(!r.log.includes('resume'), 'ours no more once resumed');
});

test('a context someone else suspended is not resumed by shown()', async () => {
  const r = await attached();
  r.ctx.state = 'suspended';
  r.state.visible = false;
  await r.audio.hidden();
  r.state.visible = true;
  r.log.length = 0;
  await r.audio.shown();
  assert.ok(!r.log.includes('resume'));
  assert.ok(!r.log.includes('suspend'));
  assert.ok(!r.log.includes('pump every 20 ms'), 'no pump into a suspended context');
});

test('periods: hidden time is no push gap; stats(true) ends a period; a burst spanning it counts again', async () => {
  const r = await attached();
  r.pump(3, 20);
  r.state.visible = false; await r.audio.hidden();
  r.advance(60000);
  r.state.visible = true; await r.audio.shown();
  r.pump(2, 25);
  assert.equal(r.audio.stats(false).maxPushGapMs, 25);
  r.audioRuns(500);                                     // no pumping: the ring runs dry, one burst
  let s = r.audio.stats(true);
  assert.ok(s.underruns > 0 && s.missing > 0);
  assert.deepEqual([s.bursts, s.longest, s.minFill], [1, s.underruns, 0]);
  s = r.audio.stats(false);
  assert.deepEqual([s.underruns, s.bursts, s.longest, s.calls, s.minFill], [0, 0, 0, 0, null], 'the new period reads as empty');
  assert.deepEqual([r.audio.stats(true).bursts, r.audio.stats(true).bursts], [0, 0], 'no period skipped before the processor ran');
  r.audioRuns(10);                                      // the same burst goes on: 3 quanta in this period
  s = r.audio.stats(false);
  assert.deepEqual([s.bursts, s.longest, s.underruns], [1, 3, 3], 'counted again, its length from the new period');
});

test('a hide while addModule is pending cancels that attach; the show attaches', async () => {
  let release;
  const r = rig({ addModule: () => new Promise((res) => { release = res; }) });
  r.audio.ready();
  await r.settle();
  r.state.visible = false;
  r.audio.hidden();
  release();
  await r.settle();
  assert.ok(!r.log.includes('new AudioWorkletNode'), 'stale: no worklet made');
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  r.state.visible = true;
  await r.audio.shown();
  await r.settle();
  assert.equal(r.audio.mode(), 'worklet');
  assert.equal(r.log.filter((l) => l === 'addModule').length, 1);
});

test('switching to SP while addModule is pending: no worklet', async () => {
  let release;
  const r = rig({ addModule: () => new Promise((res) => { release = res; }) });
  r.audio.ready();
  await r.settle();
  const done = r.audio.setMode('sp');
  release();
  await r.settle();
  await done;
  assert.ok(!r.log.includes('new AudioWorkletNode'));
  assert.equal(r.audio.mode(), 'sp');
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
});

test('no attach before SDL has its ScriptProcessor and a running context; SDL\'s silence timer is cleared', async () => {
  const r = rig({ ctxState: 'suspended' });
  r.audio.ready(); await r.settle();
  assert.deepEqual(r.log.filter((l) => l !== 'handler (sp)'), []);
  r.sdl.audio.silenceTimer = 77;
  r.ctx.state = 'running';
  r.audio.ready(); await r.settle();
  assert.deepEqual(r.log.filter((l) => l !== 'handler (sp)').slice(0, 4), ['addModule', 'new AudioWorkletNode', 'clearInterval 77', 'sp unplugged']);
  assert.equal(r.sdl.audio.silenceTimer, undefined);
  assert.equal(r.audio.mode(), 'worklet');
  const sp = rig({ choice: 'sp' });
  sp.audio.ready(); await sp.settle();
  assert.deepEqual(sp.log.filter((l) => l !== 'handler (sp)'), [], 'choice sp: SDL\'s path stays');
});

test('a hide and a show while addModule is pending: the stale continuation does nothing and holds nothing', async () => {
  let release;
  const r = rig({ addModule: () => new Promise((res) => { release = res; }) });
  r.audio.ready();
  await r.settle();
  let hDone = false, sDone = false;
  r.state.visible = false;
  const h = r.audio.hidden().then(() => { hDone = true; });
  r.state.visible = true;                               // wanted() is true again when addModule settles
  const s = r.audio.shown().then(() => { sDone = true; });
  release();
  await new Promise((res) => setTimeout(res, 0));
  await new Promise((res) => setTimeout(res, 0));
  assert.ok(hDone && sDone, 'the stale attach did not install a probe and hold the queue');
  await h; await s;
  await r.settle(); await r.settle();
  assert.equal(r.worklets.length, 1);
  assert.equal(r.log.filter((l) => l === 'addModule').length, 1);
  assert.equal(r.audio.mode(), 'worklet');
});

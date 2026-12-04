'use strict';
const test = require('node:test');
const assert = require('node:assert');
const TH08Audio = require('../launcher/audio.js');
const { rig } = require('./audio-fake.js');

const { S, TARGET } = TH08Audio;
const PREFILL = ['handler', 'handler', 'handler', 'handler'];   // 4 × 1024 = TARGET
const noSp = (log) => log.filter((l) => l !== 'handler (sp)');   // SDL's own callbacks while it plays

async function attached(opts) {
  const r = rig(opts);
  r.audio.ready();
  await r.settle();
  return r;
}

test('attach order: channel count seen, worklet made, SDL\'s ScriptProcessor off, prefill, plugged in with a fade, pump', async () => {
  const r = await attached();
  assert.deepEqual(r.log, ['addModule', 'handler (sp)', 'new AudioWorkletNode', 'sp unplugged', ...PREFILL,
    'worklet→gain', 'gain→speakers', 'gain 0', 'gain → 1 by 0.05', 'pump every 20 ms']);
  assert.equal(typeof r.sp.onaudioprocess, 'function');
  assert.notEqual(r.sp.onaudioprocess, r.sdlHandler, 'SDL\'s ScriptProcessor reaches only a stub');
  assert.equal(r.audio.mode(), 'worklet');
  assert.deepEqual(r.modes, ['worklet']);
  assert.deepEqual(r.worklets[0].options.outputChannelCount, [2]);
  assert.equal(r.ring()[S.WRITE], TARGET);
});

test('SDL\'s frames come out of the worklet in order; SDL is called by the pump only', async () => {
  const r = await attached();
  const fromSp = r.state.spCalls;
  const played = [];
  for (let i = 0; i < 100; i++) { played.push(...r.audioRuns(20)); r.pump(); }
  assert.equal(played[0], 1024, 'right after the 1024 frames SDL gave its ScriptProcessor (the channel probe)');
  assert.ok(played.every((v, i) => v === 1024 + i), 'no gap, no repeat');
  assert.equal(r.state.spCalls, fromSp, 'no ScriptProcessor callback reached SDL');
  assert.equal(r.state.overlap, 0);
  const s = r.audio.stats(false);
  assert.ok(s.spCalls > 80, 'the stub took them: ' + s.spCalls);
  assert.equal(s.calls, r.state.sdlCalls - fromSp, 'every other SDL call was the pump (prefill included)');
  assert.equal(s.underruns, 0);
  assert.ok(s.minFill >= 4096 - 1024, String(s.minFill));
});

test('worklet → ScriptProcessor → worklet: atomic order, no second registration, fresh rings', async () => {
  const r = await attached();
  r.log.length = 0;
  await r.audio.setMode('sp');
  assert.deepEqual(r.log, ['pump stopped', 'post stop', 'worklet unplugged', 'gain unplugged', 'sp→speakers']);
  assert.equal(r.sp.onaudioprocess, r.sdlHandler, 'SDL\'s own handler is back');
  const calls = r.state.sdlCalls;
  r.pump(10);
  assert.equal(r.state.sdlCalls, calls, 'no pump call after the switch');
  r.audioRuns(100);
  assert.equal(r.worklets[0].alive, false, 'the old processor ended on stop');
  await r.audio.setMode('worklet');
  assert.equal(r.log.filter((l) => l === 'addModule').length, 0, 'the module is registered once per context');
  assert.equal(r.worklets.length, 2);
  assert.notEqual(r.worklets[1].options.processorOptions.left, r.worklets[0].options.processorOptions.left);
  assert.notEqual(r.worklets[1].options.processorOptions.index, r.worklets[0].options.processorOptions.index);
  assert.deepEqual(r.modes, ['worklet', 'sp', 'worklet']);
  assert.deepEqual(r.fallbacks, []);
});

test('addModule failing leaves SDL\'s ScriptProcessor untouched and says so; the menu can retry', async () => {
  let fail = true;
  const r = await attached({ addModule: () => (fail ? Promise.reject(new Error('AbortError')) : Promise.resolve()) });
  assert.deepEqual(noSp(r.log), ['addModule', 'fallback']);
  assert.deepEqual(r.fallbacks, ['addModule: AbortError']);
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  r.audio.ready();
  await r.settle();
  assert.equal(r.log.filter((l) => l === 'addModule').length, 1, 'no automatic retry after a fallback');
  fail = false;
  const done = r.audio.setMode('worklet');
  await r.settle();
  await done;
  assert.equal(r.audio.mode(), 'worklet');
  assert.equal(r.log.filter((l) => l === 'addModule').length, 2, 'a failed load is not cached');
});

test('a worklet node that cannot be made: nothing was switched yet', async () => {
  const r = await attached({ nodeThrows: true });
  assert.deepEqual(noSp(r.log), ['addModule', 'new AudioWorkletNode', 'fallback']);
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  assert.equal(r.audio.mode(), 'sp');
  assert.deepEqual(r.modes, []);
});

test('SDL playing other than 2 channels stays on its ScriptProcessor, with a reason', async () => {
  const r = await attached({ channels: 1 });
  assert.deepEqual(noSp(r.log), ['addModule', 'fallback']);
  assert.deepEqual(r.fallbacks, ['SDL plays 1 channel(s), the worklet path takes 2']);
  assert.equal(r.sp.onaudioprocess, r.sdlHandler, 'the channel probe gave SDL\'s handler back');
});

test('no ScriptProcessor callback within 2 s: fallback, SDL\'s handler in place', async () => {
  const r = rig();
  r.audio.ready();
  await new Promise((res) => setTimeout(res, 0));       // addModule done, the probe waits
  assert.notEqual(r.sp.onaudioprocess, r.sdlHandler);
  r.fireTimeouts();
  await r.settle();
  assert.deepEqual(r.fallbacks, ['no ScriptProcessor callback within 2 s']);
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
});

test('processorerror falls back to SDL\'s ScriptProcessor and says the path changed', async () => {
  const r = await attached();
  r.log.length = 0;
  r.worklets[0].onprocessorerror({});
  assert.deepEqual(r.log, ['pump stopped', 'post stop', 'worklet unplugged', 'gain unplugged', 'sp→speakers', 'fallback']);
  assert.deepEqual(r.fallbacks, ['processorerror']);
  assert.deepEqual(r.modes, ['worklet', 'sp'], 'the launcher redraws its menu on this');
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  r.worklets[0].onprocessorerror({});
  assert.equal(r.fallbacks.length, 1, 'once');
});

test('a handler that throws while the runtime is fine: back to SDL\'s ScriptProcessor', async () => {
  let boom = false;
  const r = await attached({ handler() { if (boom) throw new Error('bridge bug'); } });
  boom = true;
  r.audioRuns(40);
  r.pump();
  assert.deepEqual(r.fallbacks, ['handler: bridge bug']);
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  assert.equal(r.timers.size, 0);
});

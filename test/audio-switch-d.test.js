'use strict';
// 0.0.5 final fixes: the stuck-resume notice, one resume path, abort during the show prefill,
// a probe timeout on a context that stopped.
const test = require('node:test');
const assert = require('node:assert');
const { rig } = require('./audio-fake.js');

const tick = () => new Promise((res) => setTimeout(res, 0));
const never = () => new Promise(() => {});
const within = (p, ms = 50) => Promise.race([p.then(() => 'done'), new Promise((res) => setTimeout(() => res('hung'), ms))]);

async function attached(opts) {
  const r = rig(opts);
  r.audio.ready();
  await r.settle();
  return r;
}
// Hidden (ours, suspended), then shown with a resume() that hangs; the launcher's 1 s tick
// (ready()) lands before the 2 s resume timeout.
async function hungAfterTick() {
  const r = await attached({ resume: never });
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true;
  const shown = r.audio.shown();
  await tick();                                         // resume() pending
  r.audio.ready();                                      // the 1 s tick
  await tick();
  r.fireTimeouts();                                     // the 2 s resume timeout
  assert.equal(await within(shown), 'done');
  await tick(); await tick();
  return r;
}

test('a 1 s tick before the resume timeout: the timeout is still reported (own kind), the stuck notice goes on and stays on after choosing SP', async () => {
  const r = await hungAfterTick();
  assert.ok(r.reports.includes('audio-resume warn resume timed out'), r.reports.join('|'));
  assert.deepEqual(r.stuck, [true]);
  assert.equal(await within(r.audio.setMode('sp')), 'done');
  await tick(); await tick();
  assert.equal(r.audio.mode(), 'sp');
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  assert.deepEqual(r.stuck, [true], 'SDL\'s path does not make a suspended context play');
  assert.equal(r.log.filter((l) => l === 'resume').length, 1, 'the hung resume() is not repeated');
  r.ctx.state = 'running';                              // it runs by itself after all
  r.audio.ready();
  await r.settle();
  assert.deepEqual(r.stuck, [true, false]);
});

test('the hung context then runs by itself: notice off, the pump runs again, frames in order', async () => {
  const r = await hungAfterTick();
  assert.deepEqual(r.stuck, [true]);
  assert.equal(r.timers.size, 0, 'no pump into a suspended context');
  r.ctx.state = 'running';
  r.audio.ready();
  assert.deepEqual(r.stuck, [true, false], 'ready() sees it at once, no show path needed');
  await r.settle();
  assert.deepEqual(r.stuck, [true, false]);
  assert.equal(r.timers.size, 1, 'the pump runs again');
  const played = [];
  for (let i = 0; i < 100; i++) { played.push(...r.audioRuns(20)); r.pump(); }
  assert.ok(played.length > 50000);
  assert.ok(played.every((v, i) => v === played[0] + i), 'no gap, no repeat');
  assert.ok(played[0] > 1024, 'SDL\'s frames, not silence');
});

test('choosing SP while our suspended context waits for a resume: resumed after the switch, SDL\'s path plays', async () => {
  const r = await attached({ resumeFails: 1 });
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true;
  await r.audio.shown();                                // rejected: still ours, suspended
  assert.equal(r.ctx.state, 'suspended');
  assert.deepEqual(r.stuck, [true]);
  r.log.length = 0;
  assert.equal(await within(r.audio.setMode('sp')), 'done');
  await r.settle();
  assert.equal(r.audio.mode(), 'sp');
  assert.ok(r.log.indexOf('resume') > r.log.indexOf('sp→speakers'), 'the resume comes after the switch: ' + r.log.join('|'));
  assert.equal(r.ctx.state, 'running');
  assert.deepEqual(r.stuck, [true, false]);
});

test('repeated rejects: every one reported, the notice stays on; the resume that works turns it off', async () => {
  const r = await attached({ resumeFails: 3 });
  r.state.visible = false; await r.audio.hidden();
  r.state.visible = true;
  await r.audio.shown();
  assert.ok(r.reports.includes('audio-resume warn resume failed: InvalidStateError'), r.reports.join('|'));
  assert.deepEqual(r.stuck, [true]);
  r.audio.ready(); await r.settle();
  r.audio.ready(); await r.settle();
  assert.equal(r.reports.filter((m) => /resume failed/.test(m)).length, 3);
  assert.equal(r.ctx.state, 'suspended');
  assert.deepEqual(r.stuck, [true]);
  r.audio.ready(); await r.settle();
  assert.equal(r.ctx.state, 'running');
  assert.deepEqual(r.stuck, [true, false]);
  assert.equal(r.timers.size, 1);
});

test('an abort turns the stuck notice off; a timeout after the abort turns nothing on', async () => {
  const r = await hungAfterTick();
  assert.deepEqual(r.stuck, [true]);
  r.audio.runtimeFailed();
  assert.deepEqual(r.stuck, [true, false]);
  const q = await attached({ resume: never });
  q.state.visible = false; await q.audio.hidden();
  q.state.visible = true;
  const shown = q.audio.shown();
  await tick();
  q.audio.runtimeFailed();
  q.fireTimeouts();
  await within(shown);
  assert.deepEqual(q.stuck, []);
});

test('an abort during the prefill on show: no resume() of a dead runtime\'s context', async () => {
  const r = await attached({ handler(e, st) { if (st.armed) { st.failed = true; throw new Error('RuntimeError: Aborted'); } } });
  r.state.visible = false; await r.audio.hidden();
  r.state.armed = true;
  r.state.visible = true;
  r.log.length = 0;
  await r.audio.shown();
  assert.equal(r.audio.mode(), 'off');
  assert.ok(!r.log.includes('resume'), r.log.join('|'));
  assert.equal(r.ctx.state, 'suspended');
});

test('a probe timeout while the context stopped running: no fallback; the next ready() attaches', async () => {
  const r = rig();
  r.audio.ready();
  await tick(); await tick();                           // addModule done, the probe waits
  assert.notEqual(r.sp.onaudioprocess, r.sdlHandler);
  r.ctx.state = 'suspended';                            // stopped during the probe
  r.fireTimeouts();
  await tick(); await tick();
  assert.deepEqual(r.fallbacks, []);
  assert.equal(r.audio.stats(false).broken, null);
  assert.equal(r.sp.onaudioprocess, r.sdlHandler);
  r.ctx.state = 'running';
  r.audio.ready();
  await r.settle(); await r.settle();
  assert.equal(r.audio.mode(), 'worklet');
});

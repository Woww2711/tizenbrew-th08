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
  var MODULE_MS = 5000, SUSPEND_MS = 2000, RESUME_MS = 2000;   // a promise that never settles frees the queue after this
  var PROBE_MS = 2000;           // the channel probe waits this long for SDL's ScriptProcessor callback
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

  // The switch between SDL's ScriptProcessor and the worklet, for one page. env: browserEnv()
  // or a fake; host: { sdl() → Module.SDL2, failed() → the runtime aborted, visible(),
  // choice, onFallback(reason), onModeChange(mode), onStuck(on), report(kind, level, message, data) }.
  // Every change runs in one queue, one at a time; `gen` grows with every change of plan, so
  // an attach that waited (addModule, SDL's channel count) and finds it changed does nothing.
  function create(env, host) {
    var choice = host.choice === 'sp' ? 'sp' : 'worklet';
    var active = 'sp';           // who calls SDL's handler: 'sp' (its ScriptProcessor), 'worklet', 'off'
    var broken = null;           // why the worklet fell back: no new attempt until the menu asks
    var gen = 0, queue = Promise.resolve(), attachQueued = false, resumeQueued = false, restartQueued = false;
    var probe = null;            // { node, ctx, look, restore, timer, cancel }: a channel probe in flight
    var pendResume = null;       // { ctx }: our resume() that has not settled; a late settle only counts
                                 // for this exact command
    var pendSuspend = null;      // { ctx }: the same for our suspend()
    var bridge = null;           // the worklet path while active === 'worklet'
    var suspended = null;        // the AudioContext hidden() suspended: only that one is resumed, and
                                 // it stays ours until resume() succeeded
    var loaded = null;           // { ctx, promise }: addModule once per AudioContext
    var probed = null;           // { node, channels }: SDL's channel count, seen once per node
    var stuck = false;           // host.onStuck(true) said: our resume() timed out or failed, still not running
    var onMode = host.onModeChange || function () {};
    var onStuck = host.onStuck || function () {};
    var chL = new Float32Array(QUANTUM), chR = new Float32Array(QUANTUM);
    var st = newStats();

    // calls: SDL's handler called by the pump; spCalls: SDL's ScriptProcessor callbacks that
    // came while the worklet played (they go to a stub, never to SDL).
    function newStats() { return { calls: 0, spCalls: 0, handlerMs: 0, handlerMaxMs: 0, pumps: 0, maxPushGapMs: 0, last: 0 }; }
    // Every change of plan: older attaches see another generation, and a probe waiting for
    // SDL's callback is dropped (it would hold the queue for 2 s).
    function bump() { gen++; cancelProbe(); }
    function cancelProbe() {
      if (!probe) return;
      var q = probe;
      probe = null;
      env.clearTimeout(q.timer);
      q.restore();
      q.cancel();                                  // not an error: the attach sees null and does nothing
    }
    // The answer of a promise or a timeout, whichever comes first. The promise is not cancelled.
    function timed(p, ms) {
      return new Promise(function (resolve, reject) {
        var t = env.setTimeout(function () { reject(new Error('timed out after ' + (ms / 1000) + ' s')); }, ms);
        p.then(function (v) { env.clearTimeout(t); resolve(v); }, function (e) { env.clearTimeout(t); reject(e); });
      });
    }
    // A warning from the command of generation `my`: dropped when the generation changed
    // (a new plan) or the mode is 'off' (the runtime failed).
    function reportIfCurrent(my, message) {
      if (my === gen && active !== 'off') host.report('audio-path', 'warn', message);
    }
    function setActive(m) { if (active !== m) { active = m; onMode(m); } }
    function setStuck(on) { if (stuck !== on) { stuck = on; onStuck(on); } }
    // The context we suspended is found running (our resume() or someone else's): we drop our
    // ownership, a pending resume() of ours no longer counts, the stuck notice goes. true when
    // it did (host.onStuck may have run).
    function released() {
      if (!suspended || suspended.state !== 'running') return false;
      suspended = null;
      pendResume = null;
      setStuck(false);
      return true;
    }
    function enqueue(op) {
      queue = queue.then(op).then(null, function (e) { host.report('audio-error', 'error', msg(e)); });
      return queue;
    }
    function parts() {
      var sdl = host.sdl(), ctx = sdl && sdl.audioContext, node = sdl && sdl.audio && sdl.audio.scriptProcessorNode;
      return ctx && node ? { sdl: sdl, ctx: ctx, node: node } : null;
    }
    function wanted() { return active === 'sp' && choice === 'worklet' && !broken && host.visible() && !host.failed(); }

    function loadModule(ctx) {
      if (loaded && loaded.ctx === ctx) return loaded.promise;
      var url = env.moduleUrl(PROCESSOR_SOURCE), p = ctx.audioWorklet.addModule(url);
      var entry = loaded = { ctx: ctx, promise: p };
      p.then(function () { env.revokeUrl(url); }, function () {
        env.revokeUrl(url);
        if (loaded === entry) loaded = null;       // nothing was registered: a later attach may try again
      });
      return p;
    }

    // SDL's channel count, from one real ScriptProcessor callback (the glue opens it with SDL's
    // channels; the worklet path is stereo only). That callback still goes to SDL.
    function channelsOf(node, ctx) {
      if (probed && probed.node === node) return Promise.resolve(probed.channels);
      return new Promise(function (resolve, reject) {
        var handler = node.onaudioprocess;
        if (typeof handler !== 'function') { reject(new Error('SDL has no audio handler')); return; }
        function restore() { if (node.onaudioprocess === look) node.onaudioprocess = handler; }
        function look(e) {
          restore();
          if (probe && probe.look === look) { env.clearTimeout(probe.timer); probe = null; }
          probed = { node: node, channels: e.outputBuffer.numberOfChannels };
          resolve(probed.channels);
          return handler.call(this, e);
        }
        node.onaudioprocess = look;
        probe = { node: node, ctx: ctx, look: look, restore: restore, cancel: function () { resolve(null); }, timer: env.setTimeout(function () {
          probe = null;
          restore();
          var e = new Error('no ScriptProcessor callback within ' + (PROBE_MS / 1000) + ' s');
          e.probeTimeout = true;
          reject(e);
        }, PROBE_MS) };
      });
    }

    // Attach when SDL has its ScriptProcessor and the context runs (called again and again);
    // also retries a resume that failed.
    function ready() {
      var sdlNow = parts();
      if (probe && (!sdlNow || sdlNow.node !== probe.node || sdlNow.ctx !== probe.ctx)) cancelProbe();   // SDL moved on
      var dropped = released();                    // then the restart below starts the pump
      if (suspended && !resumeQueued && host.visible() && active !== 'off') {
        resumeQueued = true;
        shown().then(function () { resumeQueued = false; });
        return;
      }
      var b = bridge;
      if (b && !b.timer && !suspended && !restartQueued && host.visible() && b.ctx.state === 'running') {
        // Someone else resumed a context that was suspended (or never ran) when the pump stopped.
        restartQueued = true;
        var my = gen;
        enqueue(function () {
          restartQueued = false;
          if (bridge !== b || my !== gen || b.timer || suspended || !host.visible() || b.ctx.state !== 'running') return;
          if (fill(b)) startPump(b);
        });
        return;
      }
      var p = dropped ? parts() : sdlNow;          // host.onStuck ran in between: look again
      if (attachQueued || !wanted() || !p || p.ctx.state !== 'running') return;
      attachQueued = true;
      enqueue(attach);
    }
    function attach() {
      attachQueued = false;
      var my = gen, p = parts();
      if (!wanted() || !p || p.ctx.state !== 'running') return;
      // Still the attach this was started for: same plan, same SDL context and node.
      function current() {
        var now = parts();
        return my === gen && wanted() && !!now && now.ctx === p.ctx && now.node === p.node;
      }
      return Promise.resolve().then(function () { return timed(loadModule(p.ctx), MODULE_MS); }).then(function () {
        if (!current()) return null;               // an old attach: nothing to install, nothing to report
        return channelsOf(p.node, p.ctx);
      }, function (e) {
        if (!current()) return null;
        throw new Error('addModule: ' + msg(e));
      }).then(function (channels) {
        if (channels === null || !current() || p.ctx.state !== 'running') return;
        if (channels !== 2) { fallBack(null, 'SDL plays ' + channels + ' channel(s), the worklet path takes 2'); return; }
        switchOn(p);
      }, function (e) {
        if (!current()) return;
        // No callback because the context stopped during the probe: no fault of the worklet;
        // the next ready() tries again once it runs.
        if (e && e.probeTimeout && p.ctx.state !== 'running') return;
        fallBack(null, msg(e));                    // SDL's ScriptProcessor never stopped
      });
    }
    function stopSilenceTimer(sdl) {
      if (!sdl || !sdl.audio || sdl.audio.silenceTimer === undefined) return;
      var id = sdl.audio.silenceTimer;
      quietly(function () { env.clearInterval(id); });
      sdl.audio.silenceTimer = undefined;
    }

    // Synchronous: new rings, worklet and gain (not connected) → SDL's ScriptProcessor off →
    // prefill → connect with a 50 ms fade-in → pump. Any error before that: back to SDL's.
    function switchOn(p) {
      var b = { ctx: p.ctx, node: p.node, handler: p.node.onaudioprocess, I: null, L: null, R: null,
        wn: null, gain: null, spOff: false, timer: 0, event: null, stub: function () { st.spCalls++; } };
      try {
        if (typeof b.handler !== 'function') throw new Error('SDL has no audio handler');
        var left = new env.SharedArrayBuffer(RING * 4), right = new env.SharedArrayBuffer(RING * 4);
        var index = new env.SharedArrayBuffer(SLOTS * 4);
        b.L = new Float32Array(left);
        b.R = new Float32Array(right);
        b.I = new Int32Array(index);
        b.I[S.MIN_FILL] = NO_MIN;
        b.event = { outputBuffer: { numberOfChannels: 2, length: QUANTUM, sampleRate: p.ctx.sampleRate,
          getChannelData: function (c) { return c ? chR : chL; } } };
        b.wn = new env.AudioWorkletNode(p.ctx, NAME, { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
          processorOptions: { left: left, right: right, index: index } });
        b.wn.onprocessorerror = function () { if (bridge === b) fallBack(b, 'processorerror'); };
        b.gain = p.ctx.createGain();
        b.gain.gain.value = 0;
        // SDL's timer for a context that was suspended at audio open also calls SDL.
        stopSilenceTimer(p.sdl);
        p.node.onaudioprocess = b.stub;            // from here SDL's ScriptProcessor reaches only the stub
        b.spOff = true;
        p.node.disconnect();
        bridge = b;
        st = newStats();
        setActive('worklet');
        if (!fill(b)) return;                      // the handler threw: fill() handled it
        b.wn.connect(b.gain);
        b.gain.connect(p.ctx.destination);
        var t = p.ctx.currentTime;
        b.gain.gain.setValueAtTime(0, t);
        b.gain.gain.linearRampToValueAtTime(1, t + FADE_S);
        startPump(b);
        host.report('audio-path', 'info', 'AudioWorklet on', { rate: p.ctx.sampleRate });
      } catch (e) {
        fallBack(b, msg(e));
      }
    }

    // Calls SDL's handler until TARGET frames are queued. false: the handler threw and the
    // bridge is gone (fallen back, or torn down because the runtime failed).
    function fill(b) {
      var I = b.I, w = Atomics.load(I, S.WRITE), n = pumpCalls(queued(w, Atomics.load(I, S.READ)), TARGET, RING);
      for (var i = 0; i < n; i++) {
        if (host.failed()) { runtimeFailed(); return false; }
        chL.fill(0);                               // SDL writes nothing once its audio is closed
        chR.fill(0);
        var t0 = env.now();
        try {
          b.handler.call(b.node, b.event);
        } catch (e) {
          if (bridge !== b) return false;          // onAbort → runtimeFailed() came first
          if (host.failed()) runtimeFailed(); else fallBack(b, 'handler: ' + msg(e));
          return false;
        }
        if (bridge !== b) return false;
        var d = env.now() - t0;
        st.calls++;
        st.handlerMs += d;
        if (d > st.handlerMaxMs) st.handlerMaxMs = d;
        for (var k = 0; k < QUANTUM; k++) {
          b.L[(w + k) & MASK] = chL[k];
          b.R[(w + k) & MASK] = chR[k];
        }
        w = (w + QUANTUM) | 0;
        Atomics.store(I, S.WRITE, w);
      }
      return true;
    }
    function startPump(b) {
      if (b.timer) return;
      st.last = 0;                                 // a stopped pump is no gap
      b.timer = env.setInterval(function () {
        if (bridge !== b) return;
        var t = env.now();
        if (st.last && t - st.last > st.maxPushGapMs) st.maxPushGapMs = t - st.last;
        st.last = t;
        st.pumps++;
        fill(b);
      }, PUMP_MS);
    }
    function stopPump(b) {
      if (b.timer) { env.clearInterval(b.timer); b.timer = 0; }
      st.last = 0;
    }

    // No more pump calls → the processor told to stop → worklet and gain unplugged.
    function unplug(b) {
      if (bridge === b) bridge = null;
      stopPump(b);
      if (b.wn) {
        quietly(function () { b.wn.port.postMessage('stop'); });
        quietly(function () { b.wn.disconnect(); });
      }
      if (b.gain) quietly(function () { b.gain.disconnect(); });
    }
    // Then SDL's handler back, its ScriptProcessor plugged in again.
    function switchOff(b) {
      unplug(b);
      setActive('sp');
      if (!b.spOff) return;
      quietly(function () { b.node.onaudioprocess = b.handler; });
      quietly(function () { b.node.connect(b.ctx.destination); });
    }
    // b: the bridge to undo (null when SDL's ScriptProcessor never stopped).
    function fallBack(b, reason) {
      bump();
      broken = reason;
      if (b) switchOff(b);
      host.report('audio-path', 'warn', 'ScriptProcessor again: ' + reason);
      host.onFallback(reason);
    }
    // The runtime aborted: SDL's handler would call into a dead runtime. Nothing that can call
    // it stays: the pump, SDL's ScriptProcessor callback (or a channel probe on it), SDL's
    // silence timer. Nothing plays again.
    function runtimeFailed() {
      if (active === 'off') return;
      bump();
      var b = bridge, sdl = host.sdl(), node = sdl && sdl.audio && sdl.audio.scriptProcessorNode;
      if (b) unplug(b);
      stopSilenceTimer(sdl);
      if (node) {
        quietly(function () { node.onaudioprocess = null; });
        quietly(function () { node.disconnect(); });
      }
      setActive('off');
      setStuck(false);
    }

    // Hidden: pump stopped; a running context is suspended (and remembered); once it is,
    // nothing reads the rings and the old frames are dropped.
    function hidden() {
      bump();
      return enqueue(function () {
        var b = bridge;
        if (!b || host.visible()) return;
        return suspendFor(b);
      });
    }
    // Pump stopped; a running context is suspended. Once it is (ours), nothing reads the rings
    // and the old frames are dropped. A suspend() that does not settle within SUSPEND_MS frees
    // the queue; the ring stays and the context is not ours until it settles (lateSuspended).
    function suspendFor(b) {
      stopPump(b);
      var ctx = b.ctx;
      if (ctx.state !== 'running') { emptyRing(b); return; }
      // On a context whose suspend() is still pending (even after its timeout) we never call
      // suspend() again: a hung one would hang again. Consequence: that context may keep
      // running while the page is hidden.
      if (pendSuspend && pendSuspend.ctx === ctx) return;
      var tok = pendSuspend = { ctx: ctx }, my = gen, p = ctx.suspend(), late = false;
      return new Promise(function (resolve) {
        var t = env.setTimeout(function () {
          late = true;
          reportIfCurrent(my, 'suspend timed out');
          resolve();
        }, SUSPEND_MS);
        p.then(function () {
          env.clearTimeout(t);
          if (pendSuspend === tok) {
            if (late) {
              lateSuspended(tok);
            } else {
              pendSuspend = null;
              suspended = ctx;
              if (bridge === b && !b.timer) emptyRing(b);
            }
          }
          resolve();
        }, function (e) {
          env.clearTimeout(t);
          if (pendSuspend === tok) pendSuspend = null;
          if (!late) reportIfCurrent(my, 'suspend failed: ' + msg(e));
          resolve();
        });
      });
    }
    // Our suspend() landed after its timeout: through the queue, only if it is still the
    // current command and SDL still has that context. Then the context is ours; if it is
    // suspended now, the old frames go; a visible page gets the normal show path.
    function lateSuspended(tok) {
      enqueue(function () {
        if (pendSuspend !== tok) return;
        pendSuspend = null;
        var sdl = host.sdl(), ctx = tok.ctx;       // SDL's context itself: its node may be absent for a moment
        if (active === 'off' || !sdl || sdl.audioContext !== ctx) return;
        suspended = ctx;
        var b = bridge;
        if (ctx.state === 'suspended' && b && b.ctx === ctx) { stopPump(b); emptyRing(b); }
        if (host.visible()) shown();
      });
    }
    // Our resume() landed after its timeout: a page that is hidden again gets the context
    // suspended again (ours); otherwise ready() restarts the pump.
    function lateResumed(ctx) {
      enqueue(function () {
        var b = bridge;
        if (active !== 'off' && !host.visible() && b && b.ctx === ctx && ctx.state === 'running') return suspendFor(b);
        ready();
      });
    }
    function emptyRing(b) { Atomics.store(b.I, S.WRITE, Atomics.load(b.I, S.READ)); }
    // Visible: prefill first, resume only what hidden() suspended, then pump — only once the
    // context runs. A failed resume keeps the context ours and the pump off; the next shown()
    // or ready() (every second from the launcher) tries again.
    function shown() {
      bump();
      return enqueue(function () {
        if (!host.visible() || active === 'off') return;
        var b = bridge;
        if (b && !fill(b)) b = null;
        if (active === 'off') return;              // the runtime aborted during the prefill
        return resumeOurs(b);
      });
    }
    // The one resume path (inside a queued op): resumes the context we suspended, then starts
    // b's pump once it runs. A resume() that times out or fails, the context still not running,
    // turns the stuck notice on; its reports have their own kind and count while that resume()
    // is the current one (a later shown() or the 1 s tick does not drop them).
    function resumeOurs(b) {
      function go() {
        if (b && bridge === b && host.visible() && b.ctx.state === 'running') startPump(b);
        ready();
      }
      released();
      var ctx = suspended;
      if (!ctx) { go(); return; }
      if (pendResume && pendResume.ctx === ctx) return;   // the earlier resume() has not settled: ready() looks again
      var tok = pendResume = { ctx: ctx }, p = ctx.resume(), late = false;
      function failed(message) {
        if (pendResume !== tok || active === 'off') return;
        host.report('audio-resume', 'warn', message);
        if (ctx.state !== 'running') setStuck(true);
      }
      p.then(function () {
        if (pendResume !== tok) return;
        pendResume = null;
        if (suspended === ctx) suspended = null;
        setStuck(false);
        if (late) lateResumed(ctx);
      }, function (e) {
        failed('resume failed: ' + msg(e));
        if (pendResume === tok) pendResume = null;
      });
      return new Promise(function (resolve) {
        var t = env.setTimeout(function () {
          late = true;
          failed('resume timed out');
          resolve();
        }, RESUME_MS);
        p.then(function () { env.clearTimeout(t); go(); resolve(); }, function () { env.clearTimeout(t); resolve(); });
      });
    }

    // The menu: 'worklet' or 'sp', live. Choosing again also retries after a fallback.
    function setMode(m) {
      choice = m === 'sp' ? 'sp' : 'worklet';
      broken = null;
      bump();
      var done = enqueue(function () {
        if (choice === 'sp' && bridge) {
          switchOff(bridge);
          host.report('audio-path', 'info', 'ScriptProcessor (menu)');
        }
        if (choice === 'worklet') return attach();
      });
      // SDL's path plays nothing from a context still suspended by us: resume it, as its own op
      // once the switch has left the queue.
      if (choice === 'sp') {
        enqueue(function () {
          if (suspended && host.visible() && active !== 'off') return resumeOurs(null);
        });
      }
      return done;
    }

    // The numbers of the worklet path for this period; { mode, broken } otherwise. reset ends
    // the period: the page only reads the processor's counters and adds 1 to EPOCH (the
    // processor clears them at its next quantum); until it has, they belong to the period
    // already reported and read as zero.
    function stats(reset) {
      var b = bridge, r;
      if (!b) {
        r = { mode: active, broken: broken };
      } else {
        var I = b.I, fresh = Atomics.load(I, S.SEEN) === Atomics.load(I, S.EPOCH);
        var get = function (slot) { return fresh ? Atomics.load(I, slot) : 0; };
        var minFill = fresh ? Atomics.load(I, S.MIN_FILL) : NO_MIN;
        r = { mode: 'worklet', calls: st.calls, spCalls: st.spCalls, handlerAvgMs: st.calls ? round1(st.handlerMs / st.calls) : 0,
          handlerMaxMs: round1(st.handlerMaxMs), pumps: st.pumps, maxPushGapMs: Math.round(st.maxPushGapMs),
          quanta: get(S.QUANTA), underruns: get(S.UNDER), missing: get(S.MISSING), bursts: get(S.BURSTS),
          longest: get(S.LONGEST), minFill: minFill === NO_MIN ? null : minFill };
        if (reset && fresh) Atomics.add(I, S.EPOCH, 1);
      }
      if (reset) {
        var last = st.last;
        st = newStats();
        st.last = last;
      }
      return r;
    }

    return { ready: ready, setMode: setMode, hidden: hidden, shown: shown, runtimeFailed: runtimeFailed,
      stats: stats, mode: function () { return active; }, choice: function () { return choice; } };
  }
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

  return { create: create, browserEnv: browserEnv, readChoice: readChoice, writeChoice: writeChoice,
    queued: queued, pumpCalls: pumpCalls, readQuantum: readQuantum, PROCESSOR_SOURCE: PROCESSOR_SOURCE,
    NAME: NAME, KEY: KEY, S: S, SLOTS: SLOTS, NO_MIN: NO_MIN, QUANTUM: QUANTUM, RING: RING, TARGET: TARGET,
    PUMP_MS: PUMP_MS };
})();

if (typeof module === 'object' && module.exports) module.exports = TH08Audio;

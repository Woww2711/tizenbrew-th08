'use strict';
const test = require('node:test');
const assert = require('node:assert');
const TH08Game = require('../launcher/game.js');
const { VERSION } = require('./harness');

const files = [{ name: 'th08.dat', size: 46838025 }, { name: 'thbgm.dat', size: 449961024 }];

test('the game starts only with a ready service of this version that names both files', () => {
  assert.deepEqual(TH08Game.startCheck({ version: VERSION, ready: true, state: 'ready', files }),
    { sizes: { 'th08.dat': 46838025, 'thbgm.dat': 449961024 } });
  assert.match(TH08Game.startCheck(null).error, /^Service không trả lời/);
  assert.match(TH08Game.startCheck({ version: '0.0.3', ready: true, files }).error, /bản 0\.0\.3, trang là bản 0\.0\.5/);
  assert.match(TH08Game.startCheck({ version: VERSION, ready: false, state: 'installing', files }).error, /chưa sẵn sàng \(installing\)/);
  assert.match(TH08Game.startCheck({ version: VERSION, ready: false, state: 'ready', dataReady: false, files: [] }).error, /^Chưa có dữ liệu game/);
  assert.match(TH08Game.startCheck({ version: VERSION, ready: true, files: files.slice(0, 1) }).error, /không báo dữ liệu game/);
});

test('reports are limited to one per kind per interval; the skipped ones are counted', () => {
  const sent = [];
  let now = 0;
  const report = TH08Game.createReporter((b) => sent.push(b), () => now, 10000);
  assert.equal(report('read', 'error', 'Failed to fetch'), true);
  for (let i = 0; i < 1500; i++) report('read', 'error', 'Failed to fetch');
  assert.equal(report('audio', 'info', 'running'), true, 'another kind is not held back');
  now = 10000;
  report('read', 'error', 'Failed to fetch', { start: 1 });
  assert.deepEqual(sent.map((b) => [b.kind, b.suppressed]), [['read', 0], ['audio', 0], ['read', 1500]]);
  assert.deepEqual(sent[2], { source: 'launcher', version: VERSION, kind: 'read', level: 'error',
    message: 'Failed to fetch', data: { start: 1 }, suppressed: 1500 });
});

test('a game loop that ran and then made no progress for 15 s while visible is reported as stalled', () => {
  const quit = TH08Game.stallWatch(15000);
  assert.equal(quit(0, 0, true), false);
  assert.equal(quit(0, 20000, true), false, 'never ran yet (still starting)');
  assert.equal(quit(5, 21000, true), false);
  assert.equal(quit(5, 30000, true), false);
  assert.equal(quit(5 | (7 << 16), 35000, false), false, 'hidden: no frames expected');
  assert.equal(quit(5, 49000, true), false, 'the hidden time does not count');
  assert.equal(quit(5, 50001, true), true);
  assert.equal(quit(6, 50002, true), false, 'progress again');
});

test('the frame rate comes from game frames, across the 16-bit wrap', () => {
  const fps = TH08Game.fpsMeter();
  assert.equal(fps((65500 << 16) >>> 0, 1000), null);
  assert.equal(fps(((65500 + 60) & 0xffff) << 16, 2000), 60);
  assert.equal(fps(((65500 + 90) & 0xffff) << 16, 3000), 30);
});

test('each banner source clears only itself; the most important one is shown', () => {
  const shown = [];
  const banners = TH08Game.createBanners((top) => shown.push(top && top.source + ':' + top.kind));
  banners.set('music', 'warn', 'music reads fail');
  banners.set('saves', 'error', 'saving locked');
  banners.set('audio', 'warn', 'press OK');
  banners.clear('music');                       // music came back: the save lock stays on screen
  banners.clear('audio');
  banners.set('fatal', 'error', 'abort');
  banners.clear('saves');
  banners.clear('fatal');
  assert.deepEqual(shown, ['music:warn', 'saves:error', 'saves:error', 'saves:error', 'saves:error',
    'fatal:error', 'fatal:error', null]);
  assert.equal(banners.has('saves'), false);
});

test('pad presses act only while the page is focused and visible', () => {
  const info = (pressed, menu = false) => ({ pressed, menu });
  assert.deepEqual(TH08Game.padAction('ready', false, info(['a']), true), { start: true });
  assert.equal(TH08Game.padAction('ready', false, info(['a']), false), null, 'no start in the background');
  assert.deepEqual(TH08Game.padAction('running', true, info(['down', 'a', 'x']), true), { menuKeys: ['down', 'ok'] });
  assert.equal(TH08Game.padAction('running', true, info(['a']), false), null, 'no "stop service" in the background');
  assert.deepEqual(TH08Game.padAction('running', false, info([], true), true), { openMenu: true });
  assert.equal(TH08Game.padAction('running', false, info([], true), false), null);
  assert.deepEqual(TH08Game.padAction('stalled', false, info(['a']), true), { reload: true });
  assert.equal(TH08Game.padAction('loading', false, info(['a']), true), null);
});

test('the overlay names the audio path and, for the worklet, the underrun bursts', () => {
  assert.equal(TH08Game.audioLine({ mode: 'worklet', bursts: 2, missing: 300, longest: 3, minFill: 1920 }),
    'âm thanh: thiếu 2 đợt (300 mẫu), dài nhất 3, đệm thấp nhất 1920');
  assert.equal(TH08Game.audioLine({ mode: 'worklet', bursts: 0, missing: 0, longest: 0, minFill: null }),
    'âm thanh: thiếu 0 đợt (0 mẫu), dài nhất 0, đệm thấp nhất ?');
  assert.equal(TH08Game.audioLine({ mode: 'sp', broken: null }), 'âm thanh: đường cũ (SP)');
  assert.equal(TH08Game.audioLine({ mode: 'off', broken: null }), 'âm thanh: tắt');
});

test('the menu names the path that plays; the fallback bar gives a short reason', () => {
  assert.equal(TH08Game.audioMenuLabel('worklet'), 'Âm thanh: AudioWorklet');
  assert.equal(TH08Game.audioMenuLabel('sp'), 'Âm thanh: đường cũ (SP)');
  assert.equal(TH08Game.audioMenuLabel('off'), 'Âm thanh: đường cũ (SP)');
  assert.equal(TH08Game.fallbackText('processorerror'),
    'Âm thanh dùng đường cũ (có thể rè). AudioWorklet không chạy được: processorerror');
  const long = TH08Game.fallbackText('addModule: ' + 'x'.repeat(100));
  assert.equal(long, 'Âm thanh dùng đường cũ (có thể rè). AudioWorklet không chạy được: addModule: ' + 'x'.repeat(48) + '…');
});

function noticeRig() {
  const shown = {}, sent = [];
  let now = 0;
  const post = (b) => sent.push(b);
  const rep = TH08Game.createReporter(post, () => now, 10000);
  const banners = TH08Game.createBanners((top) => { shown.top = top; });
  const notices = TH08Game.audioNotices(banners, rep);
  return { banners, notices, shown, sent, rep, tick: (ms) => { now += ms; } };
}

test('a fallback reason reaches /report even right after the attach report (own rate-limit key)', () => {
  const r = noticeRig();
  r.rep('audio-path', 'info', 'AudioWorklet on');
  r.tick(2000);
  r.notices.onFallback('processorerror');
  assert.ok(r.sent.some((b) => b.kind === 'audio-fallback' && b.message === 'processorerror'));
  assert.match(r.shown.top.text, /processorerror$/);
});

test('the OK prompt ends when the context runs; the fallback bar then survives the next OK', () => {
  const r = noticeRig();
  r.notices.prompt(false);
  assert.equal(r.notices.prompting(), true);
  assert.match(r.shown.top.text, /bấm OK/);
  r.notices.running();                              // SDL resumed on its own
  assert.equal(r.notices.prompting(), false);
  assert.equal(r.shown.top, null);
  r.notices.onFallback('x');
  assert.equal(r.notices.prompting(), false);       // the next OK goes to the game, not the prompt
  assert.equal(r.banners.has('audio-fallback'), true);
  assert.match(r.shown.top.text, /^Âm thanh dùng đường cũ/);
  r.notices.running();
  assert.equal(r.banners.has('audio-fallback'), true);
  r.notices.chose();                                // a menu choice clears only the fallback bar
  assert.equal(r.shown.top, null);
});

test('a menu choice leaves the OK prompt alone; after an abort no prompt is shown', () => {
  const r = noticeRig();
  r.notices.prompt(false);
  r.notices.chose();
  assert.equal(r.notices.prompting(), true);
  const q = noticeRig();
  q.notices.prompt(true);
  assert.equal(q.notices.prompting(), false);
  assert.equal(q.shown.top, undefined);
});

test('prompt up, SDL resumed by itself: the fallback bar shows at once and OK is not held', () => {
  const r = noticeRig();
  r.notices.prompt(false);
  r.notices.onFallback('x', true);                  // visibilitychange -> worklet failed before any tick
  assert.equal(r.notices.prompting(), false);
  assert.match(r.shown.top.text, /^Âm thanh dùng đường cũ/);
  const q = noticeRig();
  q.notices.prompt(false);
  assert.equal(q.notices.holdsOk(true), false);     // the context runs: OK goes to the game
  assert.equal(q.notices.prompting(), false);
  assert.equal(q.shown.top, null);
  const w = noticeRig();
  w.notices.prompt(false);
  assert.equal(w.notices.holdsOk(false), true);     // really not running: the prompt takes the OK
  assert.equal(w.notices.prompting(), true);
  w.notices.onFallback('y', false);                 // prompt stays on top until the context runs
  assert.match(w.shown.top.text, /bấm OK/);
});

test('after an abort (failed) the pad A reloads; other phases keep ignoring it', () => {
  const info = (pressed) => ({ pressed, menu: false });
  assert.deepEqual(TH08Game.padAction('failed', false, info(['a']), true), { reload: true });
  assert.equal(TH08Game.padAction('failed', false, info(['a']), false), null);
  assert.equal(TH08Game.padAction('failed', false, info(['b']), true), null);
  assert.equal(TH08Game.padAction('starting', false, info(['a']), true), null);
});

test('after a worklet fallback a music failure shows above the bar; the stuck notice sits between them', () => {
  const r = noticeRig();
  r.notices.onFallback('processorerror');
  r.banners.set('music', 'warn', 'music reads fail');
  assert.equal(r.shown.top.source, 'music', 'a dead service is not hidden by the fallback bar');
  r.banners.clear('music');
  assert.equal(r.shown.top.source, 'audio-fallback', 'music came back: the fallback bar again');
  r.notices.stuck(true);
  assert.deepEqual(r.shown.top, { source: 'audio-stuck', kind: 'warn', text: 'Âm thanh chưa chạy lại được — thoát rồi mở lại game.' });
  r.banners.set('music', 'warn', 'music reads fail');
  assert.equal(r.shown.top.source, 'music');
  r.banners.clear('music');
  assert.equal(r.shown.top.source, 'audio-stuck');
  r.notices.stuck(false);
  assert.equal(r.shown.top.source, 'audio-fallback');
});

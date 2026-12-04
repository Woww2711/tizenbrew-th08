'use strict';
// Test helpers. loadService runs service.js the way TizenBrew 2.0.5's serviceLauncher.js
// does: in a vm context holding copies of Node's globals plus require, tizen and module.
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const VERSION = require('../package.json').version;
const DISALLOWED = ['services', 'module', 'global', 'inDebug', 'currentClient', 'currentModule'];

// `globals` replaces sandbox globals, e.g. { process } with another version.
function loadService(env, globals) {
  Object.assign(process.env, env);
  const sandbox = {};
  for (const prop of Object.getOwnPropertyNames(global)) {
    if (!DISALLOWED.includes(prop)) sandbox[prop] = global[prop];
  }
  sandbox.require = require;
  sandbox.tizen = undefined;
  sandbox.module = { exports: {} };
  Object.assign(sandbox, globals);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'service.js'), 'utf8'), vm.createContext(sandbox));
  return sandbox.module.exports;
}

// Monotonic clock: WSL's wall clock jumps by seconds now and then.
async function waitFor(check, timeoutMs = 5000) {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

// Every temp dir a test file creates is removed when its process exits: by then every
// service, socket and file write of that file has ended (an earlier hook could race them).
const created = [];
function removeCreated() {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th08-test-'));
  if (!created.length) process.once('exit', removeCreated);
  created.push(dir);
  return dir;
}

// A port where nothing is served: each connection is accepted then reset, so a request to it
// fails at once (a closed port can hang instead, e.g. under WSL's mirrored networking).
// Resolves { port, url, close }; close it when the test ends.
async function deadPort() {
  const server = net.createServer((s) => s.destroy());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { port, url: 'http://127.0.0.1:' + port + '/never',
    close: () => new Promise((r) => server.close(() => r())) };
}

function syntheticByte(i) {
  return i % 251;
}

const BUILD_FILES = ['th08-web.js', 'th08-web.wasm', 'launcher.html', 'saves.js', 'remote-file.js', 'input.js', 'audio.js', 'game.js'];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Stand-ins for the game data: th08.dat 4 KiB, thbgm.dat 1 MiB whose byte i is syntheticByte(i).
function syntheticData() {
  const th08 = Buffer.alloc(4096);
  for (let i = 0; i < th08.length; i++) th08[i] = (i * 7) % 256;
  const thbgm = Buffer.alloc(1048576);
  for (let i = 0; i < thbgm.length; i++) thbgm[i] = syntheticByte(i);
  return { 'th08.dat': th08, 'thbgm.dat': thbgm };
}

// The manifest entries ({ name, size, sha256 }) of `data` ({ name: Buffer }).
function manifestOf(data) {
  return Object.keys(data).map((name) => ({ name, size: data[name].length, sha256: sha256(data[name]) }));
}

// Writes `data` as a whole active set: the files plus retail/.complete.
function writeDataSet(root, data, sub = 'retail') {
  const dir = path.join(root, sub);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, buf] of Object.entries(data)) fs.writeFileSync(path.join(dir, name), buf);
  fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version: VERSION, files: manifestOf(data) }));
  return dir;
}

// A data dir that already holds this version's build (so no download happens) and, unless
// `data` is false, the synthetic game data set in retail/. Returns the build dir.
function preinstall(dataDir, { data = true } = {}) {
  const root = path.join(dataDir, 'th08');
  const dir = path.join(root, 'build');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of BUILD_FILES) fs.writeFileSync(path.join(dir, name), 'placeholder ' + name);
  fs.writeFileSync(path.join(dir, '.complete'), VERSION);
  if (data) writeDataSet(root, syntheticData());
  return dir;
}

// Minimal ustar writer for fixtures.
function makeTarGz(files) {
  const blocks = [];
  for (const [name, data] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\u000000', 257);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

module.exports = { loadService, waitFor, deadPort, tempDir, preinstall, makeTarGz, syntheticByte, syntheticData, manifestOf,
  writeDataSet, sha256, VERSION, ROOT, BUILD_FILES };

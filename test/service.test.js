'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { loadService, tempDir, deadPort, VERSION, ROOT } = require('./harness');

// The AudioWorklet processor source in launcher/audio.js: the one block of newer syntax.
const EXCEPTION = /\/\/ ES5-EXCEPTION-BEGIN\n[\s\S]*?\/\/ ES5-EXCEPTION-END\n/g;

test('package.json declares a TizenBrew app module with a service', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.packageType, 'app');
  assert.equal(pkg.appPath, 'app/index.html');
  assert.equal(pkg.serviceFile, 'service.js');
  assert.deepEqual(pkg.keys, []);
});

test('service.js loads in a TizenBrew-like sandbox and reports its version', async () => {
  const dead = await deadPort();
  const svc = loadService({ TH08_DATA_DIR: tempDir(), TH08_PORT: '18899', TH08_BUILD_URL: dead.url });
  try {
    assert.equal(svc.status.version, VERSION);
    assert.equal(svc.status.node, process.version);
  } finally { svc.onStop(); await dead.close(); }
});

// Every file that runs on the TV, shared by the ES5 test and the exemption pin.
const TV_FILES = fs.readdirSync(path.join(ROOT, 'src', 'service')).map((f) => path.join('src', 'service', f))
  .concat(['launcher/remote-file.js', 'launcher/saves.js', 'launcher/input.js', 'launcher/audio.js', 'launcher/game.js',
    'launcher/launcher.html', 'app/index.html'])
  .filter((f) => fs.existsSync(path.join(ROOT, f)));

test('code that runs on the TV uses ES5 syntax', () => {
  for (const f of TV_FILES) {
    const code = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(EXCEPTION, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /=>|\blet\s|\bconst\s|`|\?\.|\bclass\s/, f);
  }
});

test('the only code exempt from ES5 is the AudioWorklet processor source in audio.js', () => {
  assert.ok(TV_FILES.includes('launcher/audio.js'));
  for (const f of TV_FILES.filter((x) => x !== 'launcher/audio.js')) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), /ES5-EXCEPTION/, f);
  }
  const blocks = fs.readFileSync(path.join(ROOT, 'launcher/audio.js'), 'utf8').match(EXCEPTION);
  assert.ok(blocks, 'audio.js keeps its ES5-EXCEPTION-BEGIN/END markers');
  assert.equal(blocks.length, 1);
  // The block is exactly one statement, `var PROCESSOR_SOURCE = term + term + ...;`, where a term is a
  // string literal or one of the four fixed expressions that build the source: nothing else may hide in it.
  assert.doesNotMatch(blocks[0], /[\r\u2028\u2029]/, 'the block uses only \\n line ends: JS ends a // comment at \\r, U+2028 and U+2029 too');
  const body = blocks[0].split('\n').filter((l) => l && !/^\s*\/\//.test(l)).join('\n');
  const str = "'(?:[^'\\\\\\n]|\\\\.)*'";
  const term = '(?:' + str + '|JSON\\.stringify\\((?:S|NAME)\\)|NO_MIN|readQuantum\\.toString\\(\\))';
  assert.match(body, new RegExp('^ {2}var PROCESSOR_SOURCE = ' + term + '(?:\\s*\\+\\s*' + term + ')*;$'),
    'the block holds only the PROCESSOR_SOURCE declaration');
});

test('the pages expect the version in package.json', () => {
  for (const f of ['app/index.html', 'launcher/game.js']) {
    const m = /var PAGE_VERSION = '([^']*)';/.exec(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    assert.ok(m, f + ' declares PAGE_VERSION');
    assert.equal(m[1], VERSION, f);
  }
});

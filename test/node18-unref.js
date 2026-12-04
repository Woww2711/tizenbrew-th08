'use strict';
// Required by the Node 18 CI job only (node --require ./test/node18-unref.js --test …).
// Node 18's test runner runs root-level test.after() hooks only once the event loop is
// empty; the servers those hooks close keep it busy, so a file would never end. Unref'd
// servers let the loop empty; the requests the tests make keep it alive while they run.
const net = require('node:net');
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function () {
  const r = listen.apply(this, arguments);
  this.unref();
  return r;
};

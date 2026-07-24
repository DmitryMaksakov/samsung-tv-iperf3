#!/usr/bin/env node
/*
 * Guard for the riskiest assumption in the protocol layer.
 *
 * iperf3 matches the streams we report by id and aborts the test outright if one
 * does not correspond to a stream it knows about. We therefore reproduce its
 * numbering (1, 3, 4, 5, ...) from iperf3-protocol.js:streamId. That sequence was
 * derived by observing iperf 3.20 on macOS, and nothing guarantees another build
 * or platform numbers streams identically.
 *
 * This runs a short real test and compares the ids the server reports back
 * against the ones we predicted. Run it once against any new server — notably
 * the Linux iperf3 inside the relay container.
 *
 *   node tools/check-stream-ids.js 192.168.1.1:5202
 */
'use strict';

const proto = require('../app/js/iperf3-protocol.js');
const Session = require('../app/js/iperf3-session.js');
const transport = require('./node-transport.js');

const target = process.argv[2] || '127.0.0.1:5202';
const streams = parseInt(process.argv[3] || '4', 10);
const [host, portStr] = target.split(':');
const port = parseInt(portStr || '5202', 10);

const predicted = [];
for (let i = 0; i < streams; i++) predicted.push(proto.streamId(i));

console.log(`checking stream ids against ${host}:${port} with ${streams} streams`);
console.log(`  predicted by streamId(): [${predicted.join(', ')}]`);

new Session({
  host,
  port,
  duration: 1,
  streams,
  transport,
  onDone: (r) => {
    const actual = ((r.rawServerResults && r.rawServerResults.streams) || []).map((s) => s.id);
    console.log(`  reported by server:     [${actual.join(', ')}]`);

    if (actual.length !== predicted.length) {
      console.error(`\nFAIL: server reported ${actual.length} streams, expected ${predicted.length}`);
      process.exit(1);
    }
    const mismatch = predicted.some((v, i) => v !== actual[i]);
    if (mismatch) {
      console.error('\nFAIL: id sequences differ.');
      console.error('This server numbers streams differently. Update streamId() in');
      console.error('app/js/iperf3-protocol.js to match, or results exchange will break.');
      process.exit(1);
    }
    // Reaching onDone at all already means the server accepted our results —
    // it hangs up on a mismatch — but compare explicitly so a future divergence
    // reports as a clear message rather than a bare connection drop.
    console.log('\nOK: stream id numbering matches.');
    process.exit(0);
  },
  onError: (err) => {
    console.error('\nFAIL: ' + err.message);
    if (/closed unexpectedly/.test(err.message)) {
      console.error('A drop right after sending results is the signature of an id');
      console.error('mismatch or a missing field in the results JSON.');
    }
    process.exit(1);
  }
}).start();

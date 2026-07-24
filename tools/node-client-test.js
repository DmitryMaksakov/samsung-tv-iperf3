#!/usr/bin/env node
/*
 * Drives the shipping iperf3 client against a relay from Node.
 *
 * This is the fast development loop and the calibration instrument: it runs the
 * very same iperf3-protocol.js and iperf3-session.js the TV runs, so a full test
 * can be proven end-to-end without building a .wgt or touching the TV. Only the
 * transport differs — `ws` sockets here, Web Workers on the TV.
 *
 *   node tools/node-client-test.js 192.168.1.1:5202 --duration 10 --streams 4
 */
'use strict';

const Session = require('../app/js/iperf3-session.js');
const transport = require('./node-transport.js');

// ------------------------------------------------------------------ args ---

const argv = process.argv.slice(2);
let target = '127.0.0.1:5202';
let duration = 10;
let streams = 4;
let verbose = false;
let asJson = false;
let reverse = false; // -R: download, server sends and we receive

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--duration' || a === '-t') duration = parseInt(argv[++i], 10);
  else if (a === '--streams' || a === '-P') streams = parseInt(argv[++i], 10);
  else if (a === '--reverse' || a === '-R') reverse = true;
  else if (a === '--verbose' || a === '-v') verbose = true;
  else if (a === '--json') asJson = true;
  else if (a === '--help' || a === '-h') {
    console.log(
      'usage: node-client-test.js [host:port] [-t secs] [-P streams] [-R] [-v] [--json]\n' +
        '  -R  download (server -> client); default is upload'
    );
    process.exit(0);
  } else if (!a.startsWith('-')) target = a;
}

const [host, portStr] = target.split(':');
const port = parseInt(portStr || '5202', 10);

// ----------------------------------------------------------------- drive ---

const mbps = (bps) => (bps / 1e6).toFixed(1);

function run(attempt) {
  const session = new Session({
    host,
    port,
    duration,
    streams,
    reverse,
    transport,
    onLog: (m) => verbose && console.error('[log] ' + m),
    onPhase: (p) => verbose && console.error('[phase] ' + p),
    onProgress: (s) => {
      if (asJson) return;
      process.stderr.write(
        `\r  ${s.elapsed.toFixed(1)}s  ${mbps(s.bitsPerSecond)} Mbit/s  ` +
          `${(s.bytes / 1e6).toFixed(0)} MB ${reverse ? 'received' : 'sent'}   `
      );
    },
    onDone: (r) => {
      if (!asJson) process.stderr.write('\n');
      if (asJson) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        const dir = reverse ? 'download  server -> client' : 'upload  client -> server';
        const line = (label, side, tail) =>
          side
            ? `  ${label}  ${mbps(side.bitsPerSecond)} Mbit/s   ` +
              `${(side.bytes / 1e6).toFixed(1)} MB in ${side.seconds.toFixed(2)}s${tail}`
            : `  ${label}  (not reported)`;
        console.log('');
        console.log(`  target        ${host}:${port}  ${dir}  (${streams} streams, ${duration}s)`);
        // Whichever side received is the honest figure — the sender's count
        // includes bytes that were still in flight when the test ended.
        console.log(line('RECEIVER    ', r.receiver, '   <- authoritative'));
        console.log(line('sender      ', r.sender, ''));
        console.log('');
      }
      process.exit(0);
    },
    onError: (err) => {
      process.stderr.write('\n');
      // The server serves one test at a time; a run that ended moments ago may
      // still be tearing down. Mirrors the retry the TV app performs.
      if (/BUSY/.test(err.message) && attempt < 2) {
        console.error('server busy, retrying in 1s...');
        setTimeout(() => run(attempt + 1), 1000);
        return;
      }
      console.error('FAILED: ' + err.message);
      process.exit(1);
    }
  });

  session.start();

  const onSig = () => {
    console.error('\ninterrupted, aborting cleanly');
    session.abort('SIGINT');
    setTimeout(() => process.exit(130), 300);
  };
  process.once('SIGINT', onSig);
}

run(1);

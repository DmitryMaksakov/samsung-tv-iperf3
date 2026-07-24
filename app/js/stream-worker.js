/*
 * One iperf3 data stream, running off the UI thread.
 *
 * Each parallel stream gets its own Worker and its own WebSocket. Keeping the
 * transfer loop here is what leaves the main thread free enough for Stop to stay
 * responsive while several streams are saturating the link.
 *
 * Uploading, the worker blasts blocks. Downloading, the server does the sending
 * and the worker only counts what arrives — which is the cheaper of the two,
 * since RFC 6455 masks client-to-server frames only, so inbound traffic costs no
 * unmasking.
 *
 * Commands in:  {cmd:'connect', url, cookie} | {cmd:'start', blksize, reverse}
 *               {cmd:'stopTransfer'} | {cmd:'close'}
 * Messages out: {type:'open'} | {type:'bytes', bytes, final} | {type:'error', message}
 */
'use strict';

var ws = null;
var block = null;
var bytes = 0; // sent, or received when downloading
var sending = false;
var frozen = false;
var closed = false;
var reportTimer = null;

var HIGH_WATER = 1 << 20; // 1 MiB of unflushed frames
// Blocks per turn. A high-water check alone is not sufficient: when the socket
// drains as fast as it is filled the loop never exits, the worker wedges, and
// no byte reports or stop commands are ever processed.
var MAX_BURST = 8;

/*
 * Yield without the 4ms clamp browsers apply to nested setTimeout(0). At 128 KiB
 * blocks that clamp would cap a stream near 250 MB/s; MessageChannel schedules a
 * genuine macrotask with no floor, leaving plenty of headroom above Wi-Fi 5.
 */
var chan = null;
var pendingYield = null;
function yieldSoon(fn) {
  if (typeof MessageChannel === 'undefined') {
    setTimeout(fn, 0);
    return;
  }
  if (!chan) {
    chan = new MessageChannel();
    chan.port1.onmessage = function () {
      var f = pendingYield;
      pendingYield = null;
      if (f) f();
    };
  }
  pendingYield = fn;
  chan.port2.postMessage(0);
}

function makeBlock(size) {
  var buf = new Uint8Array(size);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    // getRandomValues rejects requests over 65536 bytes, so fill in chunks.
    for (var off = 0; off < size; off += 65536) {
      crypto.getRandomValues(buf.subarray(off, Math.min(off + 65536, size)));
    }
  } else {
    for (var i = 0; i < size; i++) buf[i] = (i * 31 + 7) & 0xff;
  }
  return buf;
}

function report(isFinal) {
  postMessage({ type: 'bytes', bytes: bytes, final: !!isFinal });
}

function pump() {
  if (!sending || closed || !ws || ws.readyState !== 1 /* OPEN */) return;
  var n = 0;
  while (sending && !closed && ws.bufferedAmount < HIGH_WATER && n < MAX_BURST) {
    ws.send(block);
    bytes += block.byteLength;
    n++;
  }
  if (!sending || closed) return;
  // Socket is backed up: wait a beat instead of spinning.
  if (ws.bufferedAmount >= HIGH_WATER) setTimeout(pump, 1);
  else yieldSoon(pump);
}

function shutdown() {
  closed = true;
  sending = false;
  frozen = true;
  if (reportTimer) {
    clearInterval(reportTimer);
    reportTimer = null;
  }
  if (ws) {
    ws.onopen = ws.onerror = ws.onclose = ws.onmessage = null;
    try {
      ws.close();
    } catch (_) {
      /* already gone */
    }
    ws = null;
  }
}

self.onmessage = function (e) {
  var msg = e.data || {};

  switch (msg.cmd) {
    case 'connect':
      try {
        ws = new WebSocket(msg.url);
        ws.binaryType = 'arraybuffer';
      } catch (err) {
        postMessage({ type: 'error', message: 'cannot open socket: ' + err.message });
        return;
      }
      ws.onopen = function () {
        // Every connection in a test opens with the same 37-byte cookie; that is
        // how the server binds this stream to the run.
        try {
          ws.send(msg.cookie);
        } catch (err) {
          postMessage({ type: 'error', message: 'cookie send failed: ' + err.message });
          return;
        }
        postMessage({ type: 'open' });
      };
      // Every inbound byte on a data stream is test payload, so counting starts
      // at connect rather than at the start command. That closes the window
      // between the server entering TEST_RUNNING and us acting on it, which
      // would otherwise be silently missing from the download figure.
      ws.onmessage = function (ev) {
        if (!frozen) bytes += ev.data.byteLength;
      };
      ws.onerror = function () {
        if (!closed) postMessage({ type: 'error', message: 'stream socket error' });
      };
      ws.onclose = function () {
        // Expected once the test finishes and the server closes its side.
        if (!closed && sending) {
          postMessage({ type: 'error', message: 'stream closed mid-test' });
        }
      };
      break;

    case 'start':
      frozen = false;
      if (!msg.reverse) {
        block = makeBlock(msg.blksize);
        sending = true;
      }
      if (reportTimer) clearInterval(reportTimer);
      reportTimer = setInterval(function () {
        report(false);
      }, 200);
      if (sending) pump();
      break;

    case 'stopTransfer':
      sending = false;
      // The server keeps sending briefly after TEST_END; counting that in-flight
      // data would report more than the test actually measured.
      frozen = true;
      if (reportTimer) {
        clearInterval(reportTimer);
        reportTimer = null;
      }
      // Post the final tally straight away: the session reads byte counts when
      // the server asks for results, which is only a round trip after this.
      report(true);
      break;

    case 'close':
      shutdown();
      break;
  }
};

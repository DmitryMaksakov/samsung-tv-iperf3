/*
 * Node transport for iperf3-session.js — plain `ws` sockets.
 *
 * The TV supplies the same interface backed by Web Workers. Keeping both behind
 * one contract is what lets the Node tools exercise the shipping state machine.
 */
'use strict';

const crypto = require('crypto');
const WebSocket = require('ws');

// A Uint8Array may be a view onto a larger pooled buffer; the explicit
// (buffer, byteOffset, length) form is the only one that slices it correctly.
const toBuf = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);

const HIGH_WATER = 1 << 20; // 1 MiB of unflushed frames
// Blocks per event-loop tick. A high-water check alone is not enough: against a
// fast receiver the buffer drains as fast as it fills, so an unbounded loop
// never yields and starves the duration timer — the test then overruns wildly.
const MAX_BURST = 8;

module.exports = {
  openControl(url) {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    const h = {
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (u8) => ws.send(toBuf(u8)),
      close: () => ws.close()
    };
    ws.on('open', () => h.onopen && h.onopen());
    ws.on('message', (d) => h.onmessage && h.onmessage(new Uint8Array(d)));
    ws.on('close', () => h.onclose && h.onclose());
    ws.on('error', (e) => h.onerror && h.onerror(e));
    return h;
  },

  openStream(url) {
    let ws = null;
    let block = null;
    let bytes = 0; // sent, or received when downloading
    let sending = false;
    let frozen = false;
    let closed = false;

    const pump = () => {
      if (!sending || closed || !ws || ws.readyState !== WebSocket.OPEN) return;
      let n = 0;
      while (sending && !closed && ws.bufferedAmount < HIGH_WATER && n < MAX_BURST) {
        ws.send(block);
        bytes += block.length;
        n++;
      }
      if (!sending || closed) return;
      if (ws.bufferedAmount >= HIGH_WATER) setTimeout(pump, 1);
      else setImmediate(pump);
    };

    const h = {
      onopen: null,
      onerror: null,
      connect(cookie) {
        ws = new WebSocket(url, { perMessageDeflate: false });
        ws.on('open', () => {
          ws.send(toBuf(cookie), () => h.onopen && h.onopen());
        });
        // Every inbound byte on a data stream is test payload, so counting runs
        // from connect rather than from start — otherwise whatever the server
        // sends before we act on TEST_RUNNING goes silently unrecorded.
        ws.on('message', (d) => {
          if (!frozen) bytes += d.length;
        });
        ws.on('error', (e) => h.onerror && h.onerror(e));
      },
      start(blksize, reverse) {
        frozen = false;
        if (!reverse) {
          block = crypto.randomBytes(blksize);
          sending = true;
          pump();
        }
      },
      stopTransfer() {
        sending = false;
        // The server keeps sending briefly after TEST_END; counting that
        // in-flight data would overstate what the test measured.
        frozen = true;
      },
      close() {
        closed = true;
        sending = false;
        frozen = true;
        try {
          if (ws) ws.terminate();
        } catch (_) {
          /* ignore */
        }
      },
      bytes: () => bytes
    };
    return h;
  }
};

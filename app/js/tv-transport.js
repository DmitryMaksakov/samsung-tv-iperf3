/*
 * Browser transport for iperf3-session.js.
 *
 * Satisfies the same contract as tools/node-transport.js, so the state machine
 * the TV runs is the one the Node tools have already exercised. The control
 * channel is low volume and stays on the main thread; each data stream is handed
 * to a Worker.
 */
(function (root) {
  'use strict';

  var WORKER_URL = 'js/stream-worker.js';

  root.TvTransport = {
    openControl: function (url) {
      var ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';

      var h = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: function (u8) {
          // Passing the view sends exactly its bytes; passing u8.buffer would
          // send the whole backing allocation when the view is a slice of one.
          ws.send(u8);
        },
        close: function () {
          try {
            ws.close();
          } catch (_) {
            /* already gone */
          }
        }
      };

      ws.onopen = function () {
        if (h.onopen) h.onopen();
      };
      ws.onmessage = function (e) {
        if (h.onmessage) h.onmessage(new Uint8Array(e.data));
      };
      ws.onclose = function () {
        if (h.onclose) h.onclose();
      };
      ws.onerror = function () {
        if (h.onerror) h.onerror(new Error('control socket error'));
      };
      return h;
    },

    openStream: function (url, index) {
      var worker = new Worker(WORKER_URL);
      var lastBytes = 0;
      var dead = false;

      var h = {
        onopen: null,
        onerror: null,
        connect: function (cookie) {
          // Copy the cookie: structured clone would otherwise share a view whose
          // backing buffer the caller reuses across streams.
          worker.postMessage({ cmd: 'connect', url: url, cookie: cookie.slice() });
        },
        start: function (blksize, reverse) {
          worker.postMessage({ cmd: 'start', blksize: blksize, reverse: !!reverse });
        },
        stopTransfer: function () {
          worker.postMessage({ cmd: 'stopTransfer' });
        },
        close: function () {
          if (dead) return;
          dead = true;
          // terminate() drops the socket immediately, which is what makes an
          // aborted run visible to iperf3 straight away rather than after a
          // graceful close handshake that a wedged worker might never perform.
          try {
            worker.postMessage({ cmd: 'close' });
          } catch (_) {
            /* ignore */
          }
          try {
            worker.terminate();
          } catch (_) {
            /* ignore */
          }
        },
        bytes: function () {
          return lastBytes;
        }
      };

      worker.onmessage = function (e) {
        var msg = e.data || {};
        if (msg.type === 'bytes') {
          lastBytes = msg.bytes;
        } else if (msg.type === 'open') {
          if (h.onopen) h.onopen();
        } else if (msg.type === 'error') {
          if (h.onerror) h.onerror(new Error(msg.message));
        }
      };
      worker.onerror = function (e) {
        if (h.onerror) h.onerror(new Error('worker ' + index + ': ' + (e.message || 'failed')));
      };

      return h;
    }
  };
})(typeof self !== 'undefined' ? self : this);

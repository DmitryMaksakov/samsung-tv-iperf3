/*
 * WebSocket -> TCP relay for iperf3.
 *
 * A Tizen web app has no raw sockets, so the TV cannot open a TCP connection to
 * iperf3 directly. This relay restores that one missing capability and nothing
 * else: every WebSocket connection is paired 1:1 with a fresh TCP connection to
 * the iperf3 server, and bytes are passed through untouched. iperf3's own model
 * — first connection is the control channel, subsequent ones bearing the same
 * cookie are data streams — therefore survives intact.
 *
 * The relay sits on the far side of the link under test, next to iperf3, so the
 * only non-local hop is the TV's Wi-Fi.
 */
'use strict';

const net = require('net');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.RELAY_PORT || '5202', 10);
const IPERF_HOST = process.env.IPERF_HOST || '127.0.0.1';
const IPERF_PORT = parseInt(process.env.IPERF_PORT || '5201', 10);
// Only trips on a genuinely silent socket. Note the control connection is idle
// for the whole test body, so this must exceed the longest supported duration.
const IDLE_TIMEOUT_MS = parseInt(process.env.IDLE_TIMEOUT_MS || '300000', 10);

let connSeq = 0;

const wss = new WebSocketServer({
  port: PORT,
  // Compression would both distort the measurement (the payload is highly
  // compressible) and cap throughput on CPU. It must never be negotiated.
  perMessageDeflate: false,
  // Payload is opaque binary; skip the UTF-8 validity check on the hot path.
  skipUTF8Validation: true,
  maxPayload: 16 * 1024 * 1024
});

wss.on('listening', () => {
  console.log(`[relay] listening on :${PORT} -> tcp ${IPERF_HOST}:${IPERF_PORT}`);
});

wss.on('error', (err) => {
  console.error('[relay] server error:', err.message);
  process.exit(1);
});

wss.on('connection', (ws, req) => {
  const id = ++connSeq;
  const peer = (req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
  let wsBytes = 0; // TV -> iperf3
  let tcpBytes = 0; // iperf3 -> TV

  const tcp = net.connect({ host: IPERF_HOST, port: IPERF_PORT });
  tcp.setNoDelay(true);
  tcp.setTimeout(IDLE_TIMEOUT_MS);

  console.log(`[relay] #${id} open from ${peer}`);

  let closed = false;
  const shutdown = (why) => {
    if (closed) return;
    closed = true;
    console.log(
      `[relay] #${id} close (${why}) up=${(wsBytes / 1e6).toFixed(1)}MB down=${(tcpBytes / 1e6).toFixed(1)}MB`
    );
    tcp.destroy();
    // 1011 = internal endpoint error; harmless for a normal teardown.
    try {
      ws.close();
    } catch (_) {
      /* already gone */
    }
    setTimeout(() => {
      if (ws.readyState !== ws.CLOSED) ws.terminate();
    }, 200).unref();
  };

  // ---- TV -> iperf3 (the loaded direction for an upload test) -------------
  ws.on('message', (data) => {
    if (closed || tcp.destroyed) return;
    wsBytes += data.length;
    if (!tcp.write(data)) {
      // Kernel send buffer is full: stop reading frames until it drains, so
      // backpressure propagates to the TV's TCP window rather than to RAM here.
      ws.pause();
      tcp.once('drain', () => {
        if (!closed) ws.resume();
      });
    }
  });

  // ---- iperf3 -> TV (the loaded direction for a download test) ------------
  tcp.on('data', (chunk) => {
    if (closed || ws.readyState !== ws.OPEN) return;
    tcpBytes += chunk.length;
    // Pause the source until the frame is actually flushed, so only one chunk is
    // ever in flight. That looks like it should throttle a download, but measured
    // 8.9 Gbit/s against 3.7 for upload — roughly 20x the TV's Wi-Fi 5 link, and
    // faster than the send path, because RFC 6455 masks client-to-server frames
    // only, so nothing here has to be unmasked. Left serialised deliberately: a
    // watermark scheme would add complexity to buy headroom that is unusable.
    tcp.pause();
    ws.send(chunk, { binary: true }, (err) => {
      if (err) return shutdown('ws send: ' + err.message);
      if (!closed) tcp.resume();
    });
  });

  tcp.on('connect', () => tcp.setTimeout(IDLE_TIMEOUT_MS));
  tcp.on('timeout', () => shutdown('tcp idle'));
  tcp.on('error', (err) => shutdown('tcp: ' + err.message));
  tcp.on('close', () => shutdown('tcp closed'));

  ws.on('error', (err) => shutdown('ws: ' + err.message));
  // Dropping the WebSocket must tear the TCP connection down promptly: that is
  // what lets iperf3 notice an aborted run and return to listening, which in
  // turn is what makes Stop-then-Start a clean restart rather than a hang.
  ws.on('close', () => shutdown('ws closed'));
});

const bye = () => {
  console.log('[relay] shutting down');
  wss.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGINT', bye);
process.on('SIGTERM', bye);

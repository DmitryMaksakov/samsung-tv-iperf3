/*
 * iperf3 wire protocol — framing primitives.
 *
 * Deliberately free of DOM and Node APIs so the exact same file runs in three
 * places: the TV's main thread (<script>), a Web Worker (importScripts) and
 * Node (require). tools/node-client-test.js therefore exercises the code that
 * actually ships rather than a reimplementation of it.
 *
 * Protocol reference: esnet/iperf src/iperf_api.h + iperf_api.c.
 * The PARAM_EXCHANGE(9) and CREATE_STREAMS(10) values below were additionally
 * confirmed against live iperf 3.19.1 and 3.20 servers.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Iperf3 = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var STATE = {
    TEST_START: 1,
    TEST_RUNNING: 2,
    RESULT_REQUEST: 3, // unused by iperf3
    TEST_END: 4,
    STREAM_BEGIN: 5, // unused
    STREAM_RUNNING: 6, // unused
    STREAM_END: 7, // unused
    ALL_STREAMS_END: 8, // unused
    PARAM_EXCHANGE: 9,
    CREATE_STREAMS: 10,
    SERVER_TERMINATE: 11,
    CLIENT_TERMINATE: 12,
    EXCHANGE_RESULTS: 13,
    DISPLAY_RESULTS: 14,
    IPERF_START: 15,
    IPERF_DONE: 16,
    // Signed chars on the wire; they arrive as unsigned bytes.
    ACCESS_DENIED: 255, // -1: server is busy with another test
    SERVER_ERROR: 254 // -2: followed by two 32-bit ints (error code, errno)
  };

  var STATE_NAMES = {};
  for (var k in STATE) if (STATE.hasOwnProperty(k)) STATE_NAMES[STATE[k]] = k;

  var COOKIE_SIZE = 37; // 36 random chars + NUL
  var DEFAULT_BLKSIZE = 131072; // iperf3's TCP default, 128 KiB
  var CLIENT_VERSION = '3.20';

  // ---------------------------------------------------------------- utf8 ---

  var _enc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  var _dec = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;

  function utf8Encode(str) {
    if (_enc) return _enc.encode(str);
    // Fallback: control-channel payloads are ASCII JSON in practice.
    var out = new Uint8Array(str.length);
    for (var i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
  }

  function utf8Decode(bytes) {
    if (_dec) return _dec.decode(bytes);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  // --------------------------------------------------------------- cookie ---

  // Mirrors iperf3's make_cookie(): 36 chars from a base32-ish alphabet, NUL
  // terminated. Every connection belonging to a test — control and data alike —
  // opens by sending this exact 37-byte blob; that is how the server groups
  // them, and how it tells the control connection (the first one) from streams.
  function makeCookie() {
    var alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    var out = new Uint8Array(COOKIE_SIZE);
    var rnd = new Uint8Array(COOKIE_SIZE - 1);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      crypto.getRandomValues(rnd);
    } else {
      for (var j = 0; j < rnd.length; j++) rnd[j] = Math.floor(Math.random() * 256);
    }
    for (var i = 0; i < COOKIE_SIZE - 1; i++) {
      out[i] = alphabet.charCodeAt(rnd[i] % alphabet.length);
    }
    out[COOKIE_SIZE - 1] = 0;
    return out;
  }

  // -------------------------------------------------------------- framing ---

  // JSON payloads are prefixed with their length as a 32-bit big-endian int.
  function encodeJson(obj) {
    var body = utf8Encode(JSON.stringify(obj));
    var out = new Uint8Array(4 + body.length);
    out[0] = (body.length >>> 24) & 0xff;
    out[1] = (body.length >>> 16) & 0xff;
    out[2] = (body.length >>> 8) & 0xff;
    out[3] = body.length & 0xff;
    out.set(body, 4);
    return out;
  }

  /*
   * Accumulating reader for the control channel.
   *
   * The relay hands us a TCP byte stream wrapped in WebSocket messages, so
   * message boundaries carry no protocol meaning whatsoever: a single message
   * may hold a state byte plus a partial JSON header, and one JSON document may
   * span several messages. Everything is therefore buffered and only consumed
   * once a complete unit is present.
   */
  function ByteReader() {
    this.buf = new Uint8Array(0);
  }

  ByteReader.prototype.push = function (chunk) {
    var add = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (this.buf.length === 0) {
      // Copy: `add` may be a view onto a buffer the caller reuses.
      this.buf = add.slice();
      return;
    }
    var merged = new Uint8Array(this.buf.length + add.length);
    merged.set(this.buf, 0);
    merged.set(add, this.buf.length);
    this.buf = merged;
  };

  ByteReader.prototype.available = function () {
    return this.buf.length;
  };

  /** @return {number} the state byte, or -1 when nothing is buffered. */
  ByteReader.prototype.takeByte = function () {
    if (this.buf.length === 0) return -1;
    var b = this.buf[0];
    this.buf = this.buf.slice(1);
    return b;
  };

  /** @return {object|undefined} undefined when the document is not yet whole. */
  ByteReader.prototype.takeJson = function () {
    if (this.buf.length < 4) return undefined;
    var len =
      ((this.buf[0] << 24) | (this.buf[1] << 16) | (this.buf[2] << 8) | this.buf[3]) >>> 0;
    if (this.buf.length < 4 + len) return undefined;
    var text = utf8Decode(this.buf.slice(4, 4 + len));
    this.buf = this.buf.slice(4 + len);
    return JSON.parse(text);
  };

  /** SERVER_ERROR is trailed by two 32-bit big-endian ints. */
  ByteReader.prototype.takeServerError = function () {
    if (this.buf.length < 8) return undefined;
    var code =
      ((this.buf[0] << 24) | (this.buf[1] << 16) | (this.buf[2] << 8) | this.buf[3]) >>> 0;
    var errno =
      ((this.buf[4] << 24) | (this.buf[5] << 16) | (this.buf[6] << 8) | this.buf[7]) >>> 0;
    this.buf = this.buf.slice(8);
    return { code: code, errno: errno };
  };

  // -------------------------------------------------------------- payloads ---

  /**
   * Test parameters sent in response to PARAM_EXCHANGE.
   * Mirrors the subset of iperf3's send_parameters() that matters for a plain
   * time-based TCP test.
   */
  function buildParams(opts) {
    var p = {
      tcp: true,
      omit: 0,
      time: opts.duration,
      parallel: opts.streams,
      len: opts.blksize || DEFAULT_BLKSIZE,
      client_version: CLIENT_VERSION
    };
    if (opts.reverse) p.reverse = true;
    return p;
  }

  /**
   * iperf3's stream numbering: 1, 3, 4, 5, ... — note the gap at 2.
   *
   * This is not cosmetic. The server looks each reported stream up by id and
   * aborts the whole test with IESTREAMID if one does not match, so naive 1..N
   * numbering makes the server hang up the moment it reads our results. The
   * sequence was derived by capturing a real `iperf3 -c` control channel at
   * -P 1/2/3/4, and is asserted against the target server by
   * tools/check-stream-ids.js.
   */
  function streamId(index) {
    return index === 0 ? 1 : index + 2;
  }

  /**
   * Our side of EXCHANGE_RESULTS.
   *
   * Field-for-field what a real client sends; every one of these is mandatory in
   * iperf 3.20 and omitting any single one causes the server to drop the
   * connection without an error message. In particular `omitted_errors` and
   * `omitted_packets` are newer additions that older protocol write-ups do not
   * mention.
   *
   * A browser can read no TCP-level counters, so retransmits is -1 ("unknown")
   * — the same sentinel iperf3 uses on platforms without TCP_INFO.
   * `congestion_used` is deliberately absent: the real client omits it in this
   * case and the server only expects it alongside actual retransmit reporting.
   *
   * `sender_has_retransmits` follows the direction, which was confirmed by
   * capturing a real client both ways: whichever side is sending reports 0 and
   * whichever side is receiving reports -1. Getting it wrong risks the same
   * silent hang-up as omitting a field.
   */
  function buildResults(streams, elapsedSeconds, reverse) {
    return {
      cpu_util_total: 0,
      cpu_util_user: 0,
      cpu_util_system: 0,
      sender_has_retransmits: reverse ? -1 : 0,
      streams: streams.map(function (s, i) {
        return {
          id: streamId(i),
          bytes: s.bytes,
          retransmits: -1,
          jitter: 0,
          errors: 0,
          omitted_errors: 0,
          packets: 0,
          omitted_packets: 0,
          start_time: 0,
          end_time: elapsedSeconds
        };
      })
    };
  }

  /**
   * Pull the authoritative receiver-side total out of the server's results.
   * This — not our own send counter — is the number the UI headlines, because
   * bytes handed to a socket are not bytes that arrived.
   */
  function summarizeServerResults(results) {
    var bytes = 0;
    var seconds = 0;
    var list = (results && results.streams) || [];
    for (var i = 0; i < list.length; i++) {
      bytes += list[i].bytes || 0;
      var span = (list[i].end_time || 0) - (list[i].start_time || 0);
      if (span > seconds) seconds = span;
    }
    return {
      bytes: bytes,
      seconds: seconds,
      bitsPerSecond: seconds > 0 ? (bytes * 8) / seconds : 0,
      streamCount: list.length
    };
  }

  function stateName(b) {
    return STATE_NAMES[b] || 'UNKNOWN(' + b + ')';
  }

  return {
    STATE: STATE,
    STATE_NAMES: STATE_NAMES,
    COOKIE_SIZE: COOKIE_SIZE,
    DEFAULT_BLKSIZE: DEFAULT_BLKSIZE,
    CLIENT_VERSION: CLIENT_VERSION,
    makeCookie: makeCookie,
    encodeJson: encodeJson,
    streamId: streamId,
    ByteReader: ByteReader,
    buildParams: buildParams,
    buildResults: buildResults,
    summarizeServerResults: summarizeServerResults,
    stateName: stateName,
    utf8Encode: utf8Encode,
    utf8Decode: utf8Decode
  };
});

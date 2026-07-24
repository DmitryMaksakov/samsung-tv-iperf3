/*
 * iperf3 client state machine — transport agnostic.
 *
 * Holds the whole control-channel conversation but owns no sockets itself. A
 * `transport` supplies them, which is what lets the TV drive data streams from
 * Web Workers while tools/node-client-test.js drives them from plain `ws` — both
 * exercising this same state machine.
 *
 * transport.openControl(url) -> {
 *     onopen, onmessage(Uint8Array), onclose, onerror(err),
 *     send(Uint8Array), close()
 *   }
 * transport.openStream(url, index) -> {
 *     onopen,                   // fires once the 37-byte cookie has been written
 *     onerror(err),
 *     connect(cookie),          // open socket, then send cookie
 *     start(blksize, reverse),  // blast blocks, or just count what arrives
 *     stopTransfer(),           // end the transfer, leave the socket open
 *     close(),                  // tear the socket down
 *     bytes()                   // bytes sent, or bytes received when reverse
 *   }
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./iperf3-protocol.js'));
  } else {
    root.Iperf3Session = factory(root.Iperf3);
  }
})(typeof self !== 'undefined' ? self : this, function (proto) {
  'use strict';

  var S = proto.STATE;

  function noop() {}

  /**
   * @param {object} opts
   *   host, port, duration, streams, blksize, transport,
   *   onLog(msg), onPhase(name), onProgress(stats), onDone(result), onError(err)
   */
  function Session(opts) {
    this.opts = opts;
    this.transport = opts.transport;
    this.duration = opts.duration;
    this.streamCount = opts.streams;
    this.blksize = opts.blksize || proto.DEFAULT_BLKSIZE;
    // Download: the server sends and we receive. The control conversation is
    // identical either way — we still drive the duration timer, still send
    // TEST_END and still report first — only the data direction flips.
    this.reverse = !!opts.reverse;
    this.url = 'ws://' + opts.host + ':' + opts.port;

    this.onLog = opts.onLog || noop;
    this.onPhase = opts.onPhase || noop;
    this.onProgress = opts.onProgress || noop;
    this.onDone = opts.onDone || noop;
    this.onError = opts.onError || noop;

    this.cookie = null;
    this.control = null;
    this.reader = new proto.ByteReader();
    this.streams = [];
    this.finished = false;
    this.aborted = false;
    this.testStartedAt = 0;
    this.elapsedSeconds = 0;
    this.serverResults = null;
    this.durationTimer = null;
    this.progressTimer = null;
    // 'states' = expecting a state byte; 'server-results' = expecting a JSON doc.
    this.readPhase = 'states';
  }

  // ------------------------------------------------------------ lifecycle ---

  Session.prototype.start = function () {
    var self = this;
    this.cookie = proto.makeCookie();
    this.onPhase('connecting');
    this.onLog('connecting to ' + this.url);

    var c;
    try {
      c = this.transport.openControl(this.url);
    } catch (err) {
      return this.fail('cannot open control connection: ' + err.message);
    }
    this.control = c;

    c.onopen = function () {
      if (self.aborted) return;
      self.onLog('control connected, sending cookie');
      c.send(self.cookie);
    };
    c.onmessage = function (bytes) {
      if (self.aborted) return;
      self.reader.push(bytes);
      self.pump();
    };
    c.onerror = function (err) {
      if (self.aborted) return;
      self.fail('control socket: ' + ((err && err.message) || err));
    };
    c.onclose = function () {
      if (self.aborted || self.finished) return;
      self.fail('control connection closed unexpectedly');
    };
  };

  /**
   * Tear everything down. Idempotent, and safe to call at any point in the
   * conversation — this is what makes Stop-then-Start a clean restart.
   */
  Session.prototype.abort = function (reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.clearTimers();

    // Best effort: tell the server so it aborts its side promptly instead of
    // waiting to notice dropped sockets.
    try {
      if (this.control) this.control.send(new Uint8Array([S.CLIENT_TERMINATE]));
    } catch (_) {
      /* socket already unusable */
    }

    for (var i = 0; i < this.streams.length; i++) {
      try {
        this.streams[i].close();
      } catch (_) {
        /* ignore */
      }
    }
    this.streams = [];

    var c = this.control;
    this.control = null;
    if (c) {
      c.onopen = c.onmessage = c.onclose = c.onerror = noop;
      // Small grace period so CLIENT_TERMINATE gets on the wire ahead of FIN.
      setTimeout(function () {
        try {
          c.close();
        } catch (_) {
          /* ignore */
        }
      }, 150);
    }
    this.onLog('aborted' + (reason ? ': ' + reason : ''));
    this.onPhase('idle');
  };

  Session.prototype.clearTimers = function () {
    if (this.durationTimer) clearTimeout(this.durationTimer);
    if (this.progressTimer) clearInterval(this.progressTimer);
    this.durationTimer = null;
    this.progressTimer = null;
  };

  Session.prototype.fail = function (msg) {
    if (this.aborted || this.finished) return;
    this.finished = true;
    this.clearTimers();
    this.abort();
    this.aborted = true;
    this.onError(new Error(msg));
  };

  // -------------------------------------------------------- control pump ---

  /*
   * Drain everything currently buffered. One WebSocket message may carry several
   * protocol units, or half of one, so this loops until it can make no further
   * progress rather than assuming one message means one unit.
   */
  Session.prototype.pump = function () {
    var progressed = true;
    while (progressed && !this.aborted && !this.finished) {
      progressed = false;

      if (this.readPhase === 'server-results') {
        var results = this.reader.takeJson();
        if (results === undefined) break;
        this.serverResults = results;
        this.readPhase = 'states';
        this.onLog('received server results');
        progressed = true;
        continue;
      }

      if (this.reader.available() < 1) break;
      var state = this.reader.takeByte();
      progressed = true;
      this.handleState(state);
    }
  };

  Session.prototype.handleState = function (state) {
    this.onLog('<- ' + proto.stateName(state));

    switch (state) {
      case S.PARAM_EXCHANGE:
        var params = proto.buildParams({
          duration: this.duration,
          streams: this.streamCount,
          blksize: this.blksize,
          reverse: this.reverse
        });
        this.onLog('-> params ' + JSON.stringify(params));
        this.control.send(proto.encodeJson(params));
        break;

      case S.CREATE_STREAMS:
        this.onPhase('creating-streams');
        this.openStreams();
        break;

      case S.TEST_START:
        this.onPhase('starting');
        break;

      case S.TEST_RUNNING:
        this.beginSending();
        break;

      case S.EXCHANGE_RESULTS:
        // Client sends its results first, then reads the server's.
        var mine = proto.buildResults(
          this.streams.map(function (s) {
            return { bytes: s.bytes() };
          }),
          this.elapsedSeconds,
          this.reverse
        );
        this.control.send(proto.encodeJson(mine));
        this.readPhase = 'server-results';
        break;

      case S.DISPLAY_RESULTS:
        this.control.send(new Uint8Array([S.IPERF_DONE]));
        this.complete();
        break;

      case S.IPERF_DONE:
        this.complete();
        break;

      case S.ACCESS_DENIED:
        // The server is single-test; this is the expected response when another
        // run is still tearing down. The caller retries.
        this.fail('BUSY: server is already running a test');
        break;

      case S.SERVER_ERROR:
        var e = this.reader.takeServerError();
        this.fail('server error' + (e ? ' code=' + e.code + ' errno=' + e.errno : ''));
        break;

      case S.SERVER_TERMINATE:
        this.fail('server terminated the test');
        break;

      default:
        this.onLog('ignoring unexpected state byte ' + state);
        break;
    }
  };

  // -------------------------------------------------------------- streams ---

  /*
   * Connect data streams one at a time.
   *
   * iperf3 numbers streams in accept order, and our results JSON reports them by
   * index. Connecting in parallel would let accept order diverge from our own,
   * mislabelling per-stream figures. Serialising costs a few milliseconds on a
   * LAN and removes the ambiguity.
   */
  Session.prototype.openStreams = function () {
    var self = this;
    var index = 0;

    function next() {
      if (self.aborted || self.finished) return;
      if (index >= self.streamCount) {
        self.onLog('all ' + self.streamCount + ' streams connected');
        return; // Server sends TEST_START once it has accepted them all.
      }
      var i = index++;
      var handle;
      try {
        handle = self.transport.openStream(self.url, i);
      } catch (err) {
        return self.fail('cannot open stream ' + i + ': ' + err.message);
      }
      self.streams.push(handle);
      handle.onopen = function () {
        if (self.aborted || self.finished) return;
        next();
      };
      handle.onerror = function (err) {
        if (self.aborted || self.finished) return;
        self.fail('stream ' + i + ': ' + ((err && err.message) || err));
      };
      handle.connect(self.cookie);
    }

    next();
  };

  Session.prototype.beginSending = function () {
    var self = this;
    this.onPhase('running');
    this.testStartedAt = Date.now();

    for (var i = 0; i < this.streams.length; i++) {
      this.streams[i].start(this.blksize, this.reverse);
    }

    this.progressTimer = setInterval(function () {
      if (self.aborted || self.finished) return;
      self.onProgress(self.snapshot());
    }, 250);

    this.durationTimer = setTimeout(function () {
      if (self.aborted || self.finished) return;
      self.endTest();
    }, this.duration * 1000);
  };

  Session.prototype.endTest = function () {
    this.clearTimers();
    this.elapsedSeconds = (Date.now() - this.testStartedAt) / 1000;
    this.onPhase('finishing');
    this.onLog('-> TEST_END after ' + this.elapsedSeconds.toFixed(2) + 's');

    // Stop transferring, but keep the stream sockets open: iperf3 closes them
    // only after results are exchanged, and dropping them early looks to the
    // server like an aborted run.
    for (var i = 0; i < this.streams.length; i++) this.streams[i].stopTransfer();

    this.control.send(new Uint8Array([S.TEST_END]));
  };

  Session.prototype.snapshot = function () {
    var total = 0;
    var per = [];
    for (var i = 0; i < this.streams.length; i++) {
      var b = this.streams[i].bytes();
      per.push(b);
      total += b;
    }
    var elapsed = this.testStartedAt ? (Date.now() - this.testStartedAt) / 1000 : 0;
    return {
      elapsed: elapsed,
      remaining: Math.max(0, this.duration - elapsed),
      bytes: total,
      perStream: per,
      bitsPerSecond: elapsed > 0 ? (total * 8) / elapsed : 0
    };
  };

  Session.prototype.complete = function () {
    if (this.finished) return;
    this.finished = true;
    this.clearTimers();

    var counted = this.snapshot();
    var remote = this.serverResults
      ? proto.summarizeServerResults(this.serverResults)
      : null;
    var local = {
      bytes: counted.bytes,
      seconds: this.elapsedSeconds,
      bitsPerSecond:
        this.elapsedSeconds > 0 ? (counted.bytes * 8) / this.elapsedSeconds : 0,
      perStream: counted.perStream
    };

    for (var i = 0; i < this.streams.length; i++) {
      try {
        this.streams[i].close();
      } catch (_) {
        /* ignore */
      }
    }
    this.streams = [];
    if (this.control) {
      var c = this.control;
      this.control = null;
      c.onclose = noop;
      setTimeout(function () {
        try {
          c.close();
        } catch (_) {
          /* ignore */
        }
      }, 100);
    }

    this.onPhase('done');
    this.onDone({
      reverse: this.reverse,
      // What this client counted, and what the server reported.
      local: local,
      remote: remote,
      // Bytes handed to a socket are not bytes that arrived, so the receiver's
      // figure is the honest one. Which side that is depends on the direction:
      // uploading, the server received; downloading, we did.
      receiver: this.reverse ? local : remote,
      sender: this.reverse ? remote : local,
      rawServerResults: this.serverResults
    });
  };

  return Session;
});

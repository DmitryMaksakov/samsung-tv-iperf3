/*
 * Run lifecycle: one test at a time, and Stop-then-Start always begins clean.
 *
 * The guarantee is built on a monotonic `runId`. Stopping bumps it, which
 * silently invalidates every callback still in flight from the old session —
 * late worker byte counts, a pending retry, a socket close notification — so
 * none of them can write into the UI or the stats of the run that replaced them.
 * Nothing is ever reused across runs: each Start constructs a fresh Session,
 * fresh Workers and fresh sockets.
 */
(function (root) {
  'use strict';

  var Session = root.Iperf3Session;

  // The server runs one test at a time. A run aborted a moment ago can still be
  // tearing down, and answers ACCESS_DENIED until it is finished.
  var BUSY_RETRIES = 3;
  var BUSY_RETRY_MS = 1000;

  function TestController(handlers) {
    this.h = handlers || {};
    this.runId = 0;
    this.session = null;
    this.retryTimer = null;
    this.running = false;
  }

  TestController.prototype.isRunning = function () {
    return this.running;
  };

  TestController.prototype.start = function (config) {
    // Unconditional teardown first: Start is also the recovery path from a run
    // that failed, was aborted, or is somehow still alive.
    this.stop(true);
    var id = ++this.runId;
    this.running = true;
    if (this.h.onStateChange) this.h.onStateChange(true);
    this.launch(config, id, 1);
  };

  TestController.prototype.launch = function (config, id, attempt) {
    var self = this;

    // Every callback from this session is fenced by the run token.
    function guard(fn) {
      return function (arg) {
        if (id !== self.runId) return;
        if (fn) fn(arg);
      };
    }

    var session = new Session({
      host: config.host,
      port: config.port,
      duration: config.duration,
      streams: config.streams,
      blksize: config.blksize,
      reverse: config.reverse,
      transport: root.TvTransport,
      onLog: guard(this.h.onLog),
      onPhase: guard(this.h.onPhase),
      onProgress: guard(this.h.onProgress),
      onDone: guard(function (result) {
        self.running = false;
        self.session = null;
        if (self.h.onStateChange) self.h.onStateChange(false);
        if (self.h.onDone) self.h.onDone(result);
      }),
      onError: function (err) {
        if (id !== self.runId) return;
        if (/BUSY/.test(err.message) && attempt < BUSY_RETRIES) {
          if (self.h.onLog) {
            self.h.onLog('server busy, retrying (' + attempt + '/' + (BUSY_RETRIES - 1) + ')');
          }
          if (self.h.onPhase) self.h.onPhase('retrying');
          self.retryTimer = setTimeout(function () {
            if (id !== self.runId) return;
            self.launch(config, id, attempt + 1);
          }, BUSY_RETRY_MS);
          return;
        }
        self.running = false;
        self.session = null;
        if (self.h.onStateChange) self.h.onStateChange(false);
        if (self.h.onError) self.h.onError(err);
      }
    });

    this.session = session;
    session.start();
  };

  /** Idempotent. `silent` suppresses the state notification during a restart. */
  TestController.prototype.stop = function (silent) {
    // Bumping first is what orphans any callback that fires during teardown.
    this.runId++;

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.session) {
      try {
        this.session.abort('stopped');
      } catch (_) {
        /* teardown is best effort */
      }
      this.session = null;
    }
    var was = this.running;
    this.running = false;
    if (was && !silent && this.h.onStateChange) this.h.onStateChange(false);
  };

  root.TestController = TestController;
})(typeof self !== 'undefined' ? self : this);

/*
 * Screen and remote handling.
 *
 * Everything is driven by the D-pad: Up/Down moves between rows, Left/Right
 * changes the focused value, OK activates, Return backs out.
 *
 * The address is edited in place, one octet at a time — Left/Right selects an
 * octet, Up/Down changes it. An earlier build used a pop-up numeric keypad; it
 * relied on `inset: 0`, which is Chrome 87 while Tizen 6.5 is Chromium 85, so the
 * overlay never laid out and the address could not be changed on the TV at all.
 * Editing inline needs no overlay and nothing newer than the platform provides.
 */
(function (root) {
  'use strict';

  var KEY = {
    LEFT: 37,
    UP: 38,
    RIGHT: 39,
    DOWN: 40,
    ENTER: 13,
    BACK: 10009,
    BACK_ALT: 461,
    EXIT: 10182
  };

  var STORE_KEY = 'iperf3tv.settings';
  var MRU_KEY = 'iperf3tv.mru';
  var LOG_LIMIT = 60;
  var SAMPLE_LIMIT = 300;

  // Written by tools/build-wgt.sh into js/defaults.js. The literal fallback only
  // matters if that file fails to load.
  var BUILD = root.IPERF3TV_DEFAULTS || {
    direction: 'download',
    host: '192.168.1.1',
    port: 5202,
    duration: 10,
    streams: 4
  };
  var DEFAULTS = {
    // Download (server -> TV) is the everyday case: it is how media reaches the TV.
    direction: BUILD.direction || 'download',
    host: BUILD.host,
    port: BUILD.port,
    duration: BUILD.duration,
    streams: BUILD.streams
  };

  var DIRECTIONS = ['download', 'upload'];
  var DURATIONS = [5, 10, 30, 60];
  var STREAM_COUNTS = [1, 2, 4, 8];

  // Press-and-hold ramps the step. Walking an octet from 8 to 192 is 184 presses
  // at a fixed step of 1; ramping reaches any value in roughly fifteen.
  var ACCEL_WINDOW_MS = 400;
  var HOST_STEPS = [1, 5, 25];
  var PORT_STEPS = [1, 10, 100];

  var ROWS = [
    {
      key: 'direction',
      label: 'Direction',
      choices: DIRECTIONS,
      fmt: function (s) {
        return s.direction === 'download' ? 'Download' : 'Upload';
      }
    },
    {
      key: 'host',
      label: 'Target',
      edit: 'ip',
      // Left/Right walks previously used addresses, so the octet editor is only
      // needed for one that has never been entered before.
      mru: true,
      fmt: function (s) {
        return s.host;
      }
    },
    {
      key: 'port',
      label: 'Port',
      edit: 'number',
      fmt: function (s) {
        return String(s.port);
      }
    },
    {
      key: 'duration',
      label: 'Duration',
      choices: DURATIONS,
      fmt: function (s) {
        return s.duration + 's';
      }
    },
    {
      key: 'streams',
      label: 'Streams',
      choices: STREAM_COUNTS,
      fmt: function (s) {
        return String(s.streams);
      }
    }
  ];

  var settings = null;
  var mru = [];
  var focusIndex = ROWS.length; // start on the button
  var running = false;
  var samples = [];
  var peak = 0;
  var handlers = {};
  var el = {};

  // { key, seg, original } while an inline edit is in progress, else null.
  var editing = null;
  var accel = { dir: 0, count: 0, at: 0 };

  // ------------------------------------------------------------ persistence ---

  /** Identifies the defaults this .wgt was built with. */
  function buildSig() {
    return (
      DEFAULTS.direction +
      '@' + DEFAULTS.host + ':' + DEFAULTS.port +
      '/' + DEFAULTS.duration + '/' + DEFAULTS.streams
    );
  }

  function load() {
    settings = {};
    for (var k in DEFAULTS) settings[k] = DEFAULTS[k];
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        // A .wgt rebuilt with different defaults overrides whatever the TV had
        // stored; on-screen edits survive as long as the build is unchanged.
        // This is also the recovery path if on-screen editing ever breaks again:
        // rebuild with --host and reinstall.
        if (saved.buildSig === buildSig()) {
          for (var j in DEFAULTS) if (saved[j] !== undefined) settings[j] = saved[j];
        }
      }
      var m = localStorage.getItem(MRU_KEY);
      mru = m ? JSON.parse(m) : [];
    } catch (_) {
      /* storage unavailable or corrupt: defaults are fine */
    }
    if (mru.indexOf(settings.host) === -1) mru.unshift(settings.host);
  }

  function save() {
    try {
      var blob = {};
      for (var k in DEFAULTS) blob[k] = settings[k];
      blob.buildSig = buildSig();
      localStorage.setItem(STORE_KEY, JSON.stringify(blob));
      localStorage.setItem(MRU_KEY, JSON.stringify(mru.slice(0, 6)));
    } catch (_) {
      /* non-fatal */
    }
  }

  function rememberHost(host) {
    var i = mru.indexOf(host);
    if (i !== -1) mru.splice(i, 1);
    mru.unshift(host);
    mru = mru.slice(0, 6);
  }

  // ----------------------------------------------------------------- octets ---

  /** @return {number[]|null} four octets, or null if not a dotted-quad. */
  function parseOctets(host) {
    var parts = String(host).split('.');
    if (parts.length !== 4) return null;
    var out = [];
    for (var i = 0; i < 4; i++) {
      if (!/^\d{1,3}$/.test(parts[i])) return null;
      var n = parseInt(parts[i], 10);
      if (n < 0 || n > 255) return null;
      out.push(n);
    }
    return out;
  }

  /** Consecutive presses in one direction escalate the step. */
  function accelTier(dir) {
    var now = new Date().getTime();
    if (dir !== accel.dir || now - accel.at > ACCEL_WINDOW_MS) {
      accel.dir = dir;
      accel.count = 0;
    }
    accel.at = now;
    accel.count++;
    if (accel.count <= 3) return 0;
    if (accel.count <= 8) return 1;
    return 2;
  }

  function resetAccel() {
    accel.dir = 0;
    accel.count = 0;
    accel.at = 0;
  }

  // ------------------------------------------------------------- edit mode ---

  function beginEdit() {
    var row = ROWS[focusIndex];
    if (!row || !row.edit) return;
    if (row.edit === 'ip' && !parseOctets(settings.host)) {
      // A stored hostname has no octets to step through; fall back to the build
      // default so the editor always has something valid to work from.
      settings.host = DEFAULTS.host;
    }
    editing = { key: row.key, seg: 0, original: settings[row.key] };
    resetAccel();
  }

  function commitEdit() {
    if (!editing) return;
    if (editing.key === 'host') rememberHost(settings.host);
    editing = null;
    resetAccel();
    save();
  }

  function cancelEdit() {
    if (!editing) return;
    settings[editing.key] = editing.original;
    editing = null;
    resetAccel();
  }

  function editAdjust(dir) {
    var tier = accelTier(dir);
    if (editing.key === 'host') {
      var oct = parseOctets(settings.host) || parseOctets(DEFAULTS.host);
      var v = oct[editing.seg] + dir * HOST_STEPS[tier];
      // Wrapping makes high values reachable by stepping down from 0.
      oct[editing.seg] = ((v % 256) + 256) % 256;
      settings.host = oct.join('.');
    } else {
      var p = settings.port + dir * PORT_STEPS[tier];
      settings.port = p < 1 ? 1 : p > 65535 ? 65535 : p;
    }
  }

  // ---------------------------------------------------------------- render ---

  function hostHtml() {
    var oct = parseOctets(settings.host);
    if (!oct) return settings.host;
    var parts = [];
    for (var i = 0; i < 4; i++) {
      var active = editing && editing.key === 'host' && editing.seg === i;
      parts.push('<span class="seg' + (active ? ' active' : '') + '">' + oct[i] + '</span>');
    }
    return parts.join('<span class="dot">.</span>');
  }

  function valueHtml(row) {
    if (row.key === 'host') return hostHtml();
    if (row.key === 'port' && editing && editing.key === 'port') {
      return '<span class="seg active">' + settings.port + '</span>';
    }
    return row.fmt(settings);
  }

  function renderSettings() {
    var ul = el.settings;
    ul.innerHTML = '';
    ul.className = running ? 'locked' : '';
    for (var i = 0; i < ROWS.length; i++) {
      var row = ROWS[i];
      var li = document.createElement('li');
      var cls = [];
      if (!running && i === focusIndex) cls.push('focused');
      if (editing && editing.key === row.key) cls.push('editing');
      li.className = cls.join(' ');
      // Arrows advertise Left/Right; during an edit the highlighted segment is
      // the affordance instead.
      var arrows = (row.choices || row.mru) && !editing;
      li.innerHTML =
        '<span class="label">' +
        row.label +
        '</span><span class="value">' +
        (arrows ? '<span class="arrows">&#9668;</span>' : '') +
        valueHtml(row) +
        (arrows ? '<span class="arrows">&#9658;</span>' : '') +
        '</span>';
      ul.appendChild(li);
    }
    el.statTarget.textContent = settings.host;
  }

  function renderButton() {
    el.startStop.textContent = running ? 'STOP' : 'START';
    el.startStop.className =
      'button' +
      (running ? ' running' : '') +
      (focusIndex === ROWS.length && !editing ? ' focused' : '');
  }

  function renderHint() {
    if (editing) {
      el.hint.innerHTML =
        (editing.key === 'host' ? '&#9668;&#9658; segment &nbsp; ' : '') +
        '&#9650;&#9660; value &nbsp; OK done &nbsp; RETURN cancel';
    } else {
      el.hint.innerHTML =
        '&#9650;&#9660; move &nbsp; &#9668;&#9658; change &nbsp; OK select &nbsp; RETURN exit';
    }
  }

  function render() {
    renderSettings();
    renderButton();
    renderHint();
    // The header names the direction data actually flows, so it stays truthful
    // when the setting changes.
    el.dirLabel.innerHTML =
      settings.direction === 'download' ? 'SERVER &rarr; TV' : 'TV &rarr; SERVER';
    el.statSentLabel.textContent =
      settings.direction === 'download' ? 'received' : 'sent';
  }

  // ------------------------------------------------------------- sparkline ---

  function drawSpark() {
    var c = el.spark;
    var ctx = c.getContext('2d');
    var w = c.width;
    var h = c.height;
    ctx.clearRect(0, 0, w, h);

    // Baseline so an empty graph still reads as a graph.
    ctx.strokeStyle = '#1c2126';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, h - 1);
    ctx.lineTo(w, h - 1);
    ctx.stroke();

    if (samples.length < 2) return;

    var max = Math.max(peak, 1) * 1.15;
    var step = w / (SAMPLE_LIMIT - 1);
    var x0 = w - (samples.length - 1) * step;

    ctx.beginPath();
    ctx.moveTo(x0, h);
    for (var i = 0; i < samples.length; i++) {
      var x = x0 + i * step;
      var y = h - (samples[i] / max) * (h - 6);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(x0 + (samples.length - 1) * step, h);
    ctx.closePath();

    var grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(79, 209, 165, 0.42)');
    grad.addColorStop(1, 'rgba(79, 209, 165, 0.02)');
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (var k = 0; k < samples.length; k++) {
      var px = x0 + k * step;
      var py = h - (samples[k] / max) * (h - 6);
      if (k === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = '#4fd1a5';
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  // -------------------------------------------------------------- keyboard ---

  function adjust(dir) {
    var row = ROWS[focusIndex];
    if (!row) return;
    if (row.choices) {
      var idx = row.choices.indexOf(settings[row.key]);
      if (idx === -1) idx = 0;
      idx = (idx + dir + row.choices.length) % row.choices.length;
      settings[row.key] = row.choices[idx];
      save();
    } else if (row.mru && mru.length > 1) {
      var mi = mru.indexOf(settings.host);
      if (mi === -1) mi = 0;
      mi = (mi + dir + mru.length) % mru.length;
      settings.host = mru[mi];
      save();
    }
  }

  function activate() {
    if (focusIndex === ROWS.length) {
      if (handlers.onToggle) handlers.onToggle();
      return;
    }
    beginEdit();
  }

  function exitApp() {
    try {
      // eslint-disable-next-line no-undef
      tizen.application.getCurrentApplication().exit();
    } catch (_) {
      /* not on a TV — nothing to exit */
    }
  }

  function onEditKey(code) {
    switch (code) {
      case KEY.LEFT:
        if (editing.key === 'host') {
          editing.seg = (editing.seg + 3) % 4;
          resetAccel();
        }
        break;
      case KEY.RIGHT:
        if (editing.key === 'host') {
          editing.seg = (editing.seg + 1) % 4;
          resetAccel();
        }
        break;
      case KEY.UP:
        editAdjust(1);
        break;
      case KEY.DOWN:
        editAdjust(-1);
        break;
      case KEY.ENTER:
        commitEdit();
        break;
      case KEY.BACK:
      case KEY.BACK_ALT:
        // Backs out of the edit, not out of the app.
        cancelEdit();
        break;
      default:
        return false;
    }
    return true;
  }

  function onKey(e) {
    var code = e.keyCode;

    if (editing) {
      if (!onEditKey(code)) return;
      e.preventDefault();
      render();
      return;
    }

    switch (code) {
      case KEY.UP:
        // While a test runs the settings are locked, so the button is the only
        // stop on the focus ring.
        if (!running) focusIndex = Math.max(0, focusIndex - 1);
        break;
      case KEY.DOWN:
        if (!running) focusIndex = Math.min(ROWS.length, focusIndex + 1);
        break;
      case KEY.LEFT:
        if (!running) adjust(-1);
        break;
      case KEY.RIGHT:
        if (!running) adjust(1);
        break;
      case KEY.ENTER:
        activate();
        break;
      case KEY.BACK:
      case KEY.BACK_ALT:
      case KEY.EXIT:
        exitApp();
        return;
      default:
        return;
    }
    e.preventDefault();
    render();
  }

  // ------------------------------------------------------------------- api ---

  var UI = {
    init: function (h) {
      handlers = h || {};
      [
        'settings', 'startStop', 'mbps', 'phase', 'spark', 'log', 'linkInfo', 'hint',
        'dirLabel', 'statElapsed', 'statSent', 'statSentLabel', 'statPeak', 'statTarget'
      ].forEach(function (id) {
        el[id] = document.getElementById(id);
      });

      load();

      // Match the backing store to the laid-out size or the graph draws blurry.
      var c = el.spark;
      c.width = c.clientWidth;
      c.height = c.clientHeight;

      document.addEventListener('keydown', onKey);
      render();
      drawSpark();
      return settings;
    },

    getConfig: function () {
      return {
        host: settings.host,
        port: settings.port,
        duration: settings.duration,
        streams: settings.streams,
        direction: settings.direction,
        // iperf3's own term for it: reverse means the server sends.
        reverse: settings.direction === 'download'
      };
    },

    setRunning: function (v) {
      running = v;
      if (running) {
        // Settings lock during a run; leaving an edit open would strand it.
        if (editing) commitEdit();
        focusIndex = ROWS.length;
      }
      render();
    },

    setPhase: function (text, isError) {
      el.phase.textContent = text;
      el.phase.className = isError ? 'phase error' : 'phase';
    },

    setThroughput: function (mbps) {
      if (mbps === null) {
        el.mbps.textContent = '—';
        el.mbps.className = 'idle';
        return;
      }
      el.mbps.className = '';
      el.mbps.textContent = mbps >= 100 ? mbps.toFixed(0) : mbps.toFixed(1);
    },

    pushSample: function (mbps) {
      samples.push(mbps);
      if (samples.length > SAMPLE_LIMIT) samples.shift();
      if (mbps > peak) peak = mbps;
      el.statPeak.textContent = peak >= 100 ? peak.toFixed(0) : peak.toFixed(1);
      drawSpark();
    },

    setStats: function (s) {
      if (s.elapsed !== undefined) el.statElapsed.textContent = s.elapsed.toFixed(1) + 's';
      if (s.bytes !== undefined) {
        el.statSent.textContent =
          s.bytes >= 1e9
            ? (s.bytes / 1e9).toFixed(2) + ' GB'
            : (s.bytes / 1e6).toFixed(0) + ' MB';
      }
    },

    setLinkInfo: function (text) {
      el.linkInfo.textContent = text;
    },

    log: function (msg, cls) {
      var d = document.createElement('div');
      if (cls) d.className = cls;
      d.textContent = msg;
      // The list is rendered column-reverse, so prepending keeps the newest line
      // pinned to the bottom without any scroll handling.
      el.log.insertBefore(d, el.log.firstChild);
      while (el.log.childNodes.length > LOG_LIMIT) {
        el.log.removeChild(el.log.lastChild);
      }
    },

    clearRun: function () {
      samples = [];
      peak = 0;
      // Each run starts a fresh log. Carrying entries over pushed the panel past
      // its height, where the older lines were squashed into each other.
      el.log.innerHTML = '';
      el.statElapsed.textContent = '0.0s';
      el.statSent.textContent = '0 MB';
      el.statPeak.textContent = '—';
      UI.setThroughput(null);
      drawSpark();
    }
  };

  root.UI = UI;
})(typeof self !== 'undefined' ? self : this);

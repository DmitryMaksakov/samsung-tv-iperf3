/*
 * Bootstrap: wires the remote-driven UI to the test controller.
 */
(function (root) {
  'use strict';

  var controller = null;

  function toMbps(bps) {
    return bps / 1e6;
  }

  /*
   * The TV's own link details, if the Samsung Web API happens to be present.
   * Every call is guarded individually: this is a nicety, and on a desktop
   * browser — or a TV where the shim is missing — the app must still work.
   */
  function showLinkInfo() {
    var bits = [];
    try {
      var net = root.webapis && root.webapis.network;
      if (!net) throw new Error('no webapis.network');

      try {
        var t = net.getActiveConnectionType();
        var T = net.NetworkActiveConnectionType || {};
        if (t === T.WIFI) {
          bits.push('Wi-Fi');
          try {
            bits.push(net.getWiFiSsid());
          } catch (_) {
            /* ssid unavailable */
          }
          try {
            bits.push(net.getSignalStrength() + '%');
          } catch (_) {
            /* signal unavailable */
          }
        } else if (t === T.CABLE) {
          bits.push('Ethernet');
        } else {
          bits.push('disconnected');
        }
      } catch (_) {
        /* connection type unavailable */
      }

      try {
        bits.push(net.getIp());
      } catch (_) {
        /* ip unavailable */
      }
    } catch (_) {
      bits = [];
    }
    root.UI.setLinkInfo(bits.length ? bits.join('  ·  ') : '');
  }

  function makeController() {
    return new root.TestController({
      onLog: function (msg) {
        root.UI.log(msg);
      },
      onPhase: function (phase) {
        root.UI.setPhase(phase);
      },
      onProgress: function (s) {
        var mbps = toMbps(s.bitsPerSecond);
        root.UI.setThroughput(mbps);
        root.UI.pushSample(mbps);
        root.UI.setStats({ elapsed: s.elapsed, bytes: s.bytes });
      },
      onDone: function (r) {
        // Headline whichever side received: bytes handed to a socket are not
        // bytes that arrived. Uploading that is the server; downloading it is
        // this TV, which counted them itself.
        if (r.receiver && r.receiver.bitsPerSecond > 0) {
          root.UI.setThroughput(toMbps(r.receiver.bitsPerSecond));
          root.UI.setPhase('done');
          root.UI.log(
            'RESULT  ' +
              toMbps(r.receiver.bitsPerSecond).toFixed(1) +
              ' Mbit/s ' +
              (r.reverse ? 'SERVER → TV' : 'TV → SERVER') +
              '  (' +
              (r.receiver.bytes / 1e6).toFixed(0) +
              ' MB in ' +
              r.receiver.seconds.toFixed(2) +
              's, receiver)',
            'ok'
          );
          if (r.sender) {
            root.UI.log(
              '        ' + toMbps(r.sender.bitsPerSecond).toFixed(1) + ' Mbit/s sender'
            );
          }
        } else if (r.local) {
          // Only reachable if the server returned no results at all.
          root.UI.setPhase('done (no server results)');
          root.UI.setThroughput(toMbps(r.local.bitsPerSecond));
        }
      },
      onError: function (err) {
        root.UI.setPhase('failed', true);
        root.UI.log(err.message, 'err');
      },
      onStateChange: function (isRunning) {
        root.UI.setRunning(isRunning);
      }
    });
  }

  function toggle() {
    if (controller && controller.isRunning()) {
      controller.stop();
      root.UI.setPhase('stopped');
      root.UI.log('stopped', 'err');
      return;
    }
    start();
  }

  function start() {
    var cfg = root.UI.getConfig();
    // Wipe the previous run's graph and totals before anything else, so a
    // restart never briefly shows the old numbers next to the new ones.
    root.UI.clearRun();
    root.UI.log(
      '--- ' +
        (cfg.reverse ? 'download' : 'upload') +
        '  ' + cfg.host + ':' + cfg.port +
        '  ' + cfg.streams + ' streams  ' + cfg.duration + 's',
      'ok'
    );
    if (!controller) controller = makeController();
    controller.start(cfg);
  }

  function init() {
    root.UI.init({ onToggle: toggle });
    root.UI.setPhase('idle');
    root.UI.setThroughput(null);
    showLinkInfo();
    root.UI.log('ready — press OK to start', 'ok');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(typeof window !== 'undefined' ? window : this);

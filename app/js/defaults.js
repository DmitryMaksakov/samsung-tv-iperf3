/*
 * Build-time defaults.
 *
 * The copy checked in here is what browser development uses. `build-wgt.sh`
 * rewrites this file inside a staging directory, so `--host` and friends
 * parameterise the packaged .wgt without ever mutating the source tree.
 *
 * Assigned onto `window` so tools/write-defaults.js can read the current values
 * back by eval'ing this file against a stub — there is deliberately no second
 * copy of these numbers anywhere for the two to drift apart.
 */
window.IPERF3TV_DEFAULTS = {
  // 'download' (server -> TV) or 'upload' (TV -> server).
  direction: 'download',
  host: '192.168.1.1',
  port: 5202,
  duration: 10,
  streams: 4
};

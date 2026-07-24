#!/usr/bin/env node
/*
 * Browser smoke test: runs the real app in headless Chrome against a relay.
 *
 * The Node harness covers the protocol, but not the parts that only exist in a
 * browser — Web Workers, WebSocket backpressure, the D-pad key handling and the
 * clean-restart guard. The TV runs Chromium, so exercising the app here catches
 * most of what would otherwise only surface on the device.
 *
 * It drives real key events through CDP rather than calling app functions, so
 * the remote-control path is covered too.
 *
 *   node tools/browser-smoke.js <appUrl> <relayHost:port>
 *   node tools/browser-smoke.js http://127.0.0.1:8099 127.0.0.1:5402
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const APP_URL = process.argv[2] || 'http://127.0.0.1:8099';
const RELAY = process.argv[3] || '127.0.0.1:5402';
const [relayHost, relayPort] = RELAY.split(':');
const DEBUG_PORT = 9222;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const KEY = { ENTER: 13, DOWN: 40, UP: 38, LEFT: 37, RIGHT: 39, BACK: 10009 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iperf3tv-chrome-'));
const chrome = spawn(CHROME, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--remote-allow-origins=*',
  `--user-data-dir=${userDataDir}`,
  `--remote-debugging-port=${DEBUG_PORT}`,
  '--window-size=1920,1080',
  APP_URL
], { stdio: 'ignore' });

const getJson = (url) =>
  new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => {
        try {
          resolve(JSON.parse(b));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });

async function findTarget() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${DEBUG_PORT}/json`);
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (_) {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error('Chrome debugging endpoint never came up');
}

function cleanup(code) {
  try {
    chrome.kill();
  } catch (_) {
    /* ignore */
  }
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  process.exit(code);
}

(async () => {
  const target = await findTarget();
  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  let nextId = 0;
  const pending = new Map();
  const consoleLines = [];
  const pageErrors = [];

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      consoleLines.push(
        msg.params.type + ': ' + msg.params.args.map((a) => a.value ?? a.description).join(' ')
      );
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push(d.exception ? d.exception.description : d.text);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  const key = async (code) => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', {
        type,
        windowsVirtualKeyCode: code,
        nativeVirtualKeyCode: code
      });
    }
    await sleep(120);
  };

  await new Promise((r) => ws.on('open', r));
  await send('Runtime.enable');
  await send('Page.enable');

  // Point the app at the relay under test, then reload so it boots with them.
  //
  // The buildSig must match what this build stamps, or the app treats the stored
  // settings as belonging to a different .wgt and replaces them with the build
  // defaults — silently ignoring the host this test just asked for.
  const seeded = {
    direction: 'download',
    host: relayHost,
    port: parseInt(relayPort, 10),
    duration: 3,
    streams: 2
  };
  await evaluate(`(function () {
    var d = window.IPERF3TV_DEFAULTS;
    var sig = d.direction + '@' + d.host + ':' + d.port + '/' + d.duration + '/' + d.streams;
    localStorage.setItem('iperf3tv.settings', JSON.stringify(
      {direction:'${seeded.direction}', host:'${seeded.host}', port:${seeded.port},
       duration:${seeded.duration}, streams:${seeded.streams}, buildSig:sig}));
  })()`);
  await send('Page.reload');
  await sleep(1500);

  const fail = (m) => {
    console.error('FAIL: ' + m);
    if (pageErrors.length) console.error('page errors:\n  ' + pageErrors.join('\n  '));
    if (consoleLines.length) console.error('console:\n  ' + consoleLines.join('\n  '));
    cleanup(1);
  };

  const phase = () => evaluate("document.getElementById('phase').textContent");
  const mbps = () => evaluate("document.getElementById('mbps').textContent");
  const btn = () => evaluate("document.getElementById('startStop').textContent");
  const logCount = () => evaluate("document.getElementById('log').children.length");
  const targetRow = () =>
    evaluate("document.querySelectorAll('#settings li')[0].querySelector('.value').textContent");

  console.log('1. app loaded, initial phase =', await phase());
  if (pageErrors.length) fail('errors on load');

  // The seeded settings only survive if buildSig matches the format ui.js uses.
  // When it drifted once, the app silently fell back to the build defaults and
  // the whole run tested the wrong host and duration while still looking alive —
  // so assert adoption rather than trusting it.
  const cfg = await evaluate('window.UI.getConfig()');
  for (const k of Object.keys(seeded)) {
    if (cfg[k] !== seeded[k]) {
      fail(
        `seeded settings were not adopted (buildSig format drifted?): ` +
          `expected ${k}=${seeded[k]}, got ${cfg[k]}. Full config ${JSON.stringify(cfg)}`
      );
    }
  }

  // Poll rather than sleeping a fixed interval, so a slow run reports as slow
  // instead of as a wrong phase.
  const waitForPhase = async (want, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const p = await phase();
      if (p === want) return p;
      if (Date.now() > deadline) return p;
      await sleep(250);
    }
  };

  // ---- run 1: start, let it finish -------------------------------------
  await key(KEY.ENTER);
  await sleep(1200);
  if ((await btn()) !== 'STOP') fail('button did not switch to STOP');
  console.log('2. running, button =', await btn(), ' phase =', await phase());

  const p1 = await waitForPhase('done', 15000);
  const m1 = await mbps();
  console.log('3. finished: phase =', p1, ' throughput =', m1, 'Mbit/s');
  if (p1 !== 'done') fail('run did not reach "done" (phase=' + p1 + ')');
  if (!parseFloat(m1)) fail('no throughput reported');

  const logAfterRun1 = await logCount();
  // Entries must keep their natural height once the panel is full. Without
  // flex-shrink:0 they compress below line-height and the text paints over
  // itself, which is what "the log overlaps" looked like on the TV.
  const squashed = await evaluate(`(function () {
    var c = document.getElementById('log').children, min = 1e9;
    for (var i = 0; i < c.length; i++) min = Math.min(min, c[i].offsetHeight);
    return c.length ? min : -1;
  })()`);
  console.log('   log entries =', logAfterRun1, ' smallest entry height =', squashed + 'px');
  if (squashed !== -1 && squashed < 10) fail('log entries squashed to ' + squashed + 'px');

  // ---- run 2: start then abort mid-flight, verify a clean restart -------
  await key(KEY.ENTER);
  await sleep(1500);
  const midBytes = await evaluate("document.getElementById('statSent').textContent");
  await key(KEY.ENTER); // stop
  await sleep(400);
  if ((await btn()) !== 'START') fail('button did not return to START after stop');
  console.log('4. aborted mid-flight at', midBytes, ' phase =', await phase());

  await key(KEY.ENTER); // restart immediately
  await sleep(600);
  const freshElapsed = await evaluate(
    "parseFloat(document.getElementById('statElapsed').textContent)"
  );
  const logAfterRestart = await logCount();
  console.log(
    '5. restarted, elapsed =', freshElapsed + 's',
    ' log', logAfterRun1, '->', logAfterRestart
  );
  if (freshElapsed > 1.5) fail('restart did not reset the elapsed timer (' + freshElapsed + 's)');
  if (logAfterRestart >= logAfterRun1) {
    fail(`log was not cleared on restart (${logAfterRun1} -> ${logAfterRestart} entries)`);
  }

  const p2 = await waitForPhase('done', 15000);
  const m2 = await mbps();
  console.log('6. second run finished: phase =', p2, ' throughput =', m2, 'Mbit/s');
  if (p2 !== 'done') fail('restart did not complete cleanly (phase=' + p2 + ')');

  // ---- run 3: hammer start/stop, then confirm no worker or socket leak ----
  for (let i = 0; i < 10; i++) {
    await key(KEY.ENTER); // start
    await sleep(250);
    await key(KEY.ENTER); // stop
    await sleep(150);
  }
  console.log('7. survived 10 rapid start/stop cycles, phase =', await phase());
  if ((await btn()) !== 'START') fail('button stuck after rapid cycling');

  // A leak would show as degraded throughput on the run after all that churn.
  await sleep(1500);
  await key(KEY.ENTER);
  const p3 = await waitForPhase('done', 15000);
  const m3 = await mbps();
  console.log('8. post-stress run: phase =', p3, ' throughput =', m3, 'Mbit/s');
  if (p3 !== 'done') fail('post-stress run did not complete (phase=' + p3 + ')');
  const ratio = parseFloat(m3) / parseFloat(m1);
  if (!(ratio > 0.5)) {
    fail(`throughput collapsed after stress (${m1} -> ${m3} Mbit/s), suggests a leak`);
  }
  console.log('   throughput retained: ' + (ratio * 100).toFixed(0) + '% of run 1');

  // ---- direction switch ---------------------------------------------------
  // Everything above ran as a download. Flip to upload from the remote and prove
  // the other direction still completes and that the labels follow it.
  const top = async () => {
    // Over-press to clamp at the first row, so this survives adding rows.
    for (let i = 0; i < 8; i++) await key(KEY.UP);
  };
  const bottom = async () => {
    for (let i = 0; i < 8; i++) await key(KEY.DOWN);
  };

  await top();
  await key(KEY.RIGHT); // Direction: download -> upload
  const dirCfg = await evaluate('window.UI.getConfig().direction');
  const dirLabel = await evaluate("document.getElementById('dirLabel').textContent");
  console.log('9. switched direction ->', dirCfg, ' header =', JSON.stringify(dirLabel));
  if (dirCfg !== 'upload') fail('direction did not switch to upload');
  if (dirLabel.indexOf('TV') > dirLabel.indexOf('SERVER')) {
    fail('header still reads SERVER-first after switching to upload: ' + dirLabel);
  }

  await bottom();
  await key(KEY.ENTER);
  const pUp = await waitForPhase('done', 15000);
  const mUp = await mbps();
  const resultLine = await evaluate(`(function () {
    var c = document.getElementById('log').children;
    for (var i = 0; i < c.length; i++) {
      if (c[i].textContent.indexOf('RESULT') === 0) return c[i].textContent;
    }
    return '';
  })()`);
  console.log('10. upload run:', pUp, mUp, 'Mbit/s  |', resultLine.trim());
  if (pUp !== 'done') fail('upload run did not complete (phase=' + pUp + ')');
  if (!parseFloat(mUp)) fail('upload run reported no throughput');
  if (resultLine.indexOf('TV → SERVER') === -1) {
    fail('RESULT line does not name the upload direction: ' + resultLine);
  }

  // ---- inline octet editor ------------------------------------------------
  // Direct coverage of what was unusable on the TV: the old pop-up keypad relied
  // on `inset: 0` (Chrome 87) and never laid out on Tizen 6.5's Chromium 85.
  // Runs last: it leaves the target pointing somewhere with no relay behind it.
  const octets = (h) => h.split('.').map(Number);
  const hostBefore = await evaluate('window.UI.getConfig().host');

  await top();
  await key(KEY.DOWN); // Direction -> Target
  await key(KEY.ENTER);
  if (!(await evaluate("!!document.querySelector('#settings li.editing')"))) {
    fail('OK on the Target row did not enter edit mode');
  }
  if (!(await evaluate("!!document.querySelector('#settings .seg.active')"))) {
    fail('no active octet highlighted in edit mode');
  }

  for (let i = 0; i < 3; i++) await key(KEY.RIGHT); // move to the last octet
  for (let i = 0; i < 5; i++) await key(KEY.UP); // step is accelerated, so only assert direction
  await key(KEY.ENTER); // commit

  const hostAfter = await evaluate('window.UI.getConfig().host');
  console.log('11. octet editor:', hostBefore, '->', hostAfter);
  if (await evaluate("!!document.querySelector('#settings li.editing')")) {
    fail('OK did not leave edit mode');
  }
  const [a, b] = [octets(hostBefore), octets(hostAfter)];
  if (a.slice(0, 3).join('.') !== b.slice(0, 3).join('.')) {
    fail('editing the last octet changed the others: ' + hostAfter);
  }
  if (!(b[3] > a[3])) fail(`last octet did not increase (${a[3]} -> ${b[3]})`);

  // RETURN must back out of the edit, restoring the entry value — and must not
  // exit the app.
  await key(KEY.ENTER);
  for (let i = 0; i < 3; i++) await key(KEY.UP);
  await key(KEY.BACK);
  const hostCancelled = await evaluate('window.UI.getConfig().host');
  console.log('12. RETURN cancels:', hostCancelled, '(expected', hostAfter + ')');
  if (hostCancelled !== hostAfter) fail('RETURN did not revert the edit');

  if (pageErrors.length) fail('page errors occurred');

  console.log('\nPASS — workers, keys, clean restart, stress, log reset, octet editor all OK');
  cleanup(0);
})().catch((e) => {
  console.error('FAIL: ' + e.message);
  cleanup(1);
});

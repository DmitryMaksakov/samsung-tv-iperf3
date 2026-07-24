#!/usr/bin/env node
/*
 * Captures docs/screenshot.png: the real app, mid-life, after a real test.
 *
 * Same technique as browser-smoke.js — headless Chrome driven over CDP, no
 * puppeteer, so the only dependency stays `ws`. The app is started with a remote
 * key event rather than by calling into its internals, so what is captured is
 * exactly what a TV shows.
 *
 *   node tools/screenshot.js --relay 127.0.0.1:5202
 *   node tools/screenshot.js --relay 127.0.0.1:5202 --direction upload \
 *                            --out docs/screenshot-upload.png
 *
 * It serves app/ itself, so nothing else needs to be running except a relay.
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const CHROME =
  process.env.CHROME ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DEBUG_PORT = 9333;
const APP_PORT = 8123;

// ------------------------------------------------------------------ args ---

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i === -1 ? fallback : argv[i + 1];
};

const opts = {
  relay: flag('relay', '127.0.0.1:5202'),
  out: path.resolve(ROOT, flag('out', 'docs/screenshot.png')),
  direction: flag('direction', 'download'),
  duration: parseInt(flag('duration', '10'), 10),
  streams: parseInt(flag('streams', '4'), 10),
  width: parseInt(flag('width', '1920'), 10),
  height: parseInt(flag('height', '1080'), 10)
};
const [relayHost, relayPort] = opts.relay.split(':');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ static app ---

const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.png': 'image/png'
};

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]);
  const file = path.join(ROOT, 'app', rel === '/' ? 'index.html' : rel);
  // Never serve outside app/, however creative the request.
  if (!file.startsWith(path.join(ROOT, 'app'))) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, body) => {
    if (err) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain' });
    res.end(body);
  });
});

// --------------------------------------------------------------- chrome ----

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iperf3tv-shot-'));
let chrome = null;

function cleanup(code) {
  try {
    if (chrome) chrome.kill();
  } catch (_) {
    /* ignore */
  }
  try {
    server.close();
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

const getJson = (url) =>
  new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(b));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject);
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

// ----------------------------------------------------------------- main ----

(async () => {
  if (!fs.existsSync(CHROME)) {
    throw new Error(`Chrome not found at ${CHROME} — set CHROME=/path/to/chrome`);
  }
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });

  await new Promise((r) => server.listen(APP_PORT, '127.0.0.1', r));

  chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-allow-origins=*',
      '--hide-scrollbars',
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--window-size=${opts.width},${opts.height}`,
      `http://127.0.0.1:${APP_PORT}`
    ],
    { stdio: 'ignore' }
  );

  const target = await findTarget();
  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  let nextId = 0;
  const pending = new Map();

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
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

  // Seed the settings the shot should show. The buildSig must match the format
  // ui.js stamps or the app discards these and silently uses the build defaults
  // — deriving it from IPERF3TV_DEFAULTS keeps it correct as the format changes.
  await evaluate(`(function () {
    var d = window.IPERF3TV_DEFAULTS;
    var sig = d.direction + '@' + d.host + ':' + d.port + '/' + d.duration + '/' + d.streams;
    localStorage.setItem('iperf3tv.settings', JSON.stringify(
      {direction:'${opts.direction}', host:'${relayHost}', port:${parseInt(relayPort, 10)},
       duration:${opts.duration}, streams:${opts.streams}, buildSig:sig}));
  })()`);
  await send('Page.reload');
  await sleep(1200);

  const cfg = await evaluate('JSON.stringify(window.UI.getConfig())');
  console.log('settings:', cfg);

  await key(13); // OK -> START
  const deadline = Date.now() + (opts.duration + 20) * 1000;
  let phase = '';
  while (Date.now() < deadline) {
    phase = await evaluate("document.getElementById('phase').textContent");
    if (phase === 'done' || phase.indexOf('failed') === 0) break;
    await sleep(400);
  }
  if (phase !== 'done') throw new Error('test did not finish (phase=' + phase + ')');

  const mbps = await evaluate("document.getElementById('mbps').textContent");
  console.log('result:', mbps, 'Mbit/s');

  // Let the final numbers paint before the shutter.
  await sleep(400);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(opts.out, Buffer.from(shot.data, 'base64'));
  console.log('wrote ' + path.relative(ROOT, opts.out));
  cleanup(0);
})().catch((e) => {
  console.error('error: ' + e.message);
  cleanup(1);
});

# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Samsung Tizen TV app (`.wgt`) that measures the TV's **throughput to an iperf3
server, in either direction**, plus the WebSocket→TCP relay it needs. `README.md`
is the user-facing doc, `docs/DEVELOPMENT.md` and `docs/PROTOCOL.md` carry the
long-form internals; this file is the fast orientation for changing the code and
overlaps them deliberately.

Open source (MIT), published as `samsung-tv-iperf3`. No test framework — the
harnesses in `tools/` are the tests.

## Commands

```sh
npm install                      # only dependency is `ws`, for the Node tooling

# relay against any iperf3 server (dev; port 5202 is the convention)
RELAY_PORT=5302 IPERF_HOST=<server> IPERF_PORT=5201 node relay/relay.js

# tier 1 — full protocol run, no browser. -R = download (server sends)
node tools/node-client-test.js 127.0.0.1:5302 -t 5 -P 4 [-R] [-v] [--json]

# tier 2 — the real app in headless Chromium: workers, key handling, clean
#          restart, 10x start/stop leak check, log reset, octet editor
npx http-server app -p 8099 -s &
node tools/browser-smoke.js http://127.0.0.1:8099 127.0.0.1:5302

# protocol invariant guard — run against any new/upgraded iperf3 server
node tools/check-stream-ids.js 127.0.0.1:5302 4

./tools/build-wgt.sh [--host IP] [--port N] [--duration S] [--streams N]
                     [--direction download|upload]
                                 # -> dist/iperf3tv.wgt  (install via Apps2Samsung)
./tools/publish-relay.sh         # multi-arch build + push to Docker Hub
node tools/screenshot.js --relay 127.0.0.1:5202   # -> docs/screenshot.png
node tools/make-icon.js          # regenerate app/icon.png

node --check <file>              # no linter configured; syntax-check edits
```

`package.json` wraps most of these (`npm run test:client`, `test:ids`,
`test:browser`, `build:wgt`, `build:icon`, `screenshot`, `publish:relay`), but the raw forms
above are what take arguments.

There is no way to run tier 3 (the actual TV) from here — it needs Apps2Samsung
and physical access.

## Architecture

Everything follows from one constraint: **a Tizen `.wgt` runs in a browser
sandbox — no process execution, no raw TCP sockets, only fetch/XHR/WebSocket.**
`iperf3` therefore cannot run as a binary on the TV. Instead the TV *is* the
iperf3 client, implemented in JS, and the relay supplies the TCP the sandbox
withholds by pairing each WebSocket 1:1 with a TCP connection.

The layering matters more than the file list:

| Layer | Files | Notes |
| --- | --- | --- |
| Framing | `app/js/iperf3-protocol.js` | Pure, no I/O. UMD: browser global `Iperf3` **and** Node `require`. |
| State machine | `app/js/iperf3-session.js` | Whole client conversation. Owns **no sockets**. UMD likewise. |
| Transport | `app/js/tv-transport.js`, `tools/node-transport.js` | Two implementations of one contract. |
| Lifecycle | `app/js/iperf3-client.js` | `TestController`: run token, clean restart. Browser only. |
| Presentation | `app/js/ui.js`, `app/js/app.js` | D-pad focus, inline octet editor, sparkline. |
| Build config | `app/js/defaults.js` | Sole source of the default target. `build-wgt.sh` rewrites it in a staging copy via `tools/write-defaults.js`, which reads the current values back by eval'ing the file — so the numbers exist in exactly one place. |

**The transport contract is the load-bearing abstraction** (documented at the top
of `iperf3-session.js`). Because the session owns no sockets, the Node tools
drive the *shipping* protocol code rather than a reimplementation — the browser
supplies Workers, Node supplies `ws`. Keep any new I/O behind that interface;
putting a socket call directly in `iperf3-session.js` breaks the Node harness.

**The app must keep running in a plain desktop browser.** Every `tizen.*` /
`webapis.*` call is individually wrapped in try/catch and degrades silently. This
is not politeness — it is what makes `browser-smoke.js` possible, which is the
only automated coverage of Workers, key handling, clean restart and the octet
editor.

## Invariants that are easy to break

These cost real debugging time and are invisible without explanation.

**Protocol** (all verified by capturing a real `iperf3 -c` control channel):

- **Stream ids are `1, 3, 4, 5, …`, not `1..N`** — see `streamId()`. The server
  looks each reported stream up by id and, on a mismatch, sends FIN with *no
  error message*. Confirmed identical on macOS iperf 3.20 and Linux 3.19.1.
  `check-stream-ids.js` guards it.
- The client results JSON must include `omitted_errors` and `omitted_packets`
  (newer fields, absent from published protocol write-ups) and **no**
  `congestion_used`. Any omission causes the same silent disconnect.
- `sender_has_retransmits` **follows the direction** — the sending side reports
  `0`, the receiving side `-1`. It was hardcoded to `0` before download existed;
  hardcoding either value breaks one direction.
- Reverse (`"reverse": true`, download) is otherwise structurally identical: same
  state sequence, client still drives the duration timer, still sends `TEST_END`,
  still reports first, same stream ids. Only the data direction changes.
- **Always headline the receiver's count**, never the sender's — bytes handed to
  a socket are not bytes that arrived. Which side that is flips with direction,
  so `Session` exposes `receiver`/`sender` aliases over `local`/`remote`; use
  those rather than reintroducing an assumption about which end received.
- JSON payloads carry a **32-bit big-endian** length prefix. State bytes and JSON
  split and coalesce arbitrarily across WebSocket messages — always go through
  `ByteReader`; never assume one message is one protocol unit.
- `ACCESS_DENIED` (255) means the server is busy with a still-tearing-down test.
  `TestController` retries; do not treat it as fatal.

**Send loops** — the same bug class exists in two files
(`app/js/stream-worker.js` and `tools/node-transport.js`), so fix both:

- Gating only on `bufferedAmount` **wedges against a fast receiver**: the buffer
  drains as fast as it fills, the loop never yields, and the duration timer never
  fires (a 3s test once ran 43s). Both cap blocks per turn via `MAX_BURST`.
- The worker yields via `MessageChannel`, not `setTimeout(0)` — the 4ms nested
  clamp would cap a stream near 250 MB/s.

**Browser floor is Chromium 85** (Tizen 6.5) — the invariant most likely to bite,
because violations look perfect on desktop and fail silently on the TV:

- `inset: 0` (Chrome 87) once shipped in `.overlay`. The keypad had
  `position: fixed` with no offsets, never laid out, and the IP could not be
  changed on the device at all. `build-wgt.sh` now hard-fails on `inset:`,
  `aspect-ratio`, `:is(`, `:where(`, `:has(`, `@container`, `accent-color`,
  `color-mix(`, `:focus-visible`. Extend that list rather than relying on review.
- `gap` (84) and `clamp()` (79) **are** supported — don't "fix" them.
- Keep shipped JS to ES5-era syntax; no `?.`, `??`, or `flatMap` in `app/js/`.
  The Node tools under `tools/` are unconstrained.

**Other:**

- `relay.js` must keep `perMessageDeflate: false`. Compression would inflate
  results (the payload is highly compressible) and cap throughput on CPU.
- Clean restart relies on the monotonic `runId` in `TestController`: `start()`
  tears down unconditionally, and **every** async callback must early-return when
  its token is stale. New callbacks need that guard.
- A `.wgt` is a ZIP with `config.xml` **at the archive root** — the usual reason
  a sideload is rejected. `build-wgt.sh` zips from a staging copy's root, both for
  that reason and so `--host` never mutates the source tree.
- Settings are stamped with a `buildSig` derived from `app/js/defaults.js`; a
  mismatch makes the app discard stored settings and adopt the build defaults.
  Anything seeding `localStorage` directly — `browser-smoke.js` does — must write
  a matching stamp. This has already bitten once: adding `direction` to the sig
  left the smoke test computing the old format, so the app quietly ignored the
  seeded host and duration and the suite tested the wrong target while still
  looking alive. `browser-smoke.js` now asserts `UI.getConfig()` matches what it
  seeded; keep that assertion when changing the format.
- The octet editor's press-and-hold acceleration (1 → 5 → 25) is load-bearing,
  not polish: at a fixed step of 1, walking an octet from 8 to 192 is 184 button
  presses. Wrapping at 0/255 exists for the same reason.
- The relay image must be published multi-arch (`linux/amd64,linux/arm64`) via
  `docker buildx`. Build host and deploy host are routinely different
  architectures (Apple Silicon → x86_64 NAS, x86_64 desktop → ARM NAS/Pi), and a
  single-arch image only fails at `docker run` time on the target, long after the
  push looked fine. `publish-relay.sh` asserts both platforms are in the
  manifest.

## Environment

- Development needs an iperf3 server on the LAN and a relay in front of it; the
  relay can run locally on the dev machine (`RELAY_PORT=... IPERF_HOST=...
  IPERF_PORT=... node relay/relay.js`) while pointing at a remote iperf3, which
  is what the screenshot tool and the harnesses assume. Substitute the actual
  address at run time — none is checked in.
- Published relay image: `dmitry0xff/iperf3-ws-relay` on Docker Hub.
- Reference TV: Tizen 6.5 (2022 S-series) — **Wi-Fi 5**, and its Ethernet port is
  only 100 Mbit/s. Expect ~150–400 Mbit/s wireless, ~94 Mbit/s wired. The link is
  the bottleneck, not the TV's JavaScript, which is why a JS data path is
  acceptable here.
- Baseline for calibration: on a 1 GbE reference path the app through the relay
  tracks native `iperf3 -c` within a few percent (measured 872.9 vs 874 Mbit/s
  download). A relay change that moves this more than that is a regression.

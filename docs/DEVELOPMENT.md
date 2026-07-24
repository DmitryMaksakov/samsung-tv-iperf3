# Development

No TV is required for most work. The Node tools drive the *same*
`iperf3-protocol.js` and `iperf3-session.js` files that ship in the `.wgt`, and
the browser smoke test drives the actual app in headless Chromium — which is
what the TV runs too. There is no test framework; the harnesses in `tools/` are
the tests.

```sh
npm install     # the only dependency is `ws`, for the Node tooling
```

## The three tiers

**Tier 1 — protocol, no browser.** A full test through a relay, exercising the
shipping protocol code over `ws` sockets instead of Web Workers:

```sh
# terminal 1: a relay pointed at any iperf3 server
RELAY_PORT=5302 IPERF_HOST=192.168.1.50 IPERF_PORT=5201 node relay/relay.js

# terminal 2
node tools/node-client-test.js 127.0.0.1:5302 -t 5 -P 4        # upload
node tools/node-client-test.js 127.0.0.1:5302 -t 5 -P 4 -R     # download
node tools/node-client-test.js 127.0.0.1:5302 -t 5 -P 4 -v --json
```

**Tier 2 — the real app in headless Chrome.** Covers what only exists in a
browser: Web Workers, WebSocket backpressure, D-pad key handling, clean restart,
a 10× start/stop leak check, log reset and the inline octet editor. It drives
real key events over CDP, so the remote-control path is covered rather than
bypassed.

```sh
npx http-server app -p 8099 -s &
node tools/browser-smoke.js http://127.0.0.1:8099 127.0.0.1:5302
```

**Tier 3 — the TV.** Requires Apps2Samsung and physical access; nothing here can
substitute for it, but tiers 1 and 2 catch nearly everything.

**Protocol invariant guard.** Run once against any new or upgraded iperf3 server:

```sh
node tools/check-stream-ids.js 127.0.0.1:5302 4
```

## Other commands

```sh
./tools/build-wgt.sh [--host IP] [--port N] [--duration S] [--streams N] \
                     [--direction download|upload]     # -> dist/iperf3tv.wgt
node tools/make-icon.js                                # regenerate app/icon.png
node tools/screenshot.js --relay 127.0.0.1:5202        # -> docs/screenshot.png
IMAGE=docker.io/you/iperf3-ws-relay ./tools/publish-relay.sh
node --check <file>                                    # no linter configured
```

`package.json` wraps most of these (`npm run test:client`, `test:ids`,
`test:browser`, `build:wgt`, `build:icon`, `screenshot`, `publish:relay`), but
the raw forms above are what take arguments.

## Architecture

Everything follows from one constraint: **a Tizen `.wgt` runs in a browser
sandbox — no process execution, no raw TCP sockets, only fetch/XHR/WebSocket.**
`iperf3` therefore cannot run as a binary on the TV. Instead the TV *is* the
iperf3 client, implemented in JS, and the relay supplies the TCP the sandbox
withholds by pairing each WebSocket 1:1 with a TCP connection.

| Layer | Files | Notes |
| --- | --- | --- |
| Framing | `app/js/iperf3-protocol.js` | Pure, no I/O. UMD: browser global `Iperf3` **and** Node `require`. |
| State machine | `app/js/iperf3-session.js` | The whole client conversation. Owns **no sockets**. UMD likewise. |
| Transport | `app/js/tv-transport.js`, `tools/node-transport.js` | Two implementations of one contract. |
| Lifecycle | `app/js/iperf3-client.js` | `TestController`: run token, clean restart. Browser only. |
| Presentation | `app/js/ui.js`, `app/js/app.js` | D-pad focus, inline octet editor, sparkline. |
| Build config | `app/js/defaults.js` | Sole source of the default target. |

**The transport contract is the load-bearing abstraction** (documented at the top
of `iperf3-session.js`). Because the session owns no sockets, the Node tools
drive the *shipping* protocol code rather than a reimplementation — the browser
supplies Workers, Node supplies `ws`. Keep any new I/O behind that interface; a
socket call inside `iperf3-session.js` breaks the Node harness.

```
app/                     the .wgt contents
  config.xml             Tizen manifest
  js/iperf3-protocol.js  framing, cookie, state constants   (shared with Node)
  js/iperf3-session.js   client state machine, transport agnostic (shared)
  js/tv-transport.js     browser transport: control on main thread, streams in Workers
  js/stream-worker.js    one data stream per Worker
  js/iperf3-client.js    run lifecycle, clean-restart guard
  js/ui.js               D-pad focus, inline octet editor, sparkline
relay/                   WebSocket→TCP relay + Docker image
tools/                   build, icon, screenshot, and the Node/browser harnesses
```

## Things that are easy to break

**The app must keep running in a plain desktop browser.** Every `tizen.*` /
`webapis.*` call is individually wrapped in try/catch and degrades silently. That
is not politeness — it is what makes `browser-smoke.js` and `screenshot.js`
possible, and they are the only automated coverage of Workers, key handling,
clean restart and the octet editor.

**The browser floor is Chromium 85** (Tizen 6.5) — the invariant most likely to
bite, because violations look perfect on desktop and fail *silently* on the TV.
The address editor was originally a pop-up keypad positioned with `inset: 0`
(Chrome 87); on the TV the overlay never laid out and the address could not be
changed at all. `build-wgt.sh` now hard-fails the build on `inset:`,
`aspect-ratio`, `:is(`, `:where(`, `:has(`, `@container`, `accent-color`,
`color-mix(` and `:focus-visible`. Extend that list rather than relying on
review. `gap` (84) and `clamp()` (79) *are* supported — don't "fix" them. Keep
shipped JS to ES5-era syntax: no `?.`, `??` or `flatMap` in `app/js/`. The Node
tools under `tools/` are unconstrained.

**Clean restart relies on the monotonic `runId`** in `TestController`: `start()`
tears down unconditionally, and **every** async callback must early-return when
its token is stale. New callbacks need that guard.

**A `.wgt` is a ZIP with `config.xml` at the archive root** — the usual reason a
sideload is rejected. `build-wgt.sh` zips from the root of a staging copy, both
for that reason and so `--host` never mutates the source tree.

**Settings are stamped with a `buildSig`** derived from `app/js/defaults.js`; a
mismatch makes the app discard stored settings and adopt the build defaults.
Anything seeding `localStorage` directly — `browser-smoke.js` and
`screenshot.js` both do — must write a matching stamp. This has already bitten
once: adding `direction` to the signature left the smoke test computing the old
format, so the app quietly ignored the seeded host and duration and the suite
tested the wrong target while still looking alive. `browser-smoke.js` now asserts
`UI.getConfig()` matches what it seeded; keep that assertion when changing the
format.

**The octet editor's press-and-hold acceleration** (1 → 5 → 25) is load-bearing,
not polish: at a fixed step of 1, walking an octet from 8 to 192 is 184 button
presses. Wrapping at 0/255 exists for the same reason.

See [PROTOCOL.md](PROTOCOL.md) for the wire-protocol invariants and the two
send-loop hazards — those bite hardest of all.

## Calibration

The measurement is only trustworthy if the relay is transparent. Compare the JS
client through the relay against a native client hitting the same iperf3 server.
The relay image publishes its bundled iperf3 on `:15201` precisely so both
clients can be pointed at one server:

```sh
iperf3 -c <relay-host> -p 15201 -t 5 -P 4 [-R]                    # native
node tools/node-client-test.js <relay-host>:5202 -t 5 -P 4 [-R]   # through the relay
```

These should agree within a few percent. A change that moves this more than that
is a regression, not an improvement. Measured on a 1 GbE reference path
(laptop → server, relay on the server):

| Path | Download | Upload |
| --- | --- | --- |
| native `iperf3 -c` | 874 Mbit/s | 721 Mbit/s |
| Node client → relay | 872.9 Mbit/s | 720.6 Mbit/s |
| **app in Chromium** → relay | **826–863 Mbit/s** | **719 Mbit/s** |

## Contributing

Issues and pull requests are welcome. Before opening a PR:

1. `node --check` every file you touched — there is no linter.
2. Run tiers 1 and 2 above; both must pass.
3. If you touched the protocol layer, run `tools/check-stream-ids.js` too.
4. If you touched CSS, make sure `./tools/build-wgt.sh` still succeeds — its
   compatibility gate is the only thing standing between a modern CSS feature
   and a silently broken TV.

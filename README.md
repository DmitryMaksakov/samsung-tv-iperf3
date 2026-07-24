# samsung-tv-iperf3

**A network speed test for Samsung Smart TVs.** Install it on the TV, press OK,
and get a real iperf3 measurement of the link between your TV and your
server — download or upload, on Wi-Fi or Ethernet.

Unlike a browser speed test, this is not an estimate against a distant server:
the TV runs a genuine **iperf3 client, implemented in JavaScript**, talking to an
unmodified `iperf3 -s` on your own network. The number it shows is the number
`iperf3` reports.

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Docker image](https://img.shields.io/docker/v/dmitry0xff/iperf3-ws-relay?label=docker&sort=semver)](https://hub.docker.com/r/dmitry0xff/iperf3-ws-relay)

![The app after a 60-second download test](docs/screenshot.png)

Tested on a QE65S95B (Tizen 6.5); it should work on any Tizen 4.0+ Samsung TV.
Sideloaded with [Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung) — no
Tizen Studio, developer certificate or signing step needed.

## Why there is a relay

A Tizen `.wgt` web app runs in a browser sandbox. It **cannot execute a binary**,
so it cannot run `iperf3` as a process, and it has **no raw TCP sockets** — only
`fetch`, `XHR` and `WebSocket`.

So the TV speaks the **real iperf3 wire protocol in JavaScript**, and a thin
WebSocket→TCP relay supplies the one capability the sandbox withholds. Each
WebSocket is paired 1:1 with a TCP connection, so iperf3's own model — first
connection is the control channel, later ones bearing the same cookie are data
streams — is preserved exactly. The TV still pushes every test byte across the
real link, and the throughput figure comes from a genuine iperf3 server.

```
TV (.wgt web app)
 ├─ control WebSocket ──┐
 └─ N stream Workers ───┤   ws://<server>:5202   ← the link under test
                        ▼
          relay container on your server
                        │           tcp 127.0.0.1:5201   ← loopback, off the wire
                        ▼
                    iperf3 -s
```

The relay sits beside iperf3 on the far side, so the only non-local hop is the
TV's own network link — which is the thing you wanted to measure.

## Quick start

### 1. Run the relay

On any machine on your LAN — a NAS, a Pi, a desktop, anything with Docker. The
image bundles its own `iperf3 -s`, so there is nothing else to install and no
clash with an iperf3 you may already be running on `:5201`:

```sh
docker run -d --name iperf3-ws-relay --restart unless-stopped \
  -p 5202:5202 -p 15201:5201 \
  dmitry0xff/iperf3-ws-relay:latest
```

`linux/amd64` and `linux/arm64` are both published, so x86 boxes and ARM
NAS/Pi hosts pull the right image automatically.

| Port | Purpose |
| --- | --- |
| `5202` | WebSocket relay — what the TV connects to |
| `15201` | the bundled iperf3, reachable natively — used to [calibrate](docs/DEVELOPMENT.md#calibration) |

For NAS app UIs that install from YAML (TrueNAS, Unraid, Synology), paste
[`relay/docker-compose.yml`](relay/docker-compose.yml) instead. To relay to an
iperf3 server you already run rather than the bundled one, set `IPERF_HOST` and
`IPERF_PORT`; the container then skips starting its own.

### 2. Build the app

```sh
git clone https://github.com/DmitryMaksakov/samsung-tv-iperf3
cd samsung-tv-iperf3
./tools/build-wgt.sh --host 192.168.1.50     # the machine running the relay
```

That writes `dist/iperf3tv.wgt`. Requires `node` (≥18) and `zip`; no `npm
install` is needed just to build.

You can also omit `--host` and set the address on the TV with the remote — but
baking it in means the app is pointed at the right place the moment it starts.
Other options: `--port`, `--duration`, `--streams`, `--direction`.

### 3. Install it on the TV

First put the TV in Developer Mode:

1. Open **Apps** from the TV's home screen.
2. Go to **Apps Settings** — the cog icon, reachable with the **⚙ / 123** button
   on the remote.
3. With that panel open, type **`12345`** on the remote's number keypad. A
   **Developer Mode** dialog appears.
4. Switch it **On**, and enter the **IP address of the computer you will run
   Apps2Samsung from** (see the warning below).
5. Restart the TV.

Then install:

6. In [Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung), choose
   **Custom WGT File** and pick `dist/iperf3tv.wgt`.

> [!IMPORTANT]
> **That IP is not the relay's address.** Two different machines are involved,
> and they only coincide if you happen to run both on one box:
>
> | Where you enter it | Which machine | What it is for |
> | --- | --- | --- |
> | TV's Developer Mode dialog | the **computer running Apps2Samsung** | authorises that computer to sideload apps onto the TV |
> | `build-wgt.sh --host`, or the Target row in the app | the **machine running the relay** | where the TV sends its test traffic |
>
> Putting the relay's address in the Developer Mode dialog is the most common
> way to get "install failed" or the TV never showing up in Apps2Samsung.
> On macOS/Linux `ipconfig getifaddr en0` or `hostname -I` gives you the right
> one; on Windows, `ipconfig`.

Apps2Samsung re-signs the package while installing, so no certificate profile is
required.

### 4. Run a test

Launch **iperf3 TV** from the TV's app list and press **OK**.

## Using it

| Key | Action |
| --- | --- |
| ▲ ▼ | move between rows |
| ◄ ► | change the focused value (Target cycles previously used addresses) |
| OK | activate — on Target/Port this starts editing in place |
| RETURN | exit the app |

While editing Target or Port:

| Key | Action |
| --- | --- |
| ◄ ► | select an octet (Target only) |
| ▲ ▼ | change the selected octet, wrapping 0–255 |
| OK | commit |
| RETURN | cancel, restoring the previous value |

Holding ▲ or ▼ accelerates the step (1 → 5 → 25), so any octet is a dozen or so
presses away; wrapping past 0 also reaches high values quickly.

Settings — Direction, Target, Port, Duration (5/10/30/60 s) and Streams
(1/2/4/8) — persist across launches. The defaults are **Download, 4 streams**:
parallel streams help saturate a Wi-Fi link that a single TCP connection cannot.

Pressing Stop mid-test and Start again performs a **clean run**, not a resume.

## Reading the result

**Direction** maps to iperf3's `-R`. *Download* is server → TV (the server
sends), which is how media actually reaches a TV; *Upload* is TV → server. The
header and the RESULT line always name the direction the data really flowed.

The headline figure is always the **receiver's** count, because bytes handed to a
socket are not bytes that arrived. Which side that is follows the direction —
uploading it is the server, downloading it is the TV, which counted them itself.
The sender's figure is shown alongside; the gap between them is data that was
still in flight when the test ended.

What to expect: a TV on Wi-Fi 5 typically lands around 150–400 Mbit/s. Note that
many Samsung TVs — including the S95B — have a **100 Mbit/s Ethernet port**, so a
wired result of ~94 Mbit/s is the cable, not a fault: on those models Wi-Fi is
the faster connection.

## Troubleshooting

**"failed" immediately / cannot connect.** The TV cannot reach the relay. Check
the address and port on screen, that the container is running, and that nothing
between the two blocks port `5202`.

**"server busy", then it retries.** Normal: iperf3 refuses a new test while the
previous one is still tearing down. The app retries by itself.

**The install fails, or the TV never appears in Apps2Samsung.** Nearly always the
wrong address in the TV's Developer Mode dialog — it wants the IP of the computer
running Apps2Samsung, not the relay's. Re-enter it and restart the TV; both
machines must also be on the same network segment.

**The address on the TV is wrong and you want to reset it.** Rebuild with
`./tools/build-wgt.sh --host <ip>` and reinstall. The package records which
defaults it was built with, so a changed build default overrides what is stored
on the device — while edits you make on the TV survive as long as the build is
unchanged.

**The result looks too low.** Compare against a native client to check the relay
is not the bottleneck — see [calibration](docs/DEVELOPMENT.md#calibration). Also
check whether the TV is on that 100 Mbit Ethernet port.

**The app installs but shows a blank screen.** Almost always a CSS/JS feature
newer than the TV's browser. `build-wgt.sh` fails the build on the known
offenders; see [the browser floor](docs/DEVELOPMENT.md#things-that-are-easy-to-break).

## How it works

The TV is the iperf3 client: it generates the data, drives the duration timer,
frames the control protocol and reports its own results, exactly as `iperf3 -c`
does. The relay only moves bytes between a WebSocket and a TCP socket.

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — the iperf3 wire protocol as actually
  implemented: stream-id numbering, the results-JSON fields that published
  write-ups omit, reverse mode, and the failure modes that produce a silent
  disconnect. Useful for anyone reimplementing iperf3 in any language.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — architecture, the three test
  tiers (none of which need a TV), calibration, and the Chromium 85 constraints.

## Licence

[MIT](LICENSE).

iperf3 itself is a separate project — see
[esnet/iperf](https://github.com/esnet/iperf). This is an independent
implementation of its client protocol and is not affiliated with ESnet,
Samsung, or Apps2Samsung.

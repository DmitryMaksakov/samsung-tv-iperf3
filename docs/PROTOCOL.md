# iperf3 protocol notes

The TV is a real iperf3 client — it speaks the actual wire protocol to an
unmodified `iperf3 -s`. These are the findings from capturing a genuine
`iperf3 -c` control channel and reproducing it in JavaScript. Every one of them
cost real debugging time, and most fail *silently*: the server hangs up with no
error message, which looks like a network fault rather than a protocol mistake.

Useful if you are implementing iperf3 in any language, not just this one.
Reference implementation: [esnet/iperf](https://github.com/esnet/iperf),
`src/iperf_api.h` and `src/iperf_api.c`.

## Framing

The control channel carries two kinds of thing: **single state bytes**, and
**JSON documents prefixed with a 32-bit big-endian length**.

State bytes and JSON split and coalesce arbitrarily across TCP segments — and,
here, across WebSocket messages. One message is *not* one protocol unit. All
reads go through `ByteReader` in
[`app/js/iperf3-protocol.js`](../app/js/iperf3-protocol.js), which buffers and
only consumes complete units.

The handshake is: connect, send a 37-byte cookie, then follow the server's state
bytes — `PARAM_EXCHANGE` (9), `CREATE_STREAMS` (10), `TEST_START` (1),
`TEST_RUNNING` (2), then the client sends `TEST_END` (4), and results are
exchanged via `EXCHANGE_RESULTS` (13) and `DISPLAY_RESULTS` (14).

## Stream ids are `1, 3, 4, 5, …` — not `1..N`

The single riskiest assumption in the codebase. The server looks up each stream
by the id the client reports; on a mismatch it sends FIN with **no error
message**, so a naive `1..N` numbering makes the server hang up the instant it
reads the results — after a test that otherwise appeared to run perfectly.

Verified identical on macOS iperf 3.20 and Linux iperf 3.19.1. See `streamId()`
in `app/js/iperf3-protocol.js`; `tools/check-stream-ids.js` runs a real test and
asserts the ids the server reports back match the ones predicted. Run it once
against any new or upgraded server.

## The results JSON is stricter than the published write-ups

The client's results document **must** include `omitted_errors` and
`omitted_packets`. These are newer additions that circulating protocol
descriptions omit; leaving them out produces the same silent disconnect as a bad
stream id.

`congestion_used` must be **absent**, matching a real client that has no
retransmit data to report. A browser can read no TCP-level counters, so
`retransmits` is always `-1`.

## `sender_has_retransmits` follows the direction

Whichever side is **sending** reports `0`; whichever side is **receiving**
reports `-1`. It is not a constant. Hardcoding either value works in one
direction and silently breaks the other — this field was `0` throughout before
download support existed.

## Reverse mode is structurally identical

Setting `"reverse": true` in the parameters (iperf3's `-R`) changes only the
direction of the data. Everything else is the same: same state sequence, the
client still drives the duration timer, still sends `TEST_END`, still reports its
results first, and stream ids are unchanged. Only the data direction and
`sender_has_retransmits` differ.

## Always headline the receiver's count

Bytes handed to a socket are not bytes that arrived; the sender's figure is
always the optimistic one. The gap between the two is data still in flight when
the test ended.

Which side received flips with direction — uploading it is the server,
downloading it is the TV. `Session` therefore exposes `receiver`/`sender` aliases
over `local`/`remote`, so callers never have to reintroduce an assumption about
which end that is.

## `ACCESS_DENIED` (255) means busy, not broken

The server answers `ACCESS_DENIED` while a previous test is still tearing down.
It is transient: `TestController` retries rather than surfacing it as a failure.

## Send-loop hazards (implementation, not protocol)

Two independent bugs, both of which look like something else:

- **Gating only on `bufferedAmount` wedges against a fast receiver.** The buffer
  drains as fast as it is filled, so the send loop never yields to the event
  loop and the duration timer never fires. A 3-second test once ran for 43
  seconds. Both send loops (`app/js/stream-worker.js` and
  `tools/node-transport.js`) therefore cap blocks per turn with `MAX_BURST`.
- **The worker yields via `MessageChannel`, not `setTimeout(0)`.** Nested
  `setTimeout` is clamped to 4 ms, which would cap a single stream near
  250 MB/s.

## The relay must not compress

`perMessageDeflate: false` is mandatory in `relay/relay.js`. iperf3's payload is
highly compressible, so compression would both inflate the reported throughput
and cap the real throughput on CPU.

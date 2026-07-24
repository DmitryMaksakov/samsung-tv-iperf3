#!/bin/sh
# Brings up iperf3 alongside the relay.
#
# The container carries its own iperf3 server rather than reaching for one on
# the host. That avoids a port clash with an existing :5201, needs no host
# networking, and keeps the relay -> iperf3 hop on container loopback so the
# only measured hop is the TV's link.
set -e

case "$IPERF_HOST" in
  127.0.0.1|localhost)
    echo "[entrypoint] starting bundled iperf3 -s on :$IPERF_PORT"
    # Supervised: node is PID 1, so a bare background iperf3 dying would leave
    # the relay up but every connection failing.
    (
      while true; do
        iperf3 -s -p "$IPERF_PORT" || echo "[entrypoint] iperf3 exited, restarting"
        sleep 1
      done
    ) &
    # Give the listener a moment before the relay starts accepting.
    sleep 1
    ;;
  *)
    echo "[entrypoint] using external iperf3 at $IPERF_HOST:$IPERF_PORT"
    ;;
esac

exec node /app/relay.js

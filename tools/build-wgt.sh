#!/usr/bin/env bash
#
# Packages app/ into dist/iperf3tv.wgt.
#
# A .wgt is just a ZIP with config.xml at its root, and Apps2Samsung re-signs the
# package as part of installing it — so no Tizen Studio, certificate profile or
# signing step is needed here.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/app"
OUT="$ROOT/dist/iperf3tv.wgt"

HOST=""; PORT=""; DURATION=""; STREAMS=""; DIRECTION=""

usage() {
  cat <<'EOF'
usage: build-wgt.sh [--host IP] [--port N] [--duration SECONDS] [--streams N]
                    [--direction download|upload]

Bakes the given values in as the app's defaults so a TV shows the right target
the moment it is installed. Anything omitted keeps the value already in
app/js/defaults.js.

A rebuilt default overrides an address saved on the TV, so reinstalling with
--host is also the way to recover if the address is ever wrong on the device.

  ./tools/build-wgt.sh --host 192.168.1.50
  ./tools/build-wgt.sh --host 192.168.1.50 --port 5202 --streams 8
  ./tools/build-wgt.sh --direction upload
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host)      HOST="${2:-}";      shift 2 ;;
    --port)      PORT="${2:-}";      shift 2 ;;
    --duration)  DURATION="${2:-}";  shift 2 ;;
    --streams)   STREAMS="${2:-}";   shift 2 ;;
    --direction) DIRECTION="${2:-}"; shift 2 ;;
    -h|--help)  usage; exit 0 ;;
    *) echo "error: unknown option '$1'" >&2; usage >&2; exit 1 ;;
  esac
done

[ -f "$APP/config.xml" ]      || { echo "error: $APP/config.xml missing" >&2; exit 1; }
[ -f "$APP/icon.png" ]        || { echo "error: run tools/make-icon.js first" >&2; exit 1; }
[ -f "$APP/js/defaults.js" ]  || { echo "error: $APP/js/defaults.js missing" >&2; exit 1; }

# --- browser compatibility gate -------------------------------------------
#
# Tizen 6.5 is Chromium 85. `inset: 0` (Chrome 87) once shipped in here: it looks
# perfect in a desktop browser and silently broke the on-TV address editor,
# because the overlay had position:fixed with no offsets and never laid out.
# There is no runtime warning for this, so it has to be caught at build time.
# `gap` (84) and `clamp()` (79) are supported and deliberately absent below.
INCOMPATIBLE='(^|[^-a-zA-Z])inset[[:space:]]*:|aspect-ratio|:is\(|:where\(|:has\(|@container|accent-color|color-mix\(|:focus-visible'
if grep -nE "$INCOMPATIBLE" "$APP"/css/*.css; then
  echo >&2
  echo "error: the CSS above requires a browser newer than Chromium 85 (Tizen 6.5)." >&2
  echo "       It will fail silently on the TV while looking correct on desktop." >&2
  exit 1
fi

# --- stage ------------------------------------------------------------------
#
# Build from a copy so parameterising the defaults never edits the source tree.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$APP"/. "$STAGE"/

node "$ROOT/tools/write-defaults.js" \
  "$APP/js/defaults.js" "$STAGE/js/defaults.js" \
  --host "$HOST" --port "$PORT" --duration "$DURATION" --streams "$STREAMS" \
  --direction "$DIRECTION"

# --- package ----------------------------------------------------------------
mkdir -p "$ROOT/dist"
rm -f "$OUT"

# Zip from inside the staging root so config.xml lands at the archive root rather
# than under a directory prefix, which is the single most common reason a
# sideload is rejected.
cd "$STAGE"
zip -r -X -q "$OUT" . \
  -x '.DS_Store' -x '*/.DS_Store' -x '__MACOSX/*' -x '*.swp'

echo "  built $OUT"

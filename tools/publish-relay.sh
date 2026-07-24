#!/usr/bin/env bash
#
# Builds the relay image for amd64 + arm64 and pushes it to a registry.
#
# Multi-arch is not optional in practice: the build host and the machine that
# runs the relay are routinely different architectures — an Apple Silicon laptop
# building for an x86_64 NAS, or an x86_64 desktop building for an ARM NAS or a
# Raspberry Pi. A single-arch image fails only at `docker run` time on the
# target, long after the push looked successful.
#
# Fork-friendly: override IMAGE to push to your own namespace.
#
#   IMAGE=docker.io/you/iperf3-ws-relay ./tools/publish-relay.sh
set -euo pipefail

IMAGE="${IMAGE:-docker.io/dmitry0xff/iperf3-ws-relay}"
VERSION="${VERSION:-1.0.0}"
PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64}"
BUILDER="${BUILDER:-iperf3-relay-builder}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

command -v docker >/dev/null || { echo "error: docker not found" >&2; exit 1; }
docker buildx version >/dev/null 2>&1 || {
  echo "error: docker buildx is required for a multi-arch build" >&2; exit 1;
}

# Fail here with something actionable rather than deep inside the push, which
# reports a bare 401 after the whole build has already run.
registry_host="${IMAGE%%/*}"
[ "$registry_host" = "docker.io" ] && registry_host="https://index.docker.io/v1/"
if ! grep -q "$registry_host" "${DOCKER_CONFIG:-$HOME/.docker}/config.json" 2>/dev/null; then
  echo "error: not logged in to ${IMAGE%%/*}. Run:" >&2
  echo "         docker login ${IMAGE%%/*}" >&2
  exit 1
fi

# The default buildx driver builds only for the host platform and cannot emit a
# manifest list; the docker-container driver can.
if ! docker buildx inspect "$BUILDER" >/dev/null 2>&1; then
  echo "creating buildx builder '$BUILDER'"
  docker buildx create --name "$BUILDER" --driver docker-container >/dev/null
fi

echo "building $IMAGE:{latest,$VERSION} for $PLATFORMS"
docker buildx build --builder "$BUILDER" --platform "$PLATFORMS" \
  -t "$IMAGE:latest" \
  -t "$IMAGE:$VERSION" \
  --push \
  "$ROOT/relay"

# Prove every requested platform actually made it into the manifest list. A
# partial push is silent otherwise.
manifest="$(docker buildx imagetools inspect "$IMAGE:latest")"
missing=""
IFS=',' read -ra wanted <<< "$PLATFORMS"
for p in "${wanted[@]}"; do
  echo "$manifest" | grep -q "$p" || missing="$missing $p"
done
[ -z "$missing" ] || { echo "error: manifest is missing:$missing" >&2; exit 1; }

echo
echo "published $IMAGE:{latest,$VERSION} ($PLATFORMS)"

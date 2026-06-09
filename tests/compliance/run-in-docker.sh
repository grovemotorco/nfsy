#!/usr/bin/env bash
# Build the compliance image and run pjdfstest against the current source tree.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE_TAG="nfsy-compliance:latest"

echo "==> building $IMAGE_TAG"
docker build \
  -f "$REPO_ROOT/tests/compliance/Dockerfile" \
  -t "$IMAGE_TAG" \
  "$REPO_ROOT/tests/compliance"

echo "==> running pjdfstest in container"
exec docker run --rm \
  --privileged \
  -v "$REPO_ROOT":/work \
  -e NFS_BENCH_ITERATIONS \
  -e NFS_BENCH_WARMUP_ITERATIONS \
  "$IMAGE_TAG"

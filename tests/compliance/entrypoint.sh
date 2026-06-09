#!/usr/bin/env bash
# Container entrypoint: install deps and run the pjdfstest suite.
# Assumes /work is the bind-mounted source root.

set -euo pipefail

cd /work

# Drop any host-side node_modules so pnpm doesn't trip on a foreign install.
rm -rf node_modules

echo "==> pnpm install (--ignore-workspace; nfsy lives inside the glovebox tree)"
CI=true pnpm install --ignore-workspace --no-frozen-lockfile

echo "==> running pjdfstest (NFS_INTEGRATION=1 NFS_PJDFSTEST=1)"
exec env NFS_INTEGRATION=1 NFS_PJDFSTEST=1 CI=1 \
  ./node_modules/.bin/vp test tests/compliance/pjdfstest.test.ts

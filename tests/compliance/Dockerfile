# pjdfstest runner for @grovemotorco/nfs.
#
# Run via tests/compliance/run-in-docker.sh from the repo root.
# Needs --privileged (or at least CAP_SYS_ADMIN + access to /dev/fuse) so
# `mount.nfs` can attach the loopback mount.

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      sudo \
      build-essential \
      autoconf \
      automake \
      perl \
      nfs-common \
      iproute2 \
      unzip \
      xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Node 25 (required by package.json engines.node).
RUN curl -fsSL https://deb.nodesource.com/setup_current.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Bun, for the runtime comparison bench (optional but cheap to bake in).
RUN curl -fsSL https://bun.sh/install | bash \
    && ln -s /root/.bun/bin/bun /usr/local/bin/bun

# pnpm — NodeSource's Node 25 deb does not ship corepack, so install directly.
RUN npm install -g pnpm@10.32.1

WORKDIR /work

# Source is bind-mounted at /work; nothing baked into the image so iteration
# stays fast. The image only carries toolchain + system dependencies.
ENTRYPOINT ["/bin/bash", "-c"]
CMD ["tests/compliance/entrypoint.sh"]

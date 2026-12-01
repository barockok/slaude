# slaude — single-persona Slack-native Claude Code runtime.
# One container = one bot user = one SOUL.md.

FROM oven/bun:1.3-debian AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Web stage: build the console (served at /panel) and portal React apps (src/web).
#
# They need devDependencies (vite, @vitejs/plugin-react, react-dom), so this
# stage installs the full tree rather than reusing the production one. Only the
# built dist/ trees are copied into the runtime image.
#
# Before this stage existed the image contained no built app at all — dist/ is
# gitignored and nothing built it — so the gateway served Vite's source shell,
# HTML referencing /src/main.tsx that a browser cannot run. The panel UI had
# therefore never worked in a container.
FROM oven/bun:1.3-debian AS web
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN bun run web:build

# Builder stage: install agent dependencies declared in slaude.json,
# then copy the artifacts into the runtime image.
FROM oven/bun:1.3-debian AS builder
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.json ./
COPY src ./src
ENV SLAUDE_HOME=/app/.slaude
RUN mkdir -p $SLAUDE_HOME/skills $SLAUDE_HOME/knowledge $SLAUDE_HOME/.claude
RUN bun run install-deps --frozen

# box-init: the first process of every box (two loopback relays), as one binary that is
# bind mounted read-only into each sandbox. It imports nothing else from this repository.
FROM oven/bun:1.3-debian AS boxinit
WORKDIR /app
COPY src/box/init ./src/box/init
RUN bun build --compile src/box/init/main.ts --outfile /out/box-init \
 && test -x /out/box-init

# Three targets share everything below:
#   base      everything except the tools only an unboxed agent uses;
#   node-box  `docker build --target node-box .`: base and nothing more, for a deployment whose nodes run
#             every session in a box (the agent's tools then come from the box image, not from this one);
#   (last)    the default image, `docker build .`: base plus uv and the prefetched MCP server. It is what
#             the gateway, a mono deployment and a node on tier `none` run, and tier `none` stays supported.
FROM oven/bun:1.3-debian AS base
WORKDIR /app

# claude-agent-sdk spawns the bundled `claude` CLI which needs Node-runtime
# build deps (git, ca-certs) and the user code mounts $SLAUDE_HOME for
# persistent state.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git curl \
 && rm -rf /var/lib/apt/lists/*

# tailcat: SSH transport for /remote (runs a thread's tools on the user's machine).
# The release archive holds the binary at its root next to LICENSE and README.md.
# The pins are the SHA-256 of the release archives (from the release's
# checksums.txt); bumping TAILCAT_VERSION requires updating both hashes.
ARG TAILCAT_VERSION=0.7.0
ARG TAILCAT_SHA256_AMD64=23c0b1887a5ec422f0d18a9c52b4f5357815febdaae738a1eb54036d10bd9ee6
ARG TAILCAT_SHA256_ARM64=bbb1ab50f24f00effe1e1fd86d0501803fb80793a90785a2a16ff3428f03d8ef
ARG TARGETARCH
RUN set -eux; \
    arch="${TARGETARCH:-amd64}"; \
    case "$arch" in \
      amd64) sha="$TAILCAT_SHA256_AMD64" ;; \
      arm64) sha="$TAILCAT_SHA256_ARM64" ;; \
      *) echo "unsupported architecture for tailcat: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors -o /tmp/tailcat.tgz "https://github.com/tailscale/tailcat/releases/download/v${TAILCAT_VERSION}/tailcat_${TAILCAT_VERSION}_linux_${arch}.tar.gz"; \
    echo "${sha}  /tmp/tailcat.tgz" | sha256sum -c -; \
    tar -xzf /tmp/tailcat.tgz -C /usr/local/bin tailcat; \
    rm -f /tmp/tailcat.tgz; \
    test -x /usr/local/bin/tailcat

# Boxes (docs: deploy/boxes). None of this runs unless a node sets SLAUDE_BOX_TIER, whose default is `none`.
# The same image serves as the node container and as the privileged box supervisor container
# (`bun --no-env-file src/box/boxd/main.ts`), so both carry the sandbox runtimes:
#   - runsc (gVisor), with the helper binaries its releases keep in gvisor-bin/ beside it (a copy of runsc alone
#     fails with `sidecar "gvisor_sentry" not usable`). Pinned by version and by the SHA-256 of the release archive;
#     bumping RUNSC_VERSION requires updating both hashes;
#   - bubblewrap for the bwrap tier; skopeo and umoci for the node's image cache; zstd for the release archive;
#   - box-init, compiled above, alone in its directory (the supervisor mounts the directory, not the file);
#   - tini, as pid 1 of the supervisor container: bwrap (measured) and runsc leave processes for pid 1 to reap, and
#     the supervisor is not an init (`tini -- bun --no-env-file src/box/boxd/main.ts ...`).
ARG RUNSC_VERSION=20261116.0
ARG RUNSC_SHA256_AMD64=4eb0475337f119ae7411c1d99d3acd727f1278a0286a244dee8dac91c6db5355
ARG RUNSC_SHA256_ARM64=399835d261b2b08fa82fef9c907f44e9563a5bfec8a692a1704085b041bdc06d
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends bubblewrap skopeo umoci zstd util-linux tini; \
    rm -rf /var/lib/apt/lists/*; \
    arch="${TARGETARCH:-amd64}"; \
    case "$arch" in \
      amd64) garch=x86_64; sha="$RUNSC_SHA256_AMD64" ;; \
      arm64) garch=aarch64; sha="$RUNSC_SHA256_ARM64" ;; \
      *) echo "unsupported architecture for runsc: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors -o /tmp/gvisor.tar.zstd "https://storage.googleapis.com/gvisor/releases/release/${RUNSC_VERSION}/${garch}/gvisor.tar.zstd"; \
    echo "${sha}  /tmp/gvisor.tar.zstd" | sha256sum -c -; \
    mkdir /tmp/gv; \
    tar --zstd -xf /tmp/gvisor.tar.zstd -C /tmp/gv; \
    runsc="$(find /tmp/gv -name runsc -type f | head -1)"; \
    install -m 0755 "$runsc" /usr/local/bin/runsc; \
    cp -r "$(dirname "$runsc")/gvisor-bin" /usr/local/bin/gvisor-bin; \
    rm -rf /tmp/gv /tmp/gvisor.tar.zstd; \
    runsc --version; \
    bwrap --version; \
    tini --version
COPY --from=boxinit /out/box-init /usr/local/lib/slaude-box/box-init

COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.json ./
COPY src ./src
# The launcher, so that `slaude personas|install|validate` work inside the image.
COPY bin ./bin
RUN ln -s /app/bin/slaude.ts /usr/local/bin/slaude
# Bundled skills that ship with the product. seedBundledSkills() copies any
# missing slug into $SLAUDE_HOME/skills on boot — robust against a mounted PVC
# shadowing the baked-in /data/.slaude/skills below.
COPY skills ./skills
COPY scripts ./scripts

# Baked-in dependency artifacts (plugins, skills, knowledge bases).
# Operator-authored files (slaude.json, slaude.lock, mcp.json, SOUL.md)
# are mounted from the PVC at runtime.
COPY --from=builder /app/.slaude/skills    /data/.slaude/skills
COPY --from=builder /app/.slaude/knowledge /data/.slaude/knowledge
COPY --from=builder /app/.slaude/.claude   /data/.slaude/.claude

# The built web apps. Without these the panel and portal serve an unrunnable
# source shell (see the web stage above).
COPY --from=web /app/src/web/console/dist ./src/web/console/dist
COPY --from=web /app/src/web/portal/dist  ./src/web/portal/dist

# The default box (docs: deploy/boxes): its policy, and where its image lives. The gateway reads both so that
# `box: default` resolves with no entry in a deploy repository (src/box/builtin.ts).
#   box.yaml   the file in this repository;
#   image.ref  written only when the build is told where the box image was published: BOX_DEFAULT_IMAGES is a
#              comma list of `<amd64|arm64>=<repository>@sha256:<digest>`, one manifest digest per architecture
#              (a node fetches by digest and checks the manifest it got against it, so an index digest would be
#              refused). Without the argument there is no image.ref and no built-in box: nothing else changes.
# It is a location, not a credential; nothing secret is passed to this build.
COPY boxes/default/box.yaml ./boxes/default/box.yaml
ARG BOX_DEFAULT_IMAGES=""
RUN set -eu; \
    if [ -n "$BOX_DEFAULT_IMAGES" ]; then \
      printf '%s\n' "$BOX_DEFAULT_IMAGES" | tr ',' '\n' > boxes/default/image.ref; \
      if grep -vqE '^(amd64|arm64)=[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$' boxes/default/image.ref; then \
        echo "BOX_DEFAULT_IMAGES must be a comma list of <amd64|arm64>=<repository>@sha256:<digest>" >&2; exit 1; \
      fi; \
      cat boxes/default/image.ref; \
    fi

ENV SLAUDE_HOME=/data
VOLUME ["/data"]

# The container reads SLACK_*, ANTHROPIC_*, SLAUDE_MODEL from env (or /data/.env).
# SOUL.md lives at /data/SOUL.md — bake it into the image OR mount per deploy.

CMD ["bun", "run", "start"]

# For nodes that run every session in a box: no uv and no prefetched MCP server (both exist for unboxed agents).
# Optional, and not built by the release workflows.
FROM base AS node-box

# The default image. Keep this stage last: `docker build .` must keep producing it.
FROM base
# uv, and the MCP server unboxed agents start through it, fetched at build time.
RUN curl -LsSf https://astral.sh/uv/install.sh | sh \
 && mv /root/.local/bin/uv /root/.local/bin/uvx /usr/local/bin/ \
 && uvx --version \
 && uvx --from mcp-grafana mcp-grafana --help > /dev/null

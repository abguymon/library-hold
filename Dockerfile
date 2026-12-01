# syntax=docker/dockerfile:1
#
# Unified CLI + browser automation image (Polaris PowerPAC, NYT, WSJ).
# Bundles Playwright + real Chrome + Xvfb so every subcommand works out of the box.
#
# Usage:
#   docker compose --profile cli build
#   docker compose run --rm cli topup --dry-run
#   docker compose run --rm cli history sync
#   docker compose --profile nyt run --rm nyt
#   docker compose --profile wsj run --rm wsj

# ──────────────────────────────────────────────
# Stage 1: compile TypeScript CLI
# ──────────────────────────────────────────────
FROM node:22-bookworm-slim AS builder
WORKDIR /repo
COPY package.json package-lock.json ./
RUN npm ci
COPY lib/ ./lib/
COPY cli/ ./cli/
COPY data/ ./data/
COPY tsconfig.json ./
RUN npm run build

# ──────────────────────────────────────────────
# Stage 2: runtime with real Chrome + Xvfb
# ──────────────────────────────────────────────
FROM node:22-bookworm-slim AS runner
WORKDIR /app

# Shared browser location readable by the non-root `node` user
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Copy node_modules and install Chrome *before* copying dist/ so source edits
# don't invalidate the ~1 GB browser download layer.
COPY --from=builder /repo/node_modules ./node_modules
COPY --from=builder /repo/package.json ./

RUN ./node_modules/.bin/playwright install --with-deps chrome && \
    chmod -R a+rx /ms-playwright || true
RUN if [ -d /opt/google/chrome ]; then chmod -R a+rx /opt/google/chrome; fi

# Xvfb provides a virtual display for headed Chrome runs inside Docker
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb dbus-x11 xauth \
    && rm -rf /var/lib/apt/lists/*

# Application code last: changes on every build without busting browser cache
COPY --from=builder /repo/dist ./dist
COPY --from=builder /repo/data ./data

# Persistent browser profile mount points
RUN mkdir -p /nyt-profile /wsj-profile && chown node:node /nyt-profile /wsj-profile

ENV NYT_BROWSER_PROFILE=/nyt-profile
ENV WSJ_BROWSER_PROFILE=/wsj-profile

COPY --chown=node:node <<'EOF' /app/entrypoint.sh
#!/bin/sh
set -e
# xvfb-run can hang in Docker because Xvfb's SIGUSR1 ready signal doesn't arrive.
# Start Xvfb directly and poll for its lock file instead.
Xvfb :99 -screen 0 1920x1080x24 -ac +extension GLX +render -noreset &
i=0
while [ ! -f /tmp/.X99-lock ] && [ $i -lt 40 ]; do
    sleep 0.25
    i=$((i + 1))
done
if [ ! -f /tmp/.X99-lock ]; then
    echo "Xvfb failed to start within 10s" >&2
    exit 1
fi
export DISPLAY=:99
# RENEW_CMD pins a subcommand for the nyt/wsj compose services; when unset,
# pass caller arguments straight through (`docker compose run --rm cli topup`).
if [ -n "${RENEW_CMD:-}" ]; then
    exec node dist/cli/index.js "$RENEW_CMD" "$@"
fi
exec node dist/cli/index.js "$@"
EOF
RUN chmod +x /app/entrypoint.sh

# Pin HOME to the mounted config volume path (/home/node/.library-hold)
ENV HOME=/home/node
RUN mkdir -p /home/node/.library-hold && chown -R node:node /home/node

USER node
ENTRYPOINT ["/app/entrypoint.sh"]

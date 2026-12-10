# syntax=docker/dockerfile:1
#
# opaltakt-web — the Vite production build of apps/web served by Caddy, which
# is also the TLS-terminating reverse proxy in front of the API.
#
#   docker build -f deploy/web.Dockerfile -t opaltakt-web:<version> \
#     --build-arg OSP_VERSION=<version> \
#     --build-arg OSP_COMMIT="$(git rev-parse --short HEAD)" \
#     --build-arg OSP_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" .
#
# Build context is the REPOSITORY ROOT (see .dockerignore).

ARG NODE_IMAGE=node:24-bookworm-slim
ARG CADDY_IMAGE=caddy:2-alpine

# ── build: static assets are architecture-independent, so build natively ────
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ENV CI=1 \
    PNPM_HOME=/pnpm \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter "@osp/web..."

COPY tsconfig.base.json ./
COPY packages/contracts/ packages/contracts/
COPY apps/web/ apps/web/

# The version badge is compiled in: version from the root package.json, commit
# from OSP_GIT_SHA (apps/web/buildInfo.ts) — there is no .git in this context.
ARG OSP_VERSION=""
ARG OSP_COMMIT=""
RUN PKG_VERSION="$(node -p "require('/app/package.json').version")" \
 && if [ -n "${OSP_VERSION}" ] && [ "${OSP_VERSION#v}" != "${PKG_VERSION}" ] && [ "${OSP_VERSION#"${PKG_VERSION}"-}" = "${OSP_VERSION}" ]; then \
      echo "OSP_VERSION=${OSP_VERSION} does not match package.json version ${PKG_VERSION}" >&2; exit 1; \
    fi \
 && OSP_GIT_SHA="${OSP_COMMIT}" pnpm --filter @osp/web build \
 # The CSP served by Caddy is `script-src 'self'`: an inline script in the
 # built page would be dead on arrival. Catch it here.
 && if grep -Eq '<script[^>]*>[^<]' apps/web/dist/index.html || grep -Eqi ' on[a-z]+="' apps/web/dist/index.html; then \
      echo "apps/web/dist/index.html contains an inline script or event handler - forbidden by the CSP" >&2; exit 1; \
    fi \
 && if grep -REl 'https?://fonts\.(googleapis|gstatic)\.com' apps/web/dist; then \
      echo "the web build references Google Fonts - forbidden by the CSP" >&2; exit 1; \
    fi

# ── runtime ──────────────────────────────────────────────────────────────────
FROM ${CADDY_IMAGE} AS runtime

# Run Caddy as an unprivileged user; /data (certificates, ACME account) and
# /config must be writable by it. Binding 80/443 without root is permitted by
# the container's net.ipv4.ip_unprivileged_port_start sysctl (compose.yaml).
RUN addgroup -g 10002 -S opaltakt \
 && adduser -u 10002 -S -D -H -G opaltakt opaltakt \
 && mkdir -p /data /config \
 && chown -R 10002:10002 /data /config

COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist/ /srv/

# Syntax-check the Caddyfile at build time (placeholder values; no network).
RUN OSP_DOMAIN=opaltakt.example.com OSP_ACME_EMAIL=ops@opaltakt.example.com \
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

ARG OSP_VERSION=""
ARG OSP_COMMIT=""
ARG OSP_BUILD_TIME=""
LABEL org.opencontainers.image.title="opaltakt-web" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OSP_VERSION}" \
      org.opencontainers.image.revision="${OSP_COMMIT}" \
      org.opencontainers.image.created="${OSP_BUILD_TIME}"

USER 10002:10002
EXPOSE 80 443 443/udp
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]

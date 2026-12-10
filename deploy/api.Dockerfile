# syntax=docker/dockerfile:1
#
# opaltakt-api — Fastify API run from TypeScript sources through tsx, plus the
# Playwright headless Chromium used for PDF rendering.
#
#   docker build -f deploy/api.Dockerfile -t opaltakt-api:<version> \
#     --build-arg OSP_VERSION=<version> \
#     --build-arg OSP_COMMIT="$(git rev-parse --short HEAD)" \
#     --build-arg OSP_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" .
#
# Build context is the REPOSITORY ROOT (see .dockerignore). Buildable for
# linux/arm64 and linux/amd64.

ARG NODE_IMAGE=node:24-bookworm-slim

# ── deps: production node_modules for @osp/api and its workspace packages ────
FROM ${NODE_IMAGE} AS deps
ENV CI=1 \
    PNPM_HOME=/pnpm \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

# Manifests only, so this layer is rebuilt when dependencies change — not on
# every source edit. Only the packages @osp/api depends on are listed.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/crypto/package.json packages/crypto/
COPY packages/db/package.json packages/db/
COPY packages/op-client/package.json packages/op-client/
COPY packages/sync/package.json packages/sync/

# Production dependencies only. The API is started through tsx, so tsx must be
# resolvable from apps/api: when it is a regular dependency the lean install is
# all there is; while it is still a devDependency the install is repeated with
# devDependencies (a larger image, but one that boots).
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --prod --filter "@osp/api..." \
 && if [ ! -e apps/api/node_modules/tsx/package.json ]; then \
      echo "NOTE: tsx is not a production dependency of @osp/api - installing devDependencies as well" >&2; \
      pnpm install --frozen-lockfile --filter "@osp/api..."; \
    fi \
 && test -e apps/api/node_modules/tsx/package.json \
 && test -e apps/api/node_modules/playwright/package.json

# ── runtime ──────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime

# System libraries Playwright's chromium-headless-shell links against, plus two
# small font families for the PDFs (Inter is what the report CSS asks for,
# Liberation is the metric-compatible fallback). Deliberately a hand-kept list
# instead of `playwright install --with-deps`, which also pulls Xvfb and ~150 MB
# of CJK/emoji fonts. The smoke test at the end of this stage fails the build
# if a Playwright upgrade ever needs a library that is missing here.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      fontconfig fonts-inter fonts-liberation \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 \
      libdbus-1-3 libdrm2 libexpat1 libgbm1 libglib2.0-0 libnspr4 libnss3 \
      libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
      libxfixes3 libxkbcommon0 libxrandr2 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 opaltakt \
 && useradd --uid 10001 --gid 10001 --home-dir /home/opaltakt --shell /usr/sbin/nologin opaltakt

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HOME=/tmp/home \
    XDG_CONFIG_HOME=/tmp/home/.config \
    XDG_CACHE_HOME=/tmp/home/.cache

WORKDIR /app
COPY --from=deps /app/ ./

# Chromium only — and only the headless shell, which is what `chromium.launch()`
# runs in headless mode. No Firefox, no WebKit, no headed Chrome build.
RUN node apps/api/node_modules/playwright/cli.js install --only-shell chromium \
 && rm -rf /ms-playwright/ffmpeg-* \
 && chmod -R a+rX /ms-playwright

# Sources. Root package.json is the version of record (/api/version reads it);
# packages/db/drizzle holds the SQL migrations applied at boot.
COPY tsconfig.base.json ./
COPY packages/ packages/
COPY apps/api/ apps/api/
COPY deploy/pdf-smoke.mjs deploy/pdf-smoke.mjs

# exports/ is the one directory the API writes to; compose mounts a volume
# over it (and sets OSP_EXPORTS_DIR to the same path). Everything else under
# /app stays root-owned and read-only for the runtime user.
RUN mkdir -p /app/exports && chown 10001:10001 /app/exports

# Build metadata. There is no .git in the build context: the commit arrives as
# a build argument and is read by apps/api/src/version.ts from OSP_GIT_SHA.
# The version itself is the root package.json's; OSP_VERSION (the image tag)
# is only cross-checked against it so a mislabelled image cannot be built.
ARG OSP_VERSION=""
ARG OSP_COMMIT=""
ARG OSP_BUILD_TIME=""
RUN PKG_VERSION="$(node -p "require('/app/package.json').version")" \
 && if [ -n "${OSP_VERSION}" ] && [ "${OSP_VERSION#v}" != "${PKG_VERSION}" ] && [ "${OSP_VERSION#"${PKG_VERSION}"-}" = "${OSP_VERSION}" ]; then \
      echo "OSP_VERSION=${OSP_VERSION} does not match package.json version ${PKG_VERSION}" >&2; exit 1; \
    fi
ENV OSP_GIT_SHA=${OSP_COMMIT} \
    OSP_BUILD_TIME=${OSP_BUILD_TIME}
LABEL org.opencontainers.image.title="opaltakt-api" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OSP_VERSION}" \
      org.opencontainers.image.revision="${OSP_COMMIT}" \
      org.opencontainers.image.created="${OSP_BUILD_TIME}"

USER 10001:10001

# Fail the build, not the first PDF request in production, if Chromium cannot
# start as the runtime user or a shared library is missing.
# OSP_SKIP_PDF_SMOKE=1 is for cross-builds whose emulator cannot run Chromium.
ARG OSP_SKIP_PDF_SMOKE=""
RUN if [ -n "${OSP_SKIP_PDF_SMOKE}" ]; then \
      echo "pdf-smoke skipped (OSP_SKIP_PDF_SMOKE)"; \
    else \
      mkdir -p "$HOME" && node deploy/pdf-smoke.mjs && rm -rf /tmp/*; \
    fi

WORKDIR /app/apps/api
EXPOSE 3001

# PORT is deliberately NOT given a default here (the app refuses to boot
# without it, by design); compose supplies it. HOST must be 0.0.0.0 for the
# reverse proxy to reach the process inside the container network.
ENV HOST=0.0.0.0

HEALTHCHECK --interval=15s --timeout=5s --start-period=45s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# tsx as a loader, node as the main process (no watch, no wrapper process in
# between, so SIGTERM reaches the server directly).
CMD ["node", "--import", "tsx", "src/index.ts"]

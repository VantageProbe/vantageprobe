# Build context is the repository root (this image bundles tests/ as the starting set of Playwright tests).
FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /app
COPY controlplane/package.json controlplane/package-lock.json ./
RUN npm ci
COPY controlplane/tsconfig.json controlplane/queries.sql controlplane/result.schema.json ./
COPY controlplane/src ./src
COPY controlplane/test ./test
RUN npx tsc -p . && npm prune --omit=dev

# The Playwright report and trace viewer that serve a run's report (src/reportviewer.ts): the version tests/package-lock.json pins, so a run's
# report is shown by code this image ships and not by the file an agent uploaded. No browsers are downloaded.
FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS viewer
WORKDIR /v
COPY tests/package.json tests/package-lock.json ./
RUN npm ci --ignore-scripts && mkdir /out \
 && cp -r node_modules/playwright-core/lib/vite/htmlReport node_modules/playwright-core/lib/vite/traceViewer /out/

FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
ARG VERSION=dev
ENV VANTAGEPROBE_VERSION=${VERSION}
LABEL org.opencontainers.image.source="https://github.com/VantageProbe/vantageprobe" org.opencontainers.image.licenses="Apache-2.0" org.opencontainers.image.version="${VERSION}"
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
# NODE_USE_ENV_PROXY makes webhook delivery honour HTTP_PROXY, HTTPS_PROXY and NO_PROXY.
ENV NODE_USE_ENV_PROXY=1 NODE_ENV=production PORT=8080 ARTIFACT_DIR=/artifacts TESTS_REPO_DIR=/data/tests-repo TESTS_SEED_DIR=/app/tests-seed
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY controlplane/package.json controlplane/queries.sql controlplane/result.schema.json ./
COPY --chmod=0755 controlplane/docker-entrypoint.sh ./
COPY controlplane/migrations ./migrations
COPY controlplane/demo-assets ./demo-assets
COPY controlplane/public ./public
COPY --from=viewer /out ./viewer
# The endpoint installers are served at /install/endpoint.ps1 and /install/endpoint.sh, and the
# agent container's seccomp profile at /install/agent-seccomp.json
COPY deploy/endpoint/install.sh deploy/endpoint/install-windows.ps1 deploy/agent-seccomp.json ./installers/
# The page watcher the Chrome extension uses, which agents are given when a person records a test inside VantageProbe
COPY recorder/core.js recorder/watch.js ./recorder-scripts/
COPY tests/ ./tests-seed/
RUN rm -rf tests-seed/node_modules tests-seed/test-results tests-seed/playwright-report tests-seed/quality.test.ts \
 && mkdir -p /artifacts /data/tests-repo && chown -R node:node /artifacts /data
USER node
EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "dist/src/server.js"]

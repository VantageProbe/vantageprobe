# Build context is the repository root (this image needs agent/ and tests/).
FROM golang:1.26@sha256:5f240956f965ebed294243ca174e775f8357e25d3a7bce8923d69c0909b08f7f AS build
WORKDIR /src
ARG VERSION=dev
COPY agent/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${VERSION#v}" -o /agent .

# Keep this tag equal to @playwright/test in tests/package.json.
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199
RUN apt-get update && apt-get install -y --no-install-recommends mtr-tiny iputils-ping git curl ca-certificates libnss3-tools libcap2-bin \
 && rm -rf /var/lib/apt/lists/*
LABEL org.opencontainers.image.source="https://github.com/VantageProbe/vantageprobe" org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
COPY tests/package.json tests/package-lock.json /app/tests/
RUN cd /app/tests && npm ci --no-audit --no-fund
COPY tests/ /app/tests/
COPY --from=build /agent /usr/local/bin/agent
# The agent runs as pwuser, not root, so Chromium can keep its sandbox. Its binary holds NET_RAW as a permitted capability
# only: the agent raises it for itself (ping and traces), a container that drops NET_RAW still starts it, and the
# browsers and tests it starts get no capability from it. No program in the image is setuid, so nothing started as
# pwuser can become root; the only other programs with a capability are ping and mtr-packet (NET_RAW, the fallback
# probers), and the GStreamer PTP helper's is removed.
RUN setcap cap_net_raw+p /usr/local/bin/agent \
 && for f in /usr/lib/*/gstreamer1.0/gstreamer-1.0/gst-ptp-helper; do [ ! -e "$f" ] || setcap -r "$f"; done \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
 && mkdir -p /spool && chown -R pwuser:pwuser /spool /app
USER pwuser
ENV TESTS_DIR=/app/tests SPOOL_DIR=/spool HOME=/home/pwuser
VOLUME /spool
# Healthy while the agent has reached the control plane in the last three minutes (it keeps a file in the spool folder; nothing is asked of the network).
HEALTHCHECK --interval=60s --timeout=5s --start-period=90s --retries=3 CMD ["agent", "healthcheck"]
CMD ["agent"]

# The discovery engine as an HTTP service.
FROM node:22-alpine

# PID 1 in a container does not reap children or get default signal
# handlers, so without this a SIGTERM is ignored and `docker stop` waits
# out its ten seconds before killing the process. The engine has real
# teardown to do — destroy() on the scout and the stream server, and the
# DHT node table is persisted on the way out.
RUN apk add --no-cache tini

WORKDIR /app

# Install deps first so a source change does not re-fetch the tree.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# Both caches — the DHT routing table (peerCache.js) and the crawler's index
# (dhtCrawler.js) — are written relative to the *working directory*, not to a
# configured path. So the working directory is the thing that has to move
# onto the volume; mounting some other directory would silently persist
# nothing. Source stays in /app and is addressed absolutely below.
#
# Owned by `node` because the process drops to that user: a root-owned
# state directory makes the first cache write fail at runtime, long after
# the build looked fine.
RUN mkdir -p /app/state && chown -R node:node /app/state
WORKDIR /app/state
VOLUME /app/state

# This opens TCP connections to arbitrary strangers and parses what they
# send back. Running that as root in a container is a choice, and the
# wrong one — nothing here needs privilege.
USER node

# Inside a container loopback is unreachable from outside it, so the engine
# has to bind 0.0.0.0 — which it refuses to do without the explicit flag.
# There is no authentication: put a proxy in front before exposing this.
ENV ENGINE_HOST=0.0.0.0 \
    ENGINE_ALLOW_PUBLIC=1 \
    ENGINE_PORT=8080 \
    NODE_ENV=production

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/app/server.js"]

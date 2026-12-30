# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-bookworm-slim
ARG RUNTIME_IMAGE=ubuntu:24.04

# ── Steg 1: avhengigheter (kun ren JS – uavhengig av CPU-arkitektur) ──
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ── Steg 2: Node-binæren hentes fra det offisielle Node-imaget ──
FROM ${NODE_IMAGE} AS nodebin

# ── Steg 3: kjøremiljø med ffmpeg (amd64 og arm64) ──
FROM ${RUNTIME_IMAGE}
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ffmpeg tini ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*
COPY --from=nodebin /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# /data: adresser lagt til fra spillersiden. Eies av tjenestebrukeren slik at volumet blir skrivbart.
RUN mkdir -p /data && chown 10001:10001 /data
ENV NODE_ENV=production PORT=8080
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]

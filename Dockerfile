# syntax=docker/dockerfile:1
# steroids-ai-harness image (R10): the zero-dependency harness + Playwright
# Chromium for real browser checks + the local Laya stand-in gateway.
#
#   docker build -t steroids-ai-harness .
#   docker run --rm steroids-ai-harness /opt/steroids/harness/run.mjs --help
#   docker compose up laya-gateway

ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim

ARG PLAYWRIGHT_VERSION=1.65.2

LABEL org.opencontainers.image.title="steroids-ai-harness" \
      org.opencontainers.image.description="Done-contract harness + Playwright Chromium + Laya gateway" \
      org.opencontainers.image.source="https://github.com/Golinkup/steroids-ai-harness" \
      org.opencontainers.image.licenses="MIT"

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    HARNESS_LOCAL_GATE=1 \
    LAYA_GATEWAY_HOST=0.0.0.0 \
    LAYA_GATEWAY_PORT=8767 \
    PLAYWRIGHT_BROWSERS_PATH=/opt/playwright-browsers \
    NODE_PATH=/opt/steroids/node_modules

# git: done-contract project metadata; python3 + Pillow: image evidence and
# visual parity. Playwright's --with-deps also installs Chromium's system libs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-pil ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/steroids

# Install Playwright (browser driver only; the harness itself has no runtime
# dependencies) and its Chromium binary into a world-readable location.
COPY package.json ./
RUN npm install --no-save --no-package-lock --no-audit --no-fund --omit=optional "playwright@${PLAYWRIGHT_VERSION}" \
 && ./node_modules/.bin/playwright install --with-deps chromium \
 && npm cache clean --force \
 && chmod -R a+rX /opt/playwright-browsers

# Harness + Laya stand-in gateway + scripts/docs.
COPY . .

RUN mkdir -p /work /home/node/.steroids \
 && chown -R node:node /opt/steroids /work /home/node/.steroids

USER node
EXPOSE 8767

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.LAYA_GATEWAY_PORT||8767)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node"]
CMD ["harness/run.mjs", "--help"]

# Steroids harness runtime — zero runtime dependencies, Node 22 + git.
# No npm install: the harness imports Node builtins and repo-relative files only.
FROM node:22-bookworm-slim

ENV HARNESS_LOCAL_GATE=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .

CMD ["node", "harness/run.mjs", "--help"]

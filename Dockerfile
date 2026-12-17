# Sim Hours sandbox image: the harness front door on $PORT, linux/amd64.
# Node 24 runs the TypeScript directly (type stripping), so there is no build step.
FROM node:24-slim

# git: each product release is committed to its own repository (commit_sha in mark_build_complete).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# test/ is part of the runtime: the build gate runs those tests before a version goes live.
COPY tsconfig.json ./
COPY src ./src
COPY engine ./engine
COPY products ./products
COPY test ./test

# Working files (SQLite store, product repos, app versions) live in SIMHOURS_WORKDIR.
ENV NODE_ENV=production \
    PORT=8080 \
    SIMHOURS_WORKDIR=/work
RUN mkdir -p /work && chown node:node /work
USER node

EXPOSE 8080
CMD ["node", "src/server.ts"]

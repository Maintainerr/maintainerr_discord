# This image is published to a PUBLIC registry
# (ghcr.io/maintainerr/maintainerr_discord) on every push to main, so nothing
# secret may enter it: no ENV secrets, no copied config, no .env. DISCORD_TOKEN
# is injected at runtime by the deployment and is never baked in. Only
# package.json, yarn.lock and src are copied; .containerignore keeps .env, .env.*,
# .git and README.md out of the build context.

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /app

# node:26-alpine ships neither yarn nor corepack, unlike node:20-alpine which
# bundled yarn 1.22.22. Install the same yarn package.json already declares.
RUN npm install -g yarn@1.22.22

COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production --ignore-scripts

COPY src ./src

# Run unprivileged. At runtime this process holds a GitHub App private key and a
# Discord token, and writes persistent state, so it must not be root. The base
# image already ships an unprivileged `node` user. Ownership is set before
# VOLUME so a fresh named volume inherits it on first mount.
# Mount a named volume at /data; reports and pending jobs must survive replacement.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]

# node directly: npm adds update notices to the log and a process in between.
CMD ["node", "src/index.js"]

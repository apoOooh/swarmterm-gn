# Multi-arch index digest; Dependabot proposes newer ones (.github/dependabot.yml).
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /srv/remote
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir /data && chown node:node /data
COPY auth.mjs push.mjs relay.mjs server.mjs ./
USER node
ENTRYPOINT ["node","server.mjs"]

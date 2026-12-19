FROM node:24-bookworm-slim
WORKDIR /srv/remote
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir /data && chown node:node /data
COPY auth.mjs relay.mjs server.mjs ./
USER node
ENTRYPOINT ["node","server.mjs"]

FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
WORKDIR /srv/backend
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
COPY *.mjs ./
RUN mkdir -p /srv/.bot-state && chown node:node /srv/.bot-state
USER node
CMD ["node", "main.mjs", "qq"]

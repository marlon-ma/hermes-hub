FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node --chmod=0444 gateway.mjs viewer.html viewer.js ./
USER node
CMD ["node", "/app/gateway.mjs"]

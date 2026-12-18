FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY source ./source
COPY docker/entrypoint.sh /usr/local/bin/imperium-entrypoint

RUN npm run build \
  && chmod +x /usr/local/bin/imperium-entrypoint \
  && true

ENV NODE_ENV=production
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/imperium-entrypoint"]

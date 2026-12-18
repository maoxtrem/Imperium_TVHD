FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app/pair
COPY pair/package.json pair/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY pair .
COPY source/dist/client/reproductor /app/source/dist/client/reproductor

ENV NODE_ENV=production
EXPOSE 8788
CMD ["npm", "start"]

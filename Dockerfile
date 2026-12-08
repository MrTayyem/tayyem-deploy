# Tayyem Deploy panel: the web UI and API, plus git and the Docker CLI it uses to build apps.
FROM node:24-alpine AS build
WORKDIR /app
COPY panel/package.json panel/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY panel/ ./
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-alpine
RUN apk add --no-cache git docker-cli docker-cli-buildx tini ca-certificates
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/src/server ./src/server
COPY host/ ./host/
RUN rm -f src/server/*.test.ts
ARG VERSION=0.1.0
ENV NODE_ENV=production TDP_DATA_DIR=/data TDP_VERSION=${VERSION}
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/api/state >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server/index.ts"]

# preference-router · imazh në dy faza (F3, ADR-008)
# Faza 1 "deps": npm instalon vetëm varësitë e prodhimit (pg, ioredis). npm/yarn/corepack mbeten këtu.
FROM node:22.23.5-alpine3.24 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Faza 2: Alpine e pastër + vetëm binari i Node-it dhe dy libraritë që i duhen (libstdc++, libgcc).
# Pa npm, yarn, corepack, kompilues ose shell-scripte ndërtimi.
FROM alpine:3.24.4
RUN addgroup -S -g 10001 app && adduser -S -D -H -u 10001 -G app app
COPY --from=deps /usr/lib/libstdc++.so.6* /usr/lib/libgcc_s.so.1 /usr/lib/
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
ARG APP_VERSION=0.5.0
ENV NODE_ENV=production PORT=8082 APP_VERSION=$APP_VERSION
COPY --from=deps /app/node_modules ./node_modules
COPY package.json *.js *.sql ./
# UID numerik: Kubernetes (runAsNonRoot) mund ta verifikojë që nuk është root
USER 10001:10001
EXPOSE 8082
HEALTHCHECK --interval=3s --timeout=2s --retries=30 \
  CMD node -e "fetch('http://127.0.0.1:8082/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]

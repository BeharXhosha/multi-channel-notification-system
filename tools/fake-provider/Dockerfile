# fake-provider · ofrues i rremë për teste (nuk ka varësi npm)
FROM node:22.23.5-alpine3.24 AS node

FROM alpine:3.24.4
RUN addgroup -S -g 10001 app && adduser -S -D -H -u 10001 -G app app
COPY --from=node /usr/lib/libstdc++.so.6* /usr/lib/libgcc_s.so.1 /usr/lib/
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
ENV NODE_ENV=production PORT=8090
COPY server.js ./
USER 10001:10001
EXPOSE 8090
HEALTHCHECK --interval=3s --timeout=2s --retries=20 \
  CMD node -e "fetch('http://127.0.0.1:8090/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]

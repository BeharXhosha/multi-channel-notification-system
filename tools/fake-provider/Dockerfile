FROM node:22-alpine
WORKDIR /app
COPY server.js ./
USER node
EXPOSE 8090
HEALTHCHECK --interval=3s --timeout=2s --retries=20 \
  CMD node -e "fetch('http://127.0.0.1:8090/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]

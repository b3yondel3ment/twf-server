FROM node:20-alpine
WORKDIR /app
# server code + the userscript it serves at /twf-war-callouts.user.js
COPY server/ ./server/
COPY twf-war-callouts.user.js ./twf-war-callouts.user.js
ENV PORT=8787 DATA_DIR=/app/server/data
EXPOSE 8787
VOLUME ["/app/server/data"]
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:${PORT}/health || exit 1
CMD ["node", "server/server.js"]

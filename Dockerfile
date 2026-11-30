FROM node:20-alpine
WORKDIR /app
COPY . .
ENV DATA_DIR=/app/data
ENV USERSCRIPT_PATH=/app/twf-war-callouts.user.js
CMD ["node", "server.js"]

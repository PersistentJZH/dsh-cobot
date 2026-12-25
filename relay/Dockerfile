ARG NODE_IMAGE=node:24-alpine
FROM ${NODE_IMAGE}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.js main.js ./
ENV NODE_ENV=production COBOT_RELAY_BIND=0.0.0.0
USER node
EXPOSE 8787
CMD ["node", "main.js"]

FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY public ./public
COPY migrations ./migrations
RUN chown -R node:node /app
USER node
ENV NODE_ENV=production PORT=8787
EXPOSE 8787
CMD ["node", "src/server.ts"]

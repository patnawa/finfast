FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node server ./server
COPY --chown=node:node database ./database
COPY --chown=node:node scripts/migrate_database.js scripts/seed_database.js ./scripts/
COPY --chown=node:node src/data/catalog.json ./src/data/catalog.json
USER node
EXPOSE 3001
CMD ["sh", "-c", "node scripts/migrate_database.js && exec node server/index.js"]

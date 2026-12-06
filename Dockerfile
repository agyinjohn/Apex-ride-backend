FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm i --no-save tsx
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
COPY src/db ./src/db
USER node
EXPOSE 3000
CMD ["sh", "-c", "npx tsx src/db/migrate.ts && node dist/main.js"]

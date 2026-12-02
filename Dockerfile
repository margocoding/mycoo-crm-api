FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma/
RUN npm ci

COPY . .

RUN npx prisma generate
RUN npm run build

FROM node:22-alpine
WORKDIR /app

# Replace the base image's npm bundle with the patched release.
RUN npm install --global npm@12.2.3 && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/prisma ./prisma 
COPY --from=builder /app/prisma.config.ts ./
COPY --from=builder /app/certs ./certs

EXPOSE 8000

CMD ["sh", "-c", "npx prisma migrate deploy && npm run start:prod"]

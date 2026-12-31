FROM mwader/static-ffmpeg:7.1 AS ffmpeg

FROM node:24-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm config set registry https://registry.npmmirror.com && (npm ci || npm install)
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

FROM node:24-alpine
COPY --from=ffmpeg /ffmpeg /usr/local/bin/ffmpeg
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm config set registry https://registry.npmmirror.com && (npm ci --omit=dev || npm install --omit=dev)
COPY --from=builder /app/dist ./dist
EXPOSE 3001
CMD ["node", "dist/index.js"]

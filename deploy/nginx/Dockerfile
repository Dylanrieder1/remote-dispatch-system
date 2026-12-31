FROM node:24-alpine AS platform-builder
WORKDIR /app/platform
COPY platform/package*.json ./
RUN npm ci || npm install
COPY platform/ ./
RUN npm run build

FROM node:24-alpine AS mobile-builder
WORKDIR /app/mobile
COPY mobile/package*.json ./
RUN npm ci || npm install
COPY mobile/ ./
RUN npm run build

FROM nginx:1.27-alpine
RUN apk add --no-cache openssl gettext
COPY --from=platform-builder /app/platform/dist /usr/share/nginx/html/platform
COPY --from=mobile-builder /app/mobile/dist /usr/share/nginx/html/mobile
COPY deploy/nginx/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY deploy/nginx/entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh && chmod +x /entrypoint.sh
EXPOSE 8088 8443
ENTRYPOINT ["/entrypoint.sh"]

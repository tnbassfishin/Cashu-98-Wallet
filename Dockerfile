# Stage 1: Build Phase
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS builder

WORKDIR /app

COPY package*.json ./
COPY src-pwa/package*.json ./src-pwa/

# Deterministic dependency installation from package-lock.json
RUN npm ci && npm ci --prefix src-pwa

# Copy application source
COPY . .

# Build the PWA bundle
RUN npm run build:pwa

# Stage 2: Hardened Non-Root Runtime Phase
FROM nginxinc/nginx-unprivileged:1.27-alpine@sha256:65e3e85dbaed8ba248841d9d58a899b6197106c23cb0ff1a132b7bfe0547e4c0

# Copy hardened Nginx configuration with CSP and security headers
COPY nginx.conf /etc/nginx/conf.d/default.conf

# Copy built PWA files from builder stage
COPY --from=builder --chown=101:101 /app/dist/pwa /usr/share/nginx/html

USER 101

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1

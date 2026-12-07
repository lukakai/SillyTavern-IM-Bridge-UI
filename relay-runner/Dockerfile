ARG BASE_IMAGE=ghcr.io/sillytavern/sillytavern:latest
FROM ${BASE_IMAGE}

USER root
RUN apk add --no-cache \
    chromium \
    nss \
    freetype \
    harfbuzz \
    ca-certificates \
    ttf-freefont

WORKDIR /opt/st-im-bridge-relay
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY runner.mjs supervisor.mjs controller.mjs config.example.json ./

ENV NODE_ENV=production \
    ST_CHROME_EXECUTABLE=/usr/bin/chromium-browser \
    ST_PROFILE_DIR=/data/profile \
    ST_HEADLESS=true \
    ST_CHROME_NO_SANDBOX=true \
    ST_SUPERVISOR_HOST=0.0.0.0 \
    ST_SUPERVISOR_PORT=38712

VOLUME ["/data"]
EXPOSE 38712
ENTRYPOINT ["node", "/opt/st-im-bridge-relay/supervisor.mjs"]
CMD []

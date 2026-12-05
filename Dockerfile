ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}

ARG CODEX_VERSION=0.174.0-alpha.17
RUN apt-get update && apt-get install -y --no-install-recommends chromium ffmpeg python3 python3-pip python3-venv fonts-noto-cjk ca-certificates \
    && python3 -m venv /opt/video-python \
    && /opt/video-python/bin/pip install --no-cache-dir yt-dlp==2026.11.23 \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global @openai/codex@$CODEX_VERSION && npm cache clean --force

ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=128 BROWSER_BIN=/usr/bin/chromium FFMPEG_BIN=/usr/bin/ffmpeg PYTHON_BIN=/opt/video-python/bin/python
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node *.mjs monitor.html ./
RUN mkdir -p /app/data && chown -R node:node /app
USER node
CMD ["node", "start.mjs"]

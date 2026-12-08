ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}

ARG CODEX_VERSION=0.174.0-alpha.17
ARG APT_MIRROR=deb.debian.org
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update \
    && apt-get install -y --no-install-recommends chromium ffmpeg python3 python3-pip python3-venv fonts-noto-cjk ca-certificates tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng poppler-utils \
    && python3 -m venv /opt/video-python \
    && /opt/video-python/bin/pip install --no-cache-dir --index-url "${PIP_INDEX_URL}" yt-dlp==2026.11.23 \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global --registry="${NPM_REGISTRY}" --no-audit --no-fund @openai/codex@$CODEX_VERSION && npm cache clean --force

ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=128 BROWSER_BIN=/usr/bin/chromium FFMPEG_BIN=/usr/bin/ffmpeg PYTHON_BIN=/opt/video-python/bin/python
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --registry="${NPM_REGISTRY}" --replace-registry-host=npmjs --no-audit --no-fund && npm cache clean --force
COPY --chown=node:node *.mjs monitor.html manage.html chat.html desk.html chat.webmanifest chat-icon.svg chat-sw.js .env.example ./
RUN mkdir -p /app/data && chown node:node /app /app/data
ENV XDG_CONFIG_HOME=/tmp/qqbot-config XDG_CACHE_HOME=/tmp/qqbot-cache
USER node
CMD ["node", "start.mjs"]

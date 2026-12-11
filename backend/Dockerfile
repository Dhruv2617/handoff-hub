# The room viewer's React app (frontend/web), built to static files that
# frontend/view.py serves. Node is only needed here, not at runtime.
FROM node:22-slim AS web
WORKDIR /web
COPY frontend/web/package.json frontend/web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/web ./
RUN npm run build

FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    HH_DB_PATH=/data/relay.db \
    HH_VIEW_PORT=8788 \
    HH_RELAY_URL=https://handoff-hub-relay.fly.dev

RUN pip install --no-cache-dir uv

WORKDIR /app

# Build context is the repo root (see `fly deploy --dockerfile`/-c usage in
# fly.toml's comment below) so this can also copy frontend/, the viewer.
COPY backend/pyproject.toml backend/uv.lock ./
COPY backend/src ./src
COPY backend/entrypoint.sh ./
COPY frontend/view.py frontend/index.html frontend/room.html frontend/room-logic.js /app/frontend/
COPY --from=web /web/dist /app/frontend/web/dist

RUN uv sync --frozen --no-dev \
    && useradd --system --create-home --uid 10001 app \
    && mkdir -p /data \
    && chown -R app:app /app /data \
    && chmod +x entrypoint.sh

EXPOSE 8787
EXPOSE 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python3 -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/healthz' % os.environ.get('PORT', '8787'), timeout=3)"

CMD ["./entrypoint.sh"]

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
COPY frontend /app/frontend

RUN uv sync --frozen --no-dev \
    && mkdir -p /data \
    && chmod +x entrypoint.sh

EXPOSE 8787
EXPOSE 8788

CMD ["./entrypoint.sh"]

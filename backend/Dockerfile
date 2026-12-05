FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    HH_DB_PATH=/data/relay.db

RUN pip install --no-cache-dir uv

WORKDIR /app

# Copy only what the build needs (no .venv, tests or caches).
COPY pyproject.toml uv.lock ./
COPY src ./src

RUN uv sync --frozen --no-dev \
    && mkdir -p /data

EXPOSE 8787

CMD ["uv", "run", "handoff-hub-relay"]

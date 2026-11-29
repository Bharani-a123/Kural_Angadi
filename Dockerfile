# ── Stage 1: Build React frontend ─────────────────────────────────────────────
FROM node:20-slim AS frontend-build

WORKDIR /frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ .
RUN npm run build

# ── Stage 2: Python runtime ────────────────────────────────────────────────────
FROM python:3.12-slim AS runtime

# Create non-root user
RUN useradd --create-home --shell /bin/bash app

WORKDIR /app

# Install Python deps from pre-downloaded wheels — zero network required inside Docker
COPY backend/requirements.txt .
COPY backend/wheels/ ./wheels/
RUN pip install --no-cache-dir --no-index --find-links ./wheels -r requirements.txt \
    && rm -rf ./wheels

# Copy backend source
COPY backend/ ./backend/

# Copy built frontend
COPY --from=frontend-build /frontend/dist ./frontend/dist

# Create data directory for SQLite (future use)
RUN mkdir -p /app/data && chown -R app:app /app

USER app

EXPOSE 3000

CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "3000", "--workers", "1"]

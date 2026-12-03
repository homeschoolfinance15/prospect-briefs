# Laurence D2C Founder Briefing Agent: FastAPI + Playwright backend
#   docker build -t prospect-briefs-api backend/
#   docker run --rm -p 8000:8000 prospect-briefs-api          (add --env-file backend/.env if you have one)
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app
COPY requirements.txt .
# libatomic1: needed by Playwright's bundled Node driver on arm64 before it can install deps.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libatomic1 \
 && pip install --no-cache-dir -r requirements.txt \
 && python -m playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/*

COPY . .
# Render (and most PaaS) inject $PORT; default to 8000 locally. Low-memory defaults for 512 MB instances;
# NODE_OPTIONS caps the heap of Playwright's Node driver process.
ENV PORT=8000 \
    MAX_CONCURRENT_GENERATIONS=1 \
    BLOCK_HEAVY_RESOURCES=true \
    MAX_REQUESTS_PER_PAGE=2500 \
    NODE_OPTIONS=--max-old-space-size=128
EXPOSE 8000
CMD ["sh", "-c", "exec uvicorn main:app --host 0.0.0.0 --port ${PORT} --loop asyncio"]

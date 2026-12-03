import "server-only";

/** Where the Python backend (FastAPI + Playwright) runs, from this server's point of view. */
export function backendBase(): string {
  const raw = (process.env.BACKEND_URL || "http://127.0.0.1:8000").trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
}

/** Shared secret the backend requires when it is deployed publicly (BACKEND_TOKEN on both services). */
export function backendHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = (process.env.BACKEND_TOKEN || "").trim();
  return token ? { ...extra, "x-backend-token": token } : extra;
}

export function backendDownMessage(): string {
  return `The Python backend isn't reachable at ${backendBase()}. Start it: cd backend && .venv/bin/uvicorn main:app --port 8000 --loop asyncio`;
}

import "server-only";

/** Where the Python backend (FastAPI + Playwright) runs, from this server's point of view. */
export function backendBase(): string {
  const raw = (process.env.BACKEND_URL || "http://127.0.0.1:8000").trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
}

export function backendDownMessage(): string {
  return `The Python backend isn't reachable at ${backendBase()}. Start it: cd backend && .venv/bin/uvicorn main:app --port 8000 --loop asyncio`;
}

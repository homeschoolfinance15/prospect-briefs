import "server-only";

/**
 * Where the FastAPI collector lives, from the frontend server's point of view.
 *   BACKEND_URL       explicit URL, e.g. https://prospect-briefs-api.onrender.com
 *   BACKEND_HOSTPORT  host:port on a private network (Render Blueprint `fromService.hostport`)
 *   default           http://127.0.0.1:8000 for local development
 */
export function collectorBase(): string {
  const explicit = (process.env.BACKEND_URL || process.env.NEXT_PUBLIC_BACKEND_URL || "").trim();
  if (explicit) return withScheme(explicit);
  const hostport = (process.env.BACKEND_HOSTPORT || "").trim();
  if (hostport) return withScheme(hostport);
  return "http://127.0.0.1:8000";
}

function withScheme(url: string): string {
  const u = url.replace(/\/+$/, "");
  return /^https?:\/\//.test(u) ? u : `http://${u}`;
}

import { backendBase, backendDownMessage, backendHeaders } from "@/lib/backend";

/**
 * Same-origin proxy to the Python backend, so the browser only talks to this site. Only the calls the UI makes
 * are forwarded; generation progress (NDJSON) streams through unchanged.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A scan streams through here for about a minute (a few with the AI verdict). On Vercel this is capped by the
// plan's function limit; a request cut short shows as a dropped connection (try again, or skip the AI step).
export const maxDuration = 300;

const ROUTES: { method: string; match: RegExp; to: (m: RegExpMatchArray) => string }[] = [
  { method: "GET", match: /^health$/, to: () => "/health" },
  { method: "POST", match: /^briefs\/generate$/, to: () => "/api/briefs/generate/stream" },
  { method: "POST", match: /^briefs\/([a-z0-9-]{1,120})\/analyze$/, to: (m) => `/api/briefs/${m[1]}/analyze` },
  { method: "POST", match: /^llm\/check$/, to: () => "/api/llm/check" },
];

async function proxy(req: Request, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await ctx.params;
  const route = path.join("/");
  let target: string | null = null;
  for (const r of ROUTES) {
    const m = route.match(r.match);
    if (r.method === req.method && m) target = r.to(m);
  }
  if (!target) return Response.json({ detail: "Not found" }, { status: 404 });
  try {
    const upstream = await fetch(`${backendBase()}${target}`, {
      method: req.method,
      headers: backendHeaders({ "content-type": "application/json" }),
      body: req.method === "POST" ? await req.text() : undefined,
      cache: "no-store",
      signal: req.signal,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  } catch {
    return Response.json({ detail: backendDownMessage() }, { status: 502 });
  }
}

export { proxy as GET, proxy as POST };

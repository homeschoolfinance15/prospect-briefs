import { collectorBase } from "@/lib/collector";

/**
 * Same-origin proxy to the FastAPI collector, so the browser only ever talks to this site:
 * no CORS, no mixed content, and the collector URL is a runtime setting (not baked in at build).
 * Streams responses through unchanged (generation progress is NDJSON).
 */
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Only what the UI needs; nothing destructive is reachable from the public site.
const ALLOWED: Record<string, RegExp> = {
  GET: /^(health|api\/briefs(\/[a-z0-9-]+)?)$/,
  POST: /^(api\/briefs\/generate(\/stream)?|api\/briefs\/[a-z0-9-]+\/analyze|api\/llm\/check)$/,
};

async function proxy(req: Request, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await ctx.params;
  const route = path.join("/");
  if (!ALLOWED[req.method]?.test(route)) {
    return Response.json({ detail: "Not found" }, { status: 404 });
  }
  const base = collectorBase();
  const search = new URL(req.url).search;
  try {
    const upstream = await fetch(`${base}/${route}${search}`, {
      method: req.method,
      headers: { "content-type": req.headers.get("content-type") ?? "application/json" },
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
    return Response.json(
      { detail: `The collector isn't reachable (${base}). It may be starting up; try again in a minute.` },
      { status: 502 },
    );
  }
}

export { proxy as GET, proxy as POST };

import { errorText, maybeAnalyze, readJson } from "@/lib/api";
import { chooseSlug, storageSource, upsertBrief, withSavedAdActivity } from "@/lib/briefs";
import { collectRawSignals } from "@/lib/collect/pipeline";
import { normalizeDomain } from "@/lib/collect/util";
import type { LlmOverride } from "@/lib/analyze";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Scan + optional AI brief + save. Streams NDJSON: {type:"step"}* then {type:"result"} or {type:"error"}. */
export async function POST(req: Request): Promise<Response> {
  const started = Date.now();
  const body = await readJson(req, 50_000);
  let host: string;
  try {
    host = normalizeDomain(String(body?.domain ?? ""));
  } catch (e) {
    return Response.json({ detail: errorText(e) }, { status: 422 });
  }
  const brand = String(body?.brand_name ?? "").trim().slice(0, 120) || null;
  const llm = (body?.llm ?? null) as LlmOverride | null;
  const runAnalysis = body?.run_analysis !== false;

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (o: unknown) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(o)}\n`));
        } catch {
          /* client went away */
        }
      };
      const ping = setInterval(() => send({ type: "ping" }), 10_000);
      try {
        const raw = await withSavedAdActivity(
          await collectRawSignals(brand, host, (step, status, message) => send({ type: "step", step, status, message })),
        );
        if (runAnalysis) send({ type: "step", step: "analysis", status: "running", message: "Writing the AI verdict" });
        const analysis = await maybeAnalyze(raw, llm, runAnalysis, 57_000 - (Date.now() - started));
        send({
          type: "step",
          step: "analysis",
          status: analysis.status === "done" ? "done" : analysis.status === "failed" ? "failed" : "skipped",
          message:
            analysis.status === "done"
              ? `Fit ${analysis.brief.laurence_fit_score}/10 (${analysis.model})`
              : analysis.status === "failed"
                ? analysis.error
                : analysis.status === "skipped_no_key"
                  ? "No AI key: saved the collected data only"
                  : "Skipped",
        });
        send({ type: "step", step: "save", status: "running", message: "Saving" });
        const slug = await chooseSlug(raw.brand_name, raw.input_domain);
        const record = await upsertBrief({
          slug,
          brand_name: raw.brand_name,
          domain: raw.input_domain,
          raw_signals: raw,
          brief_data: analysis.status === "done" ? analysis.brief : {},
          collection_mode: "http_scan",
        });
        send({ type: "step", step: "save", status: "done", message: `Saved as /brief/${slug}` });
        const { brief: _omit, ...analysisOut } = analysis as typeof analysis & { brief?: unknown };
        send({ type: "result", record: { slug: record.slug }, analysis: analysisOut, storage: storageSource() });
      } catch (e) {
        send({ type: "error", message: errorText(e) });
      } finally {
        clearInterval(ping);
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" },
  });
}

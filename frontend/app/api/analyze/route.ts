import { resolveLlmConfig, type LlmOverride } from "@/lib/analyze";
import { json, maybeAnalyze, readJson } from "@/lib/api";
import type { RawSignals } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** AI verdict for unsaved signals (batch mode). Nothing is stored. */
export async function POST(req: Request): Promise<Response> {
  const body = await readJson(req, 1_500_000);
  const raw = body?.raw as RawSignals | undefined;
  const llm = (body?.llm ?? null) as LlmOverride | null;
  if (!raw || raw.collector !== "http-v1" || !raw.catalog || !raw.storefront) return json({ detail: "Expected scan signals from /api/scan." }, 422);
  if (!resolveLlmConfig(llm)) return json({ detail: "No AI key supplied and none configured on the server." }, 400);
  const analysis = await maybeAnalyze(raw, llm, true, 55_000);
  if (analysis.status !== "done") return json({ detail: analysis.error ?? "AI step did not run" }, 502);
  return json({ brief: analysis.brief });
}

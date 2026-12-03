import { resolveLlmConfig, type LlmOverride } from "@/lib/analyze";
import { json, maybeAnalyze, readJson } from "@/lib/api";
import { getBrief, updateBriefData } from "@/lib/briefs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** (Re)write the AI verdict for a saved brief from its stored signals. */
export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await ctx.params;
  const body = await readJson(req, 20_000);
  const llm = (body?.llm ?? null) as LlmOverride | null;
  if (!resolveLlmConfig(llm)) return json({ detail: "No AI key supplied (add one in settings) and none configured on the server." }, 400);
  const { record, error } = await getBrief(slug);
  if (!record) return json({ detail: error ?? `No brief named '${slug}'` }, error ? 503 : 404);
  const analysis = await maybeAnalyze(record.raw_signals, llm, true, 55_000);
  if (analysis.status !== "done") return json({ detail: analysis.error ?? "AI step did not run" }, 502);
  const updated = await updateBriefData(slug, analysis.brief);
  return json({ record: { slug: updated?.slug ?? slug }, analysis: { status: "done", model: analysis.model } });
}

import { AnalysisError, listModels, resolveLlmConfig, type LlmOverride } from "@/lib/analyze";
import { json, readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Validate an AI key and list chat models for the settings dialog. */
export async function POST(req: Request): Promise<Response> {
  const body = await readJson(req, 10_000);
  const cfg = resolveLlmConfig((body?.llm ?? null) as LlmOverride | null);
  if (!cfg) return json({ ok: false, error: "No API key supplied." }, 400);
  try {
    const models = await listModels(cfg);
    return json({ ok: true, model: cfg.model, model_available: models.length ? models.includes(cfg.model) : null, models: models.slice(0, 80) });
  } catch (e) {
    return json({ ok: false, error: e instanceof AnalysisError ? e.message : String(e), model: cfg.model, models: [] });
  }
}

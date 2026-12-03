import "server-only";

import { AnalysisError, generateBrief, resolveLlmConfig, type LlmOverride } from "./analyze";
import type { FounderBrief, RawSignals } from "./types";

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function readJson(req: Request, maxBytes = 2_000_000): Promise<Record<string, unknown> | null> {
  const text = await req.text().catch(() => "");
  if (!text || text.length > maxBytes) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

export type AnalysisResult =
  | { status: "done"; error: null; model: string; brief: FounderBrief }
  | { status: "skipped" | "skipped_no_key"; error: null }
  | { status: "failed"; error: string; model: string };

/** Run the AI step if a key is available. Never throws. */
export async function maybeAnalyze(raw: RawSignals, llm: LlmOverride | null | undefined, run: boolean, budgetMs: number): Promise<AnalysisResult> {
  if (!run) return { status: "skipped", error: null };
  const cfg = resolveLlmConfig(llm);
  if (!cfg) return { status: "skipped_no_key", error: null };
  try {
    const brief = await generateBrief(raw, cfg, Math.max(15_000, budgetMs));
    return { status: "done", error: null, model: cfg.model, brief };
  } catch (e) {
    return { status: "failed", error: e instanceof AnalysisError ? e.message : `Unexpected AI error: ${errorText(e)}`, model: cfg.model };
  }
}

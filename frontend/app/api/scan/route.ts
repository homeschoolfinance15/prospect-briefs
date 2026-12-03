import { errorText, json, readJson } from "@/lib/api";
import { withSavedAdActivity } from "@/lib/briefs";
import { collectRawSignals } from "@/lib/collect/pipeline";
import { normalizeDomain } from "@/lib/collect/util";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Scan one site and return the signals without saving (used by batch mode). */
export async function POST(req: Request): Promise<Response> {
  const body = await readJson(req, 10_000);
  let host: string;
  try {
    host = normalizeDomain(String(body?.domain ?? ""));
  } catch (e) {
    return json({ detail: errorText(e) }, 422);
  }
  try {
    const raw = await withSavedAdActivity(await collectRawSignals(String(body?.brand_name ?? "").trim().slice(0, 120) || null, host));
    return json({ raw });
  } catch (e) {
    return json({ detail: errorText(e) }, 500);
  }
}

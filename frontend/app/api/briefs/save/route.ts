import { parseBrief } from "@/lib/analyze";
import { errorText, json, readJson } from "@/lib/api";
import { chooseSlug, upsertBrief } from "@/lib/briefs";
import { normalizeDomain } from "@/lib/collect/util";
import type { FounderBrief, RawSignals } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_ITEMS = 25;
const MAX_ITEM_BYTES = 600_000;

/** Save scanned results from batch mode. Each item must be signals produced by /api/scan. */
export async function POST(req: Request): Promise<Response> {
  const body = await readJson(req, MAX_ITEMS * MAX_ITEM_BYTES);
  const items = Array.isArray(body?.items) ? (body.items as Record<string, unknown>[]).slice(0, MAX_ITEMS) : null;
  if (!items?.length) return json({ detail: "Nothing to save." }, 422);
  const saved: { slug: string; brand_name: string; domain: string }[] = [];
  const failed: { domain: string; error: string }[] = [];
  for (const item of items) {
    const raw = item.raw_signals as RawSignals | undefined;
    const domain = String(raw?.input_domain ?? "");
    try {
      if (!raw || raw.collector !== "http-v1" || !raw.catalog || !raw.storefront) throw new Error("not scan signals");
      if (JSON.stringify(raw).length > MAX_ITEM_BYTES) throw new Error("signals too large");
      const host = normalizeDomain(domain);
      const brand = String(raw.brand_name ?? "").trim().slice(0, 120) || host;
      let brief: FounderBrief | Record<string, never> = {};
      if (item.brief_data && typeof item.brief_data === "object") {
        const b = item.brief_data as FounderBrief;
        brief = { ...parseBrief(JSON.stringify(b)), _meta: b._meta };
      }
      const slug = await chooseSlug(brand, host);
      await upsertBrief({ slug, brand_name: brand, domain: host, raw_signals: { ...raw, brand_name: brand }, brief_data: brief, collection_mode: "http_scan" });
      saved.push({ slug, brand_name: brand, domain: host });
    } catch (e) {
      failed.push({ domain, error: errorText(e) });
    }
  }
  return json({ saved, failed });
}

import "server-only";

import type { RowDataPacket } from "mysql2/promise";
import { collectorBase } from "./collector";
import { getPool, parseJsonish, query } from "./mysql";
import type { BriefRecord, BriefSummary } from "./types";

/**
 * Read path for saved briefs:
 *   1. MYSQL_URL set   -> direct MySQL reads (works standalone on Vercel, no Python server needed)
 *   2. backend URL set -> FastAPI /api/briefs (local dev with the backend's JSON store)
 *   3. neither         -> empty list with an explanatory source
 */
export type DataSource = "mysql" | "backend" | "none";

export interface ListResult {
  briefs: BriefSummary[];
  source: DataSource;
  error?: string;
}

export interface GetResult {
  record: BriefRecord | null;
  source: DataSource;
  error?: string;
}

const SUMMARY_SQL = `
  SELECT slug, brand_name, domain, collection_mode, created_at, updated_at,
    JSON_EXTRACT(brief_data, '$.laurence_fit_score') AS fit_score,
    JSON_UNQUOTE(JSON_EXTRACT(brief_data, '$.martech_maturity_stage')) AS maturity_stage,
    JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.storefront.platform')) AS platform,
    JSON_EXTRACT(raw_signals, '$.catalog.sku_count') AS sku_count,
    JSON_EXTRACT(raw_signals, '$.catalog.sku_count_estimate') AS sku_count_estimate,
    JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.catalog.catalog_method')) AS catalog_method,
    JSON_LENGTH(raw_signals, '$.storefront.vendors') AS vendor_count,
    JSON_EXTRACT(raw_signals, '$.derived.attribution_stack') AS attribution_stack
  FROM briefs ORDER BY updated_at DESC, id DESC LIMIT 200`;

function backendBase(): string {
  return collectorBase();
}

function iso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString().replace(/\.\d{3}Z$/, "Z");
  return v ? String(v) : null;
}

function str(v: unknown): string | null {
  return v === null || v === undefined || v === "null" ? null : String(v);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function listBriefs(): Promise<ListResult> {
  if (getPool()) {
    try {
      const rows = await query<RowDataPacket>(SUMMARY_SQL);
      return {
        source: "mysql",
        briefs: rows.map((r) => {
          const fit = parseJsonish<number>(r.fit_score);
          return {
            slug: r.slug,
            brand_name: r.brand_name,
            domain: r.domain,
            collection_mode: r.collection_mode,
            created_at: iso(r.created_at),
            updated_at: iso(r.updated_at),
            fit_score: typeof fit === "number" ? fit : null,
            maturity_stage: str(r.maturity_stage),
            platform: str(r.platform),
            sku_count: parseJsonish<number>(r.sku_count),
            sku_count_estimate: parseJsonish<number>(r.sku_count_estimate),
            catalog_method: str(r.catalog_method),
            vendor_count: parseJsonish<number>(r.vendor_count),
            attribution_stack: parseJsonish<string[]>(r.attribution_stack) ?? [],
            has_brief: typeof fit === "number",
          };
        }),
      };
    } catch (e) {
      return { source: "mysql", briefs: [], error: `MySQL read failed: ${errMsg(e)}` };
    }
  }
  const base = backendBase();
  if (base) {
    try {
      const res = await fetch(`${base}/api/briefs`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { briefs: BriefSummary[] };
      return { source: "backend", briefs: data.briefs ?? [] };
    } catch (e) {
      return { source: "backend", briefs: [], error: `Backend unreachable at ${base} (${errMsg(e)})` };
    }
  }
  return { source: "none", briefs: [] };
}

export async function getBrief(slug: string): Promise<GetResult> {
  if (getPool()) {
    try {
      const rows = await query<RowDataPacket>(
        `SELECT slug, brand_name, domain, raw_signals, brief_data, collection_mode, created_at, updated_at
         FROM briefs WHERE slug = ? LIMIT 1`,
        [slug],
      );
      const r = rows[0];
      if (!r) return { source: "mysql", record: null };
      return {
        source: "mysql",
        record: {
          slug: r.slug,
          brand_name: r.brand_name,
          domain: r.domain,
          raw_signals: parseJsonish(r.raw_signals) as BriefRecord["raw_signals"],
          brief_data: (parseJsonish(r.brief_data) ?? {}) as BriefRecord["brief_data"],
          collection_mode: r.collection_mode,
          created_at: iso(r.created_at),
          updated_at: iso(r.updated_at),
        },
      };
    } catch (e) {
      return { source: "mysql", record: null, error: `MySQL read failed: ${errMsg(e)}` };
    }
  }
  const base = backendBase();
  if (base) {
    try {
      const res = await fetch(`${base}/api/briefs/${encodeURIComponent(slug)}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 404) return { source: "backend", record: null };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { source: "backend", record: (await res.json()) as BriefRecord };
    } catch (e) {
      return { source: "backend", record: null, error: `Backend unreachable at ${base} (${errMsg(e)})` };
    }
  }
  return { source: "none", record: null };
}

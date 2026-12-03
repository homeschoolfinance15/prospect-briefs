import "server-only";

import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RowDataPacket } from "mysql2/promise";
import { registrableDomain } from "./collect/util";
import { getPool, parseJsonish, query } from "./mysql";
import type { AdActivity, BriefRecord, BriefSummary, FounderBrief, RawSignals } from "./types";

/**
 * Brief storage:
 *   MYSQL_URL set      -> MySQL / TiDB (table created on first use)
 *   local development  -> JSON files in .data/briefs (or BRIEFS_DIR)
 *   Vercel, no DB      -> JSON files in /tmp/briefs: temporary, lost when the function instance recycles
 */
export type DataSource = "mysql" | "local_json" | "ephemeral_json";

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

const DDL = `
CREATE TABLE IF NOT EXISTS briefs (
  id               INT AUTO_INCREMENT PRIMARY KEY,
  slug             VARCHAR(120) NOT NULL UNIQUE,
  brand_name       VARCHAR(255) NOT NULL,
  domain           VARCHAR(255) NOT NULL,
  raw_signals      JSON NOT NULL,
  brief_data       JSON NOT NULL,
  collection_mode  VARCHAR(50)  NOT NULL DEFAULT 'local_full',
  created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)`;

const SUMMARY_SQL = `
  SELECT slug, brand_name, domain, collection_mode, created_at, updated_at,
    JSON_EXTRACT(brief_data, '$.laurence_fit_score') AS fit_score,
    JSON_UNQUOTE(JSON_EXTRACT(brief_data, '$.martech_maturity_stage')) AS maturity_stage,
    JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.storefront.platform')) AS platform,
    JSON_EXTRACT(raw_signals, '$.catalog.sku_count') AS sku_count,
    JSON_EXTRACT(raw_signals, '$.catalog.sku_count_estimate') AS sku_count_estimate,
    JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.catalog.catalog_method')) AS catalog_method,
    JSON_LENGTH(raw_signals, '$.storefront.vendors') AS vendor_count,
    JSON_EXTRACT(raw_signals, '$.derived.attribution_stack') AS attribution_stack,
    JSON_EXTRACT(raw_signals, '$.ad_channels[*].channel') AS ad_channels,
    JSON_EXTRACT(raw_signals, '$.amazon.signal_count') AS amazon_signal_count,
    JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.collector')) AS collector,
    JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.ad_activity.meta.outcome')) AS meta_outcome,
    JSON_EXTRACT(raw_signals, '$.ad_activity.meta.active_ads_reported') AS meta_reported,
    JSON_EXTRACT(raw_signals, '$.ad_activity.meta.cards_parsed') AS meta_parsed,
    JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.ad_activity.google.status')) AS google_status,
    JSON_UNQUOTE(JSON_EXTRACT(raw_signals, '$.ad_activity.google.ad_count_text')) AS google_text,
    JSON_EXTRACT(raw_signals, '$.ad_activity.google.ad_count_max') AS google_max
  FROM briefs ORDER BY updated_at DESC, id DESC LIMIT 200`;

export function storageSource(): DataSource {
  if (getPool()) return "mysql";
  return process.env.VERCEL && !process.env.BRIEFS_DIR ? "ephemeral_json" : "local_json";
}

function localDir(): string {
  if (process.env.BRIEFS_DIR) return process.env.BRIEFS_DIR;
  return process.env.VERCEL ? "/tmp/briefs" : path.join(process.cwd(), ".data", "briefs");
}

let tableReady: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  tableReady ??= query(DDL).then(
    () => undefined,
    (e) => {
      tableReady = null;
      throw e;
    },
  );
  return tableReady;
}

export function slugify(text: string, max = 80): string {
  return (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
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

function metaSummary(outcome: string | null | undefined, reported: number | null | undefined, parsed: number | null | undefined): number | null {
  if (outcome === "page_no_active_ads") return 0;
  if (outcome === "page_found" || outcome === "advertiser_cards_only") return reported ?? parsed ?? null;
  return null;
}

function googleSummary(status: string | null | undefined, text: string | null | undefined, max: number | null | undefined): string | null {
  if (status !== "ok") return null;
  return text || `${max ?? 0} ads`;
}

export function summarize(r: BriefRecord): BriefSummary {
  const raw = (r.raw_signals ?? {}) as Partial<RawSignals>;
  const brief = (r.brief_data ?? {}) as Partial<FounderBrief>;
  const fit = typeof brief.laurence_fit_score === "number" ? brief.laurence_fit_score : null;
  return {
    slug: r.slug,
    brand_name: r.brand_name,
    domain: r.domain,
    collection_mode: r.collection_mode,
    created_at: r.created_at,
    updated_at: r.updated_at,
    fit_score: fit,
    maturity_stage: brief.martech_maturity_stage ?? null,
    platform: raw.storefront?.platform ?? null,
    sku_count: raw.catalog?.sku_count ?? null,
    sku_count_estimate: raw.catalog?.sku_count_estimate ?? null,
    catalog_method: raw.catalog?.catalog_method ?? null,
    vendor_count: Array.isArray(raw.storefront?.vendors) ? raw.storefront.vendors.length : null,
    attribution_stack: raw.derived?.attribution_stack ?? [],
    ad_channels: (raw.ad_channels ?? []).map((c) => c.channel),
    amazon_signal_count: raw.amazon?.signal_count ?? null,
    collector: raw.collector ?? null,
    meta_active_ads: metaSummary(raw.ad_activity?.meta.outcome, raw.ad_activity?.meta.active_ads_reported, raw.ad_activity?.meta.cards_parsed),
    meta_outcome: raw.ad_activity?.meta.outcome ?? null,
    google_ads: googleSummary(raw.ad_activity?.google.status, raw.ad_activity?.google.ad_count_text, raw.ad_activity?.google.ad_count_max),
    has_brief: fit !== null,
  };
}

// --------------------------------------------------------------------------- //
// Reads
// --------------------------------------------------------------------------- //
export async function listBriefs(): Promise<ListResult> {
  const source = storageSource();
  if (source === "mysql") {
    try {
      await ensureTable();
      const rows = await query<RowDataPacket>(SUMMARY_SQL);
      return {
        source,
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
            ad_channels: parseJsonish<string[]>(r.ad_channels) ?? [],
            amazon_signal_count: parseJsonish<number>(r.amazon_signal_count),
            collector: str(r.collector),
            meta_active_ads: metaSummary(str(r.meta_outcome), parseJsonish<number>(r.meta_reported), parseJsonish<number>(r.meta_parsed)),
            meta_outcome: str(r.meta_outcome),
            google_ads: googleSummary(str(r.google_status), str(r.google_text), parseJsonish<number>(r.google_max)),
            has_brief: typeof fit === "number",
          };
        }),
      };
    } catch (e) {
      return { source, briefs: [], error: `MySQL read failed: ${errMsg(e)}` };
    }
  }
  try {
    const dir = localDir();
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json"));
    const records: BriefRecord[] = [];
    for (const f of files) {
      try {
        records.push(JSON.parse(await readFile(path.join(dir, f), "utf8")));
      } catch {
        /* skip unreadable file */
      }
    }
    records.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
    return { source, briefs: records.slice(0, 200).map(summarize) };
  } catch (e) {
    return { source, briefs: [], error: `Local store read failed: ${errMsg(e)}` };
  }
}

/**
 * Ad activity from the most recent saved deep scan of the same site. The HTTP scan can't read ad libraries,
 * so batch rows and regenerated briefs carry this over, labeled with where and when it was collected.
 */
export async function savedAdActivity(host: string): Promise<{ ad_activity: AdActivity; from: { slug: string; collected_at: string } } | null> {
  const want = registrableDomain(host);
  const { briefs } = await listBriefs();
  let best: { ad_activity: AdActivity; from: { slug: string; collected_at: string } } | null = null;
  for (const b of briefs.filter((x) => registrableDomain(x.domain) === want).slice(0, 5)) {
    const { record } = await getBrief(b.slug);
    const raw = record?.raw_signals;
    const a = raw?.ad_activity;
    if (!record || !raw || !a?.collected_at) continue;
    if (best && best.ad_activity.collected_at >= a.collected_at) continue;
    best = { ad_activity: a, from: raw.ad_activity_from ?? { slug: record.slug, collected_at: a.collected_at } };
  }
  return best;
}

/** Copy saved deep-scan ad activity onto fresh HTTP-scan signals (no-op when there is none). */
export async function withSavedAdActivity(raw: RawSignals): Promise<RawSignals> {
  if (raw.ad_activity) return raw;
  const saved = await savedAdActivity(raw.input_domain).catch(() => null);
  return saved ? { ...raw, ad_activity: saved.ad_activity, ad_activity_from: saved.from } : raw;
}

export async function getBrief(slug: string): Promise<GetResult> {
  const source = storageSource();
  const safe = slugify(slug, 120);
  if (!safe) return { source, record: null };
  if (source === "mysql") {
    try {
      await ensureTable();
      const rows = await query<RowDataPacket>(
        `SELECT slug, brand_name, domain, raw_signals, brief_data, collection_mode, created_at, updated_at
         FROM briefs WHERE slug = ? LIMIT 1`,
        [safe],
      );
      const r = rows[0];
      if (!r) return { source, record: null };
      return {
        source,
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
      return { source, record: null, error: `MySQL read failed: ${errMsg(e)}` };
    }
  }
  try {
    const text = await readFile(path.join(localDir(), `${safe}.json`), "utf8");
    return { source, record: JSON.parse(text) };
  } catch {
    return { source, record: null };
  }
}

// --------------------------------------------------------------------------- //
// Writes
// --------------------------------------------------------------------------- //
export interface NewRecord {
  slug: string;
  brand_name: string;
  domain: string;
  raw_signals: RawSignals;
  brief_data: FounderBrief | Record<string, never>;
  collection_mode: string;
}

export async function upsertBrief(rec: NewRecord): Promise<BriefRecord> {
  if (storageSource() === "mysql") {
    await ensureTable();
    await query(
      `INSERT INTO briefs (slug, brand_name, domain, raw_signals, brief_data, collection_mode)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE brand_name = VALUES(brand_name), domain = VALUES(domain),
         raw_signals = VALUES(raw_signals), brief_data = VALUES(brief_data),
         collection_mode = VALUES(collection_mode), updated_at = CURRENT_TIMESTAMP`,
      [
        rec.slug,
        rec.brand_name.slice(0, 255),
        rec.domain.slice(0, 255),
        JSON.stringify(rec.raw_signals),
        JSON.stringify(rec.brief_data ?? {}),
        rec.collection_mode,
      ],
    );
    return (await getBrief(rec.slug)).record ?? { ...rec, created_at: null, updated_at: null };
  }
  const dir = localDir();
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${slugify(rec.slug, 120)}.json`);
  const existing = (await getBrief(rec.slug)).record;
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const out: BriefRecord = {
    slug: rec.slug,
    brand_name: rec.brand_name,
    domain: rec.domain,
    raw_signals: rec.raw_signals,
    brief_data: rec.brief_data ?? {},
    collection_mode: rec.collection_mode,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
  await writeFile(`${file}.tmp`, JSON.stringify(out));
  await rename(`${file}.tmp`, file);
  return out;
}

export async function updateBriefData(slug: string, brief: FounderBrief): Promise<BriefRecord | null> {
  const { record } = await getBrief(slug);
  if (!record) return null;
  return upsertBrief({ ...record, brief_data: brief });
}

/** Brand-based slug; the same brand on a different site gets its own slug instead of overwriting. */
export async function chooseSlug(brand: string, host: string): Promise<string> {
  const base = slugify(brand) || slugify(registrableDomain(host));
  const { record } = await getBrief(base);
  if (record && registrableDomain(record.domain) !== registrableDomain(host)) return slugify(`${base}-${registrableDomain(host)}`);
  return base;
}

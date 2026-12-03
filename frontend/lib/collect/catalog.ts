import "server-only";

import * as cheerio from "cheerio";
import type { CatalogSignals } from "@/lib/types";
import { fetchPage, looksLikeChallenge, median, pool, round } from "./util";

export const TIER1 = "Tier 1: Shopify products.json";
export const TIER2 = "Tier 2: Sitemap + JSON-LD";

const PAGE_SIZE = 250;
const MAX_PRODUCT_PAGES = 4;
const MAX_SITEMAP_DOCS = 6;
const MAX_JSONLD_PAGES = 8;
const SUBSCRIPTION_KEYWORDS = ["subscribe", "subscription", "refill", "monthly"];
const BUNDLE_RE = /\b(bundle|variety|sampler|multi-?pack|\d+\s?-?\s?(?:pack|pk|ct|count)|pack of \d+|starter kit|set of \d+)\b/i;
const NON_MERCH_RE =
  /gift ?card|e-?gift|shipping protection|package protection|\broute\b|insurance|warranty|donation|\bsample\b|free gift|\bgwp\b|\btip\b/i;
const PRODUCT_URL_RE = /\/products?(?:\/|-)|\/shop\/[^/?#]+|\/p\/[^/?#]+|\/items?\/[^/?#]+/i;
const JSON_ACCEPT = "application/json,text/plain;q=0.9,*/*;q=0.8";
const XML_ACCEPT = "application/xml,text/xml;q=0.9,*/*;q=0.8";

type Product = {
  title?: string;
  handle?: string;
  product_type?: string;
  tags?: string[] | string;
  created_at?: string;
  variants?: { price?: string | number; compare_at_price?: string | number | null; available?: boolean }[];
};

export function emptyCatalog(host: string): CatalogSignals {
  return {
    status: "unavailable",
    catalog_method: null,
    input_domain: host,
    resolved_domain: host,
    redirect_chain: [],
    currency: null,
    sku_count: null,
    sku_count_estimate: null,
    sku_count_capped: false,
    variant_count: null,
    shop_published_products_count: null,
    price_min: null,
    price_median: null,
    price_max: null,
    price_basis: null,
    price_sample_size: 0,
    pct_variants_on_sale: null,
    median_discount_pct: null,
    categories: [],
    subscription_signals: [],
    bundle_or_multipack_count: null,
    sample_product_urls: [],
    sample_product_titles: [],
    new_skus_last_90d: null,
    new_skus_prev_90d: null,
    newest_product_created_at: null,
    oldest_product_created_at: null,
    page_text_excerpt: null,
    sitemaps_fetched: [],
    jsonld_products_parsed: null,
    notes: [],
    data_gaps: [],
    duration_s: null,
  };
}

/** Catalog waterfall over plain HTTP: products.json, then sitemap + JSON-LD. Never throws. */
export async function collectCatalog(host: string): Promise<CatalogSignals> {
  const t0 = Date.now();
  const sig = emptyCatalog(host);
  try {
    const t1 = await tier1(sig, host);
    if (t1 !== "ok") await tier2(sig, host);
  } catch (e) {
    sig.data_gaps.push(`catalog: unexpected error (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!sig.catalog_method) {
    sig.status = "unavailable";
    sig.data_gaps.push("catalog: no catalog source readable over HTTP");
  }
  sig.duration_s = round((Date.now() - t0) / 1000);
  return sig;
}

// --------------------------------------------------------------------------- //
// Tier 1
// --------------------------------------------------------------------------- //
async function tier1(sig: CatalogSignals, host: string): Promise<"ok" | "blocked" | "failed"> {
  const products: Product[] = [];
  let capped = false;
  for (let page = 1; page <= MAX_PRODUCT_PAGES; page++) {
    const url = `https://${host}/products.json?limit=${PAGE_SIZE}${page > 1 ? `&page=${page}` : ""}`;
    const res = await fetchPage(url, { accept: JSON_ACCEPT, timeoutMs: 8000, retries: 1 });
    let batch: Product[] | null = null;
    let err = res.error ?? `HTTP ${res.status}`;
    if (res.ok) {
      try {
        const data = JSON.parse(res.text);
        if (Array.isArray(data?.products)) batch = data.products;
        else err = "JSON without a products array";
      } catch {
        err = looksLikeChallenge(res.text) ? "bot-challenge page" : "non-JSON response";
      }
    }
    if (!batch) {
      if (page === 1) {
        sig.data_gaps.push(`catalog: products.json not readable (${err})`);
        const blocked = res.status === 403 || res.status === 429 || res.status === 503 || err.includes("challenge");
        return blocked ? "blocked" : "failed";
      }
      capped = true;
      break;
    }
    products.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    if (page === MAX_PRODUCT_PAGES) capped = true;
  }
  if (!products.length) {
    sig.data_gaps.push("catalog: products.json returned 0 products");
    return "failed";
  }
  let meta: Record<string, unknown> | null = null;
  const m = await fetchPage(`https://${host}/meta.json`, { accept: JSON_ACCEPT, timeoutMs: 5000, retries: 0 });
  if (m.ok) {
    try {
      meta = JSON.parse(m.text);
    } catch {
      meta = null;
    }
  }
  applyProducts(sig, products, host, capped, meta);
  return "ok";
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parsePrice(String(v));
  return Number.isFinite(n as number) ? (n as number) : null;
}

function applyProducts(sig: CatalogSignals, products: Product[], host: string, capped: boolean, meta: Record<string, unknown> | null) {
  sig.catalog_method = TIER1;
  sig.status = "ok";
  sig.sku_count = products.length;
  sig.sku_count_capped = capped;
  sig.price_basis = "variant prices from products.json (excluding $0 and non-merch items)";
  const merch = products.filter((p) => !NON_MERCH_RE.test(`${p.title ?? ""} ${p.product_type ?? ""}`));
  const excluded = products.length - merch.length;
  if (excluded) sig.notes.push(`Excluded ${excluded} non-merchandise listing(s) (gift cards, shipping protection, samples) from price stats.`);

  const prices: number[] = [];
  const discounts: number[] = [];
  let variants = 0;
  for (const p of merch) {
    for (const v of p.variants ?? []) {
      variants++;
      const price = num(v.price);
      if (!price || price <= 0) continue;
      prices.push(price);
      const cap = num(v.compare_at_price);
      if (cap && cap > price) discounts.push(((cap - price) / cap) * 100);
    }
  }
  sig.variant_count = variants;
  setPrices(sig, prices);
  if (prices.length) {
    sig.pct_variants_on_sale = round((discounts.length / prices.length) * 100, 1);
    sig.median_discount_pct = discounts.length ? round(median(discounts), 1) : 0;
  }
  const types = new Map<string, number>();
  for (const p of products) {
    const t = (p.product_type ?? "").trim() || "(no product_type)";
    types.set(t, (types.get(t) ?? 0) + 1);
  }
  sig.categories = [...types.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([name, count]) => ({ name, count }));

  const titleHits: string[] = [];
  const tagCounts = new Map<string, number>();
  for (const p of products) {
    const title = p.title ?? "";
    const kw = SUBSCRIPTION_KEYWORDS.find((k) => title.toLowerCase().includes(k));
    if (kw) titleHits.push(`title contains '${kw}': ${title}`);
    const tags = Array.isArray(p.tags) ? p.tags : String(p.tags ?? "").split(",");
    for (const tag of tags.map((x) => String(x).trim()).filter(Boolean)) {
      if (SUBSCRIPTION_KEYWORDS.some((k) => tag.toLowerCase().includes(k))) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  sig.subscription_signals = [
    ...titleHits.slice(0, 6),
    ...[...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t, n]) => `tag '${t}' on ${n} product(s)`),
  ];
  sig.bundle_or_multipack_count = merch.filter((p) => BUNDLE_RE.test(p.title ?? "")).length;
  const hero = merch.filter((p) => (p.variants ?? []).some((v) => (num(v.price) ?? 0) > 0 && v.available !== false));
  const pick = hero.length ? hero : merch.length ? merch : products;
  sig.sample_product_urls = pick.filter((p) => p.handle).slice(0, 3).map((p) => `https://${host}/products/${p.handle}`);
  sig.sample_product_titles = pick.slice(0, 10).map((p) => decodeEntities(p.title ?? ""));

  const now = Date.now();
  const created = products.map((p) => Date.parse(p.created_at ?? "")).filter((t) => Number.isFinite(t));
  if (created.length) {
    const d90 = now - 90 * 86400_000;
    const d180 = now - 180 * 86400_000;
    sig.new_skus_last_90d = created.filter((t) => t >= d90).length;
    sig.new_skus_prev_90d = created.filter((t) => t >= d180 && t < d90).length;
    sig.newest_product_created_at = new Date(Math.max(...created)).toISOString().slice(0, 10);
    sig.oldest_product_created_at = new Date(Math.min(...created)).toISOString().slice(0, 10);
  } else {
    sig.data_gaps.push("catalog: product created_at timestamps not available; launch pace unknown");
  }
  if (meta) {
    if (typeof meta.currency === "string") sig.currency = meta.currency;
    const count = meta.published_products_count;
    if (typeof count === "number") {
      sig.shop_published_products_count = count;
      if (capped && count > products.length) {
        sig.notes.push(`products.json pagination stopped at ${products.length}; /meta.json reports ${count} published products.`);
      }
    }
    if (typeof meta.myshopify_domain === "string") sig.notes.push(`Shopify store handle: ${meta.myshopify_domain} (from /meta.json).`);
  }
  if (!sig.currency) sig.data_gaps.push("catalog: store currency not exposed by the catalog");
}

// --------------------------------------------------------------------------- //
// Tier 2: sitemap + JSON-LD
// --------------------------------------------------------------------------- //
function locs(xml: string): { index: boolean; urls: string[] } {
  const index = /<sitemapindex/i.test(xml.slice(0, 3000));
  const urls: string[] = [];
  // Only <url>/<sitemap> -> <loc>, never <image:loc> / <video:loc>.
  const block = index ? /<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi : /<url\b[^>]*>([\s\S]*?)<\/url>/gi;
  for (const m of xml.matchAll(block)) {
    const loc = m[1].match(/<loc>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/loc>/i)?.[1];
    if (loc) urls.push(loc.trim().replace(/&amp;/g, "&"));
    if (urls.length >= 20000) break;
  }
  return { index, urls: urls.filter((u) => /^https?:\/\//.test(u)) };
}

async function tier2(sig: CatalogSignals, host: string): Promise<void> {
  const roots = [`https://${host}/sitemap.xml`];
  const robots = await fetchPage(`https://${host}/robots.txt`, { timeoutMs: 5000, retries: 0, accept: "text/plain,*/*" });
  if (robots.ok && !looksLikeChallenge(robots.text)) {
    for (const line of robots.text.split("\n")) if (/^sitemap:/i.test(line.trim())) roots.push(line.split(/:(.*)/s)[1].trim());
  }
  roots.push(`https://${host}/sitemap_index.xml`);
  const fetched: string[] = [];
  const errors: string[] = [];
  const queue: string[] = [];
  const productUrls = new Set<string>();

  const ingest = (xml: string, source: string) => {
    const { index, urls } = locs(xml);
    if (index) {
      const product = urls.filter((u) => /product/i.test(u));
      for (const c of product.length ? product : urls) if (!queue.includes(c)) queue.push(c);
      return;
    }
    const productSitemap = /product/i.test(source);
    for (const u of urls) {
      try {
        const x = new URL(u);
        if (PRODUCT_URL_RE.test(x.pathname) || (productSitemap && x.pathname.replace(/\//g, ""))) {
          productUrls.add(`${x.origin}${x.pathname}`);
        }
      } catch {
        /* skip */
      }
    }
  };
  const getSitemap = async (url: string): Promise<string | null> => {
    const r = await fetchPage(url, { accept: XML_ACCEPT, timeoutMs: 7000, retries: 1, maxBytes: 15_000_000 });
    if (!r.ok) {
      errors.push(`${safePath(url)} (${r.error ?? `HTTP ${r.status}`})`);
      return null;
    }
    const head = r.text.slice(0, 3000).toLowerCase();
    if (!head.includes("<urlset") && !head.includes("<sitemapindex")) {
      errors.push(`${safePath(url)} (${looksLikeChallenge(r.text) ? "bot-challenge page" : "not a sitemap"})`);
      return null;
    }
    return r.text;
  };

  for (const root of [...new Set(roots)]) {
    const xml = await getSitemap(root);
    if (xml) {
      fetched.push(root);
      ingest(xml, root);
      break;
    }
  }
  while (queue.length && fetched.length < MAX_SITEMAP_DOCS) {
    const child = queue.shift()!;
    const xml = await getSitemap(child);
    if (xml) {
      fetched.push(child);
      ingest(xml, child);
    }
  }
  sig.sitemaps_fetched = fetched;
  if (!fetched.length) {
    sig.data_gaps.push(`catalog: sitemap not readable: ${errors.slice(0, 3).join("; ")}`);
    return;
  }
  const urls = [...productUrls];
  if (!urls.length) {
    sig.data_gaps.push("catalog: sitemap had no product-like URLs (/product, /shop/, /p/, /item/)");
    return;
  }
  sig.catalog_method = TIER2;
  sig.status = "partial";
  sig.sku_count_estimate = urls.length;
  sig.sku_count_capped = queue.length > 0;
  if (queue.length) sig.notes.push(`Sitemap crawl stopped after ${MAX_SITEMAP_DOCS} documents; ${queue.length} child sitemaps unread.`);

  const merchUrls = urls.filter((u) => !NON_MERCH_RE.test(safePath(u).replace(/-/g, " ")));
  const list = merchUrls.length ? merchUrls : urls;
  const step = Math.max(1, Math.floor(list.length / MAX_JSONLD_PAGES));
  const sample = list.filter((_, i) => i % step === 0).slice(0, MAX_JSONLD_PAGES);
  const results = await pool(sample, 4, async (u) => {
    const r = await fetchPage(u, { timeoutMs: 7000, retries: 1 });
    return { url: u, nodes: r.ok ? jsonLdProducts(r.text) : [] };
  });
  const prices: number[] = [];
  const titles: string[] = [];
  const good: string[] = [];
  let parsed = 0;
  for (const { url, nodes } of results) {
    const merch = nodes.filter((n) => !NON_MERCH_RE.test(decodeEntities(String(n.name ?? ""))));
    if (merch.length) good.push(url);
    for (const n of merch) {
      parsed++;
      if (typeof n.name === "string" && n.name.trim()) titles.push(decodeEntities(n.name.trim()));
      const [ps, cur] = productPrices(n);
      prices.push(...ps);
      sig.currency ??= cur;
    }
  }
  sig.jsonld_products_parsed = parsed;
  sig.sample_product_urls = (good.length ? good : sample).slice(0, 3);
  sig.sample_product_titles = [...new Set(titles)].slice(0, 10);
  sig.price_basis = `JSON-LD offer prices from ${good.length} of ${sample.length} sampled product pages`;
  setPrices(sig, prices);
  if (prices.length) sig.status = "ok";
  else sig.data_gaps.push(`catalog: no JSON-LD Product prices on ${sample.length} sampled product pages`);
  sig.data_gaps.push("catalog: launch pace needs products.json (sitemap has no created_at)");
}

type Node = Record<string, unknown>;

function jsonLdProducts(html: string): Node[] {
  const $ = cheerio.load(html);
  const out: Node[] = [];
  $('script[type*="ld+json" i]').each((_, el) => {
    const data = lenientJson($(el).html() ?? "");
    if (data === null) return;
    for (const n of walk(data, 0)) if (hasType(n, "Product") || hasType(n, "ProductGroup")) out.push(n);
  });
  return out;
}

function* walk(data: unknown, depth: number): Generator<Node> {
  if (depth > 4) return;
  if (Array.isArray(data)) {
    for (const d of data) yield* walk(d, depth + 1);
  } else if (data && typeof data === "object") {
    const n = data as Node;
    yield n;
    if (n["@graph"]) yield* walk(n["@graph"], depth + 1);
    if (n.mainEntity && typeof n.mainEntity === "object") yield* walk(n.mainEntity, depth + 1);
  }
}

function hasType(n: Node, name: string): boolean {
  const t = n["@type"];
  const list = Array.isArray(t) ? t : [t];
  return list.some((x) => typeof x === "string" && x.split("/").pop() === name);
}

function lenientJson(raw: string): unknown {
  const s = raw.trim();
  if (!s) return null;
  for (const c of [s, s.replace(/[\x00-\x1f]+/g, " "), s.replace(/[\x00-\x1f]+/g, " ").replace(/,\s*([}\]])/g, "$1")]) {
    try {
      return JSON.parse(c);
    } catch {
      /* next */
    }
  }
  return null;
}

function productPrices(n: Node): [number[], string | null] {
  let [prices, cur] = offerPrices(n.offers, 0);
  if (Array.isArray(n.hasVariant)) {
    for (const v of n.hasVariant) {
      if (v && typeof v === "object") {
        const [vp, vc] = offerPrices((v as Node).offers, 0);
        prices = prices.concat(vp);
        cur ??= vc;
      }
    }
  }
  return [prices, cur];
}

function offerPrices(offers: unknown, depth: number): [number[], string | null] {
  if (depth > 3 || offers === null || offers === undefined) return [[], null];
  const items = Array.isArray(offers) ? offers : [offers];
  const prices: number[] = [];
  let cur: string | null = null;
  for (const o of items) {
    if (!o || typeof o !== "object") continue;
    const off = o as Node;
    if (!cur && typeof off.priceCurrency === "string") cur = off.priceCurrency;
    if (hasType(off, "AggregateOffer") || "lowPrice" in off || "highPrice" in off) {
      let found = false;
      for (const k of ["lowPrice", "highPrice"]) {
        const v = parsePrice(off[k]);
        if (v && v > 0) {
          prices.push(v);
          found = true;
        }
      }
      if (!found) {
        const v = parsePrice(off.price);
        if (v && v > 0) prices.push(v);
        else prices.push(...offerPrices(off.offers, depth + 1)[0]);
      }
      continue;
    }
    let v = parsePrice(off.price);
    if (v === null && off.priceSpecification) {
      const specs = Array.isArray(off.priceSpecification) ? off.priceSpecification : [off.priceSpecification];
      for (const sp of specs) {
        if (sp && typeof sp === "object") {
          v = parsePrice((sp as Node).price);
          if (v) break;
        }
      }
    }
    if (v && v > 0) prices.push(v);
  }
  return [prices, cur];
}

export function parsePrice(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  let s = String(value).replace(/[^\d.,]/g, "");
  if (!s) return null;
  if (s.includes(",") && s.includes(".")) s = s.replace(/,/g, "");
  else if (s.includes(",")) {
    const i = s.lastIndexOf(",");
    const tail = s.slice(i + 1);
    s = tail.length === 2 ? `${s.slice(0, i).replace(/,/g, "")}.${tail}` : s.replace(/,/g, "");
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function setPrices(sig: CatalogSignals, prices: number[]) {
  const p = prices.filter((x) => x > 0);
  sig.price_sample_size = p.length;
  if (!p.length) return;
  sig.price_min = round(Math.min(...p));
  sig.price_median = round(median(p));
  sig.price_max = round(Math.max(...p));
}

function safePath(u: string): string {
  try {
    return new URL(u).pathname;
  } catch {
    return u;
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

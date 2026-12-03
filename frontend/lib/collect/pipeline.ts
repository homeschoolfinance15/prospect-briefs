import "server-only";

import type { CatalogSignals, DerivedMetrics, GtmContainer, MetaPixelAudit, RawSignals, StorefrontSignals } from "@/lib/types";
import { collectAmazon } from "./amazon";
import { collectCatalog, emptyCatalog } from "./catalog";
import { collectAdChannels } from "./channels";
import { decodeGtm } from "./gtm";
import { detectPlatform, extractFreeShipping, scanHtml, type PageScan } from "./html";
import { extractJsonArray, parseShopifyPixels } from "./shopify-pixels";
import { findTagIds, mergeSightings } from "./tags";
import {
  fetchPage,
  hostOf,
  isPublicHost,
  looksLikeChallenge,
  looksUnavailable,
  normalizeDomain,
  registrableDomain,
  round,
  stripWww,
  withDeadline,
} from "./util";
import { attributionHints, VendorAccumulator } from "./vendors";

export const COLLECTOR_VERSION = "http-v1";

export type StepStatus = "running" | "done" | "failed" | "skipped";
export type Progress = (step: string, status: StepStatus, message: string) => void | Promise<void>;

const MAX_GTM_CONTAINERS = 3;

/** Plain-HTTP scan of a storefront: catalog, homepage + one product page HTML, Shopify pixel config, GTM. */
export async function collectRawSignals(brandInput: string | null, domain: string, progress?: Progress): Promise<RawSignals> {
  const t0 = Date.now();
  const emit = async (step: string, status: StepStatus, message: string) => {
    try {
      await progress?.(step, status, message);
    } catch {
      /* progress is best effort */
    }
  };
  const host = normalizeDomain(domain);
  const siteGaps: string[] = [];
  const storefrontGaps: string[] = [];
  const durations: Record<string, number> = {};

  // 1) Homepage
  await emit("site", "running", `Fetching https://${host}/`);
  const tHome = Date.now();
  let home = await fetchPage(`https://${host}/`, { timeoutMs: 8000, retries: 1 });
  const landed = hostOf(home.url);
  if (host === registrableDomain(host) && (!home.ok || (landed !== host && landed !== `www.${host}`))) {
    // Bare domains sometimes refuse bots or bounce to a checkout/geo host; the www site is the storefront.
    const alt = await fetchPage(`https://www.${host}/`, { timeoutMs: 8000, retries: 0 });
    if (alt.ok && registrableDomain(hostOf(alt.url)) === registrableDomain(host)) home = alt;
  }
  let finalHost = hostOf(home.url) || host;
  if (!isPublicHost(finalHost)) finalHost = host;
  const homeScan = home.text ? safeScan(home.text, home.url, "home") : null;
  const challenged = !!home.status && [403, 429, 503].includes(home.status) && looksLikeChallenge(home.text);
  if (home.error) siteGaps.push(`site: homepage fetch failed (${home.error})`);
  else if (challenged) siteGaps.push(`site: homepage returned a bot-challenge page (HTTP ${home.status})`);
  else if (!home.ok) siteGaps.push(`site: homepage returned HTTP ${home.status}`);
  const unavailable = looksUnavailable(`${homeScan?.title ?? ""}\n${(homeScan?.text ?? "").slice(0, 1500)}`);
  if (unavailable) siteGaps.push(`site: page title is '${homeScan?.title}' (HTTP ${home.status})`);
  durations.homepage = round((Date.now() - tHome) / 1000);
  await emit(
    "site",
    home.ok ? "done" : "failed",
    home.ok ? `HTTP ${home.status} · ${finalHost}${finalHost !== host ? ` (from ${host})` : ""}` : (siteGaps[0] ?? "homepage not reachable"),
  );

  // 2) Catalog, GTM and the product page in parallel
  await emit("catalog", "running", "products.json → sitemap + JSON-LD");
  const tCat = Date.now();
  const catalogP = withDeadline(collectCatalog(finalHost), 16000, (reason) => {
    const c = emptyCatalog(finalHost);
    c.data_gaps.push(`catalog: ${reason}`);
    return c;
  }).then((c) => {
    durations.catalog = round((Date.now() - tCat) / 1000);
    return c;
  });

  // Shopify pixel config is in the homepage HTML; app config files it references can hold GTM / tag IDs.
  let shopifyPixels = parseShopifyPixels(homeScan?.allInline ?? "");
  // Headless (Next.js) sites inject tags from their JS bundles instead of the HTML.
  const [appConfigs, bundles] = await Promise.all([
    fetchAppConfigs(shopifyPixels.pixels.flatMap((p) => p.urls)),
    homeScan?.hasNextData ? fetchBundles(homeScan, finalHost) : Promise.resolve([]),
  ]);
  const homeGtmIds = [...new Set([...gtmIdsIn(homeScan), ...appConfigs.flatMap((a) => a.gtmIds), ...bundles.flatMap((b) => b.gtmIds)])];
  await emit("scan", "running", `Product page + ${homeGtmIds.length} GTM container(s)`);
  const tScan = Date.now();
  const gtmP = Promise.all(homeGtmIds.slice(0, MAX_GTM_CONTAINERS).map(decodeGtmSafe));

  const pdpFromHome = homeScan?.links.find((l) => hostOf(l) === finalHost && /^\/products\/[^/?#]+/.test(pathOf(l)));
  const pdpP = (async () => {
    const url = pdpFromHome ?? (await catalogP).sample_product_urls[0];
    if (!url) return { url: null as string | null, scan: null as PageScan | null };
    const r = await fetchPage(url, { timeoutMs: 8000, retries: 1 });
    if (!r.ok) storefrontGaps.push(`storefront: product page returned ${r.error ?? `HTTP ${r.status}`}`);
    return { url, scan: r.text ? safeScan(r.text, r.url, "pdp") : null };
  })();

  const [catalog, pdp, homeGtm] = await Promise.all([catalogP, pdpP, gtmP]);
  await emit("catalog", catalog.catalog_method ? "done" : "failed", catalogSummary(catalog));
  if (!pdp.url) storefrontGaps.push("storefront: no product page URL found; product page not scanned");
  const extraGtm = gtmIdsIn(pdp.scan).filter((id) => !homeGtmIds.includes(id)).slice(0, Math.max(0, MAX_GTM_CONTAINERS - homeGtmIds.length));
  const gtm = [...homeGtm, ...(await Promise.all(extraGtm.map(decodeGtmSafe)))];
  for (const g of gtm) if (!g.ok) storefrontGaps.push(`gtm: ${g.id} not decoded (${g.error})`);
  durations.scan = round((Date.now() - tScan) / 1000);

  // 3) Assemble
  const scans = [homeScan, pdp.scan].filter((s): s is PageScan => !!s);
  const roots = new Set([registrableDomain(host), registrableDomain(finalHost)]);
  const acc = new VendorAccumulator(roots);
  for (const s of scans) for (const r of s.refs) acc.add(r);

  if (!shopifyPixels.found && pdp.scan) shopifyPixels = parseShopifyPixels(pdp.scan.allInline);
  for (const p of shopifyPixels.pixels) for (const u of p.urls) acc.add({ url: u, type: "config", page: "shopify_pixel_config", source: "shopify_pixel_config" });
  for (const g of gtm) for (const h of g.vendor_hosts) acc.add({ url: `https://${h}/`, type: "gtm", page: "gtm", source: "gtm" });

  const hits = [];
  for (const s of scans) {
    const configBlock = extractJsonArray(s.inlineJs, "webPixelsConfigList") ?? "";
    const themeCode = configBlock ? s.inlineJs.replace(configBlock, "") : s.inlineJs;
    hits.push(...findTagIds(themeCode, "theme code"));
    hits.push(...findTagIds(s.refs.filter((r) => r.type !== "inline").map((r) => r.url).join("\n"), "theme code"));
  }
  for (const p of shopifyPixels.pixels) {
    for (const pid of p.ids) {
      const i = pid.indexOf(":");
      hits.push({ platform: pid.slice(0, i), id: pid.slice(i + 1), where: "Shopify pixel config" });
    }
  }
  for (const g of gtm) for (const t of g.ids) hits.push({ platform: t.platform, id: t.id, where: `GTM ${g.id}` });
  for (const a of [...appConfigs, ...bundles]) hits.push(...a.hits);
  const tags = mergeSightings(hits);

  const vendors = acc.vendors();
  const amazon = collectAmazon(scans, vendors);
  const adChannels = collectAdChannels(vendors, tags, gtm, shopifyPixels);
  const { platform, evidence } = homeScan ? detectPlatform(home.headers, home.text, homeScan) : { platform: "Custom / Unknown", evidence: [] };

  let ship = extractFreeShipping(homeScan?.text ?? "");
  let shipSource = "homepage";
  if (ship.threshold === null && pdp.scan) {
    const p = extractFreeShipping(pdp.scan.text);
    if (p.threshold !== null || (p.evidence && !ship.evidence)) {
      ship = p;
      shipSource = "product page";
    }
  }
  if (ship.threshold === null) {
    storefrontGaps.push(`storefront: no free-shipping threshold in page text${ship.evidence ? " (free shipping mentioned without an amount)" : ""}`);
  }

  const metaIds = tags.filter((t) => t.platform === "meta");
  const pixelAudit: MetaPixelAudit = {
    pixel_ids_found: metaIds.map((t) => t.id),
    pixel_ids_configured: metaIds.map((t) => t.id),
    pageview_fires_on_load: 0,
    pageview_by_pixel: {},
    events_seen: {},
    total_pixel_pings: 0,
    fbevents_script_loaded: scans.some((s) => s.refs.some((r) => r.url.includes("connect.facebook.net") && r.url.includes("fbevents"))),
    pings: [],
    config_locations: Object.fromEntries(metaIds.map((t) => [t.id, t.where])),
    duplicate_warning: false,
    notes: metaIds.length
      ? metaIds.map((t) => `Meta pixel ${t.id} found in: ${t.where.join(", ")}.`)
      : ["No Meta pixel ID found in the HTML, Shopify pixel config or decoded GTM containers."],
  };

  const attributionNames = [...shopifyPixels.custom_names, ...shopifyPixels.pixels.flatMap((p) => p.urls)];
  const attribution = attributionHints(vendors, attributionNames);
  const fpFlagged = [...acc.firstPartyFlagged.entries()];
  const observability: string[] = [
    `Scanned: homepage HTML${pdp.scan ? " and one product page HTML" : ""}; no JavaScript executed, no clicks, no checkout.`,
  ];
  if (shopifyPixels.found) observability.push(`Shopify pixel config: ${shopifyPixels.app_count} app pixels, ${shopifyPixels.custom_count} custom pixels.`);
  for (const g of gtm) if (g.ok) observability.push(`${g.id} decoded: ${g.tag_count - g.listeners - g.paused} tags (${g.paused} paused).`);
  if (!vendors.length && homeScan) observability.push("No third-party vendors referenced in the scanned HTML.");

  const storefront: StorefrontSignals = {
    status: !homeScan ? "unavailable" : home.ok && !unavailable ? "ok" : "partial",
    input_domain: host,
    final_url: home.url || null,
    final_domain: finalHost,
    http_status: home.status,
    page_title: homeScan?.title ?? null,
    platform,
    platform_evidence: evidence,
    vendors,
    vendors_total: vendors.length,
    google_tag_ids: tags.filter((t) => ["gtm", "ga4", "google_ads", "google_tag"].includes(t.platform)).map((t) => t.id),
    first_party_tracking: {
      detected: fpFlagged.length > 0,
      subdomains: fpFlagged.map(([h]) => h),
      evidence: fpFlagged.map(([, e]) => e),
      custom_subdomains_seen: [...acc.firstPartyOther].slice(0, 10),
    },
    meta_pixel_audit: pixelAudit,
    observability_notes: observability,
    homepage_text: homeScan?.text.slice(0, 2500) || null,
    free_shipping_threshold: ship.threshold,
    free_shipping_evidence: ship.evidence ? `[${shipSource}] ${ship.evidence}` : null,
    pages_visited: [home.url, pdp.url].filter((u): u is string => !!u),
    requests_captured: acc.seen,
    requests_after_funnel: acc.kept,
    data_gaps: storefrontGaps,
    duration_s: durations.scan ?? null,
  };

  if (stripWww(finalHost) !== stripWww(host)) {
    catalog.notes.push(`${host} redirects to ${finalHost}.`);
    catalog.redirect_chain = [`https://${host}/`, home.url];
  }
  catalog.input_domain = host;

  const amazonGaps = ["amazon: amazon.com itself not checked (signals come from the brand's own pages only)"];
  durations.total = round((Date.now() - t0) / 1000);
  await emit("scan", homeScan ? "done" : "failed", `${vendors.length} vendors · ${adChannels.length} ad channels tagged · ${amazon.signal_count} Amazon signals`);

  return {
    collector: COLLECTOR_VERSION,
    brand_name: (brandInput ?? "").trim() || brandFromPage(homeScan, unavailable || challenged, finalHost),
    input_domain: host,
    resolved_domain: finalHost,
    collected_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    collection_mode: "http_scan",
    catalog,
    storefront,
    tags,
    shopify_pixels: shopifyPixels,
    gtm: { containers: gtm },
    amazon,
    ad_channels: adChannels,
    derived: computeDerived(catalog, storefront, attribution),
    data_gaps: [...siteGaps, ...catalog.data_gaps, ...storefrontGaps, ...amazonGaps],
    durations_s: durations,
  };
}

function safeScan(html: string, url: string, page: "home" | "pdp"): PageScan | null {
  try {
    return scanHtml(html, url, page);
  } catch {
    return null;
  }
}

function pathOf(u: string): string {
  try {
    return new URL(u).pathname;
  } catch {
    return "";
  }
}

function gtmIdsIn(scan: PageScan | null): string[] {
  if (!scan) return [];
  const text = `${scan.inlineJs}\n${scan.refs.map((r) => r.url).join("\n")}`;
  return [...new Set([...text.matchAll(/\b(GTM-[A-Z0-9]{5,9})\b/g)].map((m) => m[1]))];
}

async function decodeGtmSafe(id: string): Promise<GtmContainer> {
  return withDeadline(decodeGtm(id), 9000, (reason) => ({
    id,
    ok: false,
    error: reason,
    tag_count: 0,
    paused: 0,
    listeners: 0,
    tag_types: [],
    ids: [],
    vendor_hosts: [],
  }));
}

/** Brand name: og:site_name, else the title segment that matches the domain, else the domain itself. */
export function brandFromPage(scan: PageScan | null, errorPage: boolean, host: string): string {
  const root = registrableDomain(host).split(".")[0];
  const fallback = root.charAt(0).toUpperCase() + root.slice(1);
  if (!scan || errorPage) return fallback;
  if (scan.siteName && scan.siteName.length <= 60) return scan.siteName;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const parts = (scan.title ?? "").split(/\s[|–—·:-]\s|\s?[|–—]\s?/).map((p) => p.trim()).filter(Boolean);
  const match = parts.find((p) => p.length <= 60 && (norm(p).includes(norm(root)) || (norm(p).length >= 3 && norm(root).includes(norm(p)))));
  return match ?? fallback;
}

/** Read tag / GTM IDs from up to 4 first-party Next.js app chunks (IDs only; bundle URLs are not counted as vendors). */
async function fetchBundles(scan: PageScan, host: string): Promise<{ url: string; gtmIds: string[]; hits: { platform: string; id: string; where: string }[] }[]> {
  const chunks = [...new Set(scan.refs.filter((r) => r.type === "script" && hostOf(r.url) === host && r.url.includes("/_next/static/")).map((r) => r.url))];
  const ranked = [...chunks.filter((u) => /\/(pages\/_app|main|app\/layout|framework|webpack)?[^/]*(_app|main-app|main|layout)[^/]*\.js/.test(u)), ...chunks].filter(
    (u, i, a) => a.indexOf(u) === i,
  );
  return Promise.all(
    ranked.slice(0, 4).map(async (url) => {
      const r = await fetchPage(url, { timeoutMs: 5000, retries: 0, accept: "*/*", maxBytes: 2_500_000 });
      if (!r.ok) return { url, gtmIds: [], hits: [] };
      return {
        url,
        gtmIds: [...new Set([...r.text.matchAll(/\b(GTM-[A-Z0-9]{5,9})\b/g)].map((m) => m[1]))],
        hits: findTagIds(r.text, "site JS bundle"),
      };
    }),
  );
}

/** Fetch up to 3 JS/JSON config files referenced in Shopify's pixel config and read tag / GTM IDs from them. */
async function fetchAppConfigs(urls: string[]): Promise<{ url: string; gtmIds: string[]; hits: { platform: string; id: string; where: string }[] }[]> {
  const candidates = [...new Set(urls)].filter((u) => /\.(js|json)(\?|$)|config/i.test(pathOf(u))).slice(0, 3);
  return Promise.all(
    candidates.map(async (url) => {
      const r = await fetchPage(url, { timeoutMs: 5000, retries: 0, accept: "*/*", maxBytes: 1_500_000 });
      if (!r.ok) return { url, gtmIds: [], hits: [] };
      const where = `app config ${hostOf(url)}`;
      return {
        url,
        gtmIds: [...new Set([...r.text.matchAll(/\b(GTM-[A-Z0-9]{5,9})\b/g)].map((m) => m[1]))],
        hits: findTagIds(r.text, where),
      };
    }),
  );
}

function catalogSummary(c: CatalogSignals): string {
  if (!c.catalog_method) return "Catalog not readable (see data gaps)";
  const count = c.sku_count ?? c.sku_count_estimate;
  return `${c.catalog_method}: ${count ?? "?"} products${c.price_median !== null ? `, median $${c.price_median.toFixed(2)}` : ""}`;
}

function computeDerived(c: CatalogSignals, s: StorefrontSignals, attribution: string[]): DerivedMetrics {
  const d: DerivedMetrics = {
    free_shipping_threshold: s.free_shipping_threshold,
    price_median: c.price_median,
    shipping_threshold_to_median_price_ratio: null,
    shipping_ratio_interpretation: null,
    sku_launch_velocity_ratio: null,
    attribution_stack: [...attribution],
    notes: [],
  };
  const t = d.free_shipping_threshold;
  const m = d.price_median;
  if (t !== null && m) {
    if (t === 0) {
      d.shipping_threshold_to_median_price_ratio = 0;
      d.shipping_ratio_interpretation = "Free shipping on every order (no minimum).";
    } else {
      const ratio = round(t / m);
      const items = Math.max(1, Math.ceil(ratio));
      d.shipping_threshold_to_median_price_ratio = ratio;
      d.shipping_ratio_interpretation = `$${t.toFixed(2)} threshold ÷ $${m.toFixed(2)} median price = ${ratio}×: ${items} median-priced item${items > 1 ? "s" : ""} to reach free shipping.`;
    }
  } else if (t === null) {
    d.notes.push("Free-shipping threshold not observed; shipping ratio not computed.");
  } else {
    d.notes.push("Median price unknown; shipping ratio not computed.");
  }
  if (c.new_skus_last_90d !== null && c.new_skus_prev_90d) d.sku_launch_velocity_ratio = round(c.new_skus_last_90d / c.new_skus_prev_90d);
  if (s.first_party_tracking.detected) d.attribution_stack.push("First-party tracking endpoint");
  return d;
}

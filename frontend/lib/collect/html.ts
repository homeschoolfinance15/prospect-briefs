import "server-only";

import * as cheerio from "cheerio";
import type { Ref } from "./vendors";
import { cleanText } from "./util";

export interface PageScan {
  page: "home" | "pdp";
  url: string;
  refs: Ref[];
  /** Inline <script> bodies that run as JS (JSON-LD and JSON data blocks excluded). */
  inlineJs: string;
  /** Every inline script body, including JSON data blocks (for config extraction). */
  allInline: string;
  text: string;
  links: string[];
  title: string | null;
  siteName: string | null;
  generator: string | null;
  hasNextData: boolean;
}

const URL_RE = /https?:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?::\d+)?(?:\/[^\s"'<>()\\`{}|^]*)?/gi;
const PROTOCOL_RELATIVE_RE = /["'(](\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[^\s"'<>()\\`]*)?)/gi;
const RESOURCE_RELS = ["preload", "preconnect", "dns-prefetch", "modulepreload", "prefetch"];

export function absolutize(href: string | undefined, base: string): string | null {
  if (!href) return null;
  const h = href.trim();
  if (!h || h.startsWith("data:") || h.startsWith("javascript:") || h.startsWith("#") || h.startsWith("mailto:")) return null;
  try {
    return new URL(h, base).toString();
  } catch {
    return null;
  }
}

export function urlsInText(text: string): string[] {
  const t = text.replace(/\\\//g, "/").replace(/\\u002F/gi, "/");
  const out = new Set<string>();
  for (const m of t.matchAll(URL_RE)) out.add(m[0].replace(/[.,;:]+$/, ""));
  for (const m of t.matchAll(PROTOCOL_RELATIVE_RE)) out.add(`https:${m[1].replace(/[.,;:]+$/, "")}`);
  return [...out];
}

/** Parse one page: resource references, inline JS, visible text, links. */
export function scanHtml(html: string, url: string, page: "home" | "pdp"): PageScan {
  const $ = cheerio.load(html);
  const refs: Ref[] = [];
  const push = (raw: string | undefined, type: string) => {
    const abs = absolutize(raw, url);
    if (abs) refs.push({ url: abs, type, page, source: "html" });
  };

  $("script[src]").each((_, el) => push($(el).attr("src"), "script"));
  $("iframe[src]").each((_, el) => push($(el).attr("src"), "iframe"));
  $("link[href]").each((_, el) => {
    const rel = ($(el).attr("rel") ?? "").toLowerCase();
    if (RESOURCE_RELS.some((r) => rel.split(/\s+/).includes(r))) push($(el).attr("href"), "link");
  });
  $("img[src]").each((_, el) => {
    const w = $(el).attr("width");
    const h = $(el).attr("height");
    if (w === "1" || h === "1") push($(el).attr("src"), "pixel");
  });
  $("noscript").each((_, el) => {
    const inner = cheerio.load($(el).html() ?? "");
    inner("img[src]").each((_, img) => push(inner(img).attr("src"), "pixel"));
    inner("iframe[src]").each((_, f) => push(inner(f).attr("src"), "pixel"));
  });

  const jsParts: string[] = [];
  const allParts: string[] = [];
  $("script:not([src])").each((_, el) => {
    const body = $(el).html() ?? "";
    allParts.push(body);
    const type = ($(el).attr("type") ?? "").toLowerCase();
    if (type.includes("json") || type.includes("ld+json") || type === "text/template") return;
    jsParts.push(body);
  });
  const inlineJs = jsParts.join("\n;\n");
  for (const u of urlsInText(inlineJs)) refs.push({ url: u, type: "inline", page, source: "html" });

  const links: string[] = [];
  $("a[href]").each((_, el) => {
    const abs = absolutize($(el).attr("href"), url);
    if (abs) links.push(abs);
  });

  const title = $("title").first().text().trim() || null;
  const generator = $('meta[name="generator"]').attr("content") ?? null;
  const siteName = ($('meta[property="og:site_name"]').attr("content") ?? "").trim() || null;
  const hasNextData = $("#__NEXT_DATA__").length > 0 || html.includes("/_next/static/") || html.includes("self.__next_f");

  $("script, style, noscript, svg, template, iframe").remove();
  const text = cleanText($("body").text().replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n"));

  return { page, url, refs, inlineJs, allInline: allParts.join("\n;\n"), text, links, title, siteName, generator, hasNextData };
}

// --------------------------------------------------------------------------- //
// Platform
// --------------------------------------------------------------------------- //
export function detectPlatform(headers: Record<string, string>, html: string, scan: PageScan): { platform: string; evidence: string[] } {
  const ev: string[] = [];
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const powered = h["powered-by"] ?? "";
  let shopifyHdr = false;
  for (const k of ["x-shopid", "x-shopify-stage", "x-sorting-hat-shopid"]) {
    if (k in h) {
      shopifyHdr = true;
      ev.push(`header ${k}`);
    }
  }
  if (/shopify/i.test(powered)) {
    shopifyHdr = true;
    ev.push(`header powered-by: ${powered.slice(0, 40)}`);
  }
  const hydrogen = /hydrogen|oxygen/i.test(powered) || Object.keys(h).some((k) => k.startsWith("oxygen"));
  const shopifyTheme = /Shopify\.shop\s*=|window\.Shopify\b|Shopify\.theme\s*=/.test(scan.inlineJs);
  if (shopifyTheme) ev.push("Shopify theme runtime in inline scripts");
  const shopifyAssets = /cdn\.shopify\.com|\/cdn\/shop\//.test(html);
  if (shopifyAssets) ev.push("Shopify CDN assets referenced");
  const next = scan.hasNextData || /next\.js/i.test(h["x-powered-by"] ?? "");
  if (next) ev.push("Next.js markers in HTML");
  if (scan.generator) ev.push(`meta generator: ${scan.generator.slice(0, 50)}`);

  let platform = "Custom / Unknown";
  if ((shopifyHdr || shopifyAssets) && (hydrogen || (next && !shopifyTheme))) platform = "Shopify (Headless / Next.js)";
  else if (shopifyHdr || shopifyTheme) platform = "Shopify";
  else if (/woocommerce|wc-ajax|\/wp-content\/plugins\/woocommerce/i.test(html)) {
    platform = "WooCommerce";
    ev.push("WooCommerce assets");
  } else if (/BCData|cdn11\.bigcommerce\.com/.test(html)) {
    platform = "BigCommerce";
    ev.push("BigCommerce markers");
  } else if (/x-magento-init|Magento_/.test(html) || Object.keys(h).some((k) => k.startsWith("x-magento"))) {
    platform = "Magento";
    ev.push("Magento markers");
  } else if (shopifyAssets) {
    platform = "Shopify (Headless / Next.js)";
  }
  return { platform, evidence: ev.slice(0, 8) };
}

// --------------------------------------------------------------------------- //
// Free shipping (port of storefront.extract_free_shipping)
// --------------------------------------------------------------------------- //
const FREE_SHIP_RE = /free\s+(?:[a-z.]+\s+){0,2}?(?:shipping|delivery)|ships?\s+(?:for\s+)?free/gi;
const MONEY_RE = /(?:\$|usd\s?)\s?(\d{1,3}(?:,\d{3})+|\d{1,5})(?:\.(\d{1,2}))?\s?(k\b)?/gi;
const ALL_ORDERS_RE =
  /all\s+(?:u\.?s\.?\s+|domestic\s+)?orders|every\s+order|sitewide|site-wide|no\s+minimum|always\s+free|on\s+everything/i;

export function extractFreeShipping(text: string): { threshold: number | null; evidence: string | null } {
  const flat = (text ?? "").replace(/\s+/g, " ");
  let firstMention: string | null = null;
  for (const m of flat.matchAll(FREE_SHIP_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const lo = Math.max(0, start - 60);
    const hi = Math.min(flat.length, end + 70);
    const window = flat.slice(lo, hi);
    const snippet = window.trim();
    firstMention ??= snippet;
    let best: [number, number] | null = null;
    for (const mm of window.matchAll(MONEY_RE)) {
      const mStart = mm.index ?? 0;
      const mEnd = mStart + mm[0].length;
      const after = window.slice(mEnd, mEnd + 6).toLowerCase().trimStart();
      const before = window.slice(Math.max(0, mStart - 6), mStart).toLowerCase();
      if (after.startsWith("off") || before.includes("save")) continue;
      let amount = Number(`${mm[1].replace(/,/g, "")}.${mm[2] ?? "0"}`);
      if (mm[3]) amount *= 1000;
      const aStart = lo + mStart;
      const aEnd = lo + mEnd;
      const dist = aStart >= end ? aStart - end : start - aEnd;
      if (!best || dist < best[0]) best = [dist, amount];
    }
    if (best && best[0] <= 60) return { threshold: best[1], evidence: snippet };
    if (ALL_ORDERS_RE.test(window)) return { threshold: 0, evidence: snippet };
  }
  return { threshold: null, evidence: firstMention };
}

import "server-only";

import type { ShopifyPixel, ShopifyPixelsSignals } from "@/lib/types";
import { urlsInText } from "./html";
import { findTagIds } from "./tags";

/** Return the JSON array literal that follows `key` (string-aware bracket matching), or null. */
export function extractJsonArray(src: string, key: string): string | null {
  const i = src.indexOf(key);
  if (i < 0) return null;
  const j = src.indexOf("[", i);
  if (j < 0 || j - i > key.length + 20) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let k = j; k < src.length; k++) {
    const ch = src[k];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return src.slice(j, k + 1);
    }
  }
  return null;
}

const BARE_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+\.[a-z]{2,}$|^[a-z0-9][a-z0-9-]*\.[a-z]{2,}$/i;

function flatten(value: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (Array.isArray(value)) {
    out[prefix] = JSON.stringify(value).slice(0, 160);
  } else if (value !== undefined && value !== null) {
    let s = String(value);
    // Nested JSON strings (e.g. Google & YouTube's "config") get expanded one level.
    if (s.startsWith("{") && s.endsWith("}")) {
      try {
        return flatten(JSON.parse(s), prefix, out);
      } catch {
        /* keep as string */
      }
    }
    if (s.length > 160) s = `${s.slice(0, 159)}…`;
    out[prefix] = s;
  }
  return out;
}

/**
 * Shopify's web pixels manager embeds `webPixelsConfigList`: every app pixel (with its configuration)
 * and every custom pixel (with the name the merchant gave it). Shopify's own built-in entries are skipped.
 */
export function parseShopifyPixels(html: string): ShopifyPixelsSignals {
  const empty: ShopifyPixelsSignals = { found: false, app_count: 0, custom_count: 0, custom_names: [], pixels: [] };
  const raw = extractJsonArray(html, "webPixelsConfigList");
  if (!raw) return empty;
  let list: Record<string, unknown>[];
  try {
    list = JSON.parse(raw);
  } catch {
    return empty;
  }
  const pixels: ShopifyPixel[] = [];
  for (const p of list) {
    const id = String(p.id ?? "");
    const api = p.apiClientId === undefined || p.apiClientId === null ? null : String(p.apiClientId);
    if (id.startsWith("shopify-") || api === "shopify-pixel") continue;
    const type = p.type === "CUSTOM" ? "CUSTOM" : "APP";
    let cfg: unknown = {};
    if (typeof p.configuration === "string") {
      try {
        cfg = JSON.parse(p.configuration);
      } catch {
        cfg = { configuration: p.configuration };
      }
    }
    const config = flatten(cfg);
    const text = JSON.stringify(cfg);
    const urls = new Set(urlsInText(text));
    for (const v of Object.values(config)) if (BARE_DOMAIN_RE.test(v)) urls.add(`https://${v}/`);
    pixels.push({
      type,
      id,
      api_client_id: api,
      name: typeof p.name === "string" ? p.name : null,
      config,
      ids: findTagIds(text, "Shopify pixel config").map((h) => `${h.platform}:${h.id}`),
      urls: [...urls].slice(0, 6),
    });
  }
  const custom = pixels.filter((p) => p.type === "CUSTOM");
  return {
    found: true,
    app_count: pixels.length - custom.length,
    custom_count: custom.length,
    custom_names: custom.map((p) => p.name ?? `custom pixel ${p.id}`),
    pixels,
  };
}

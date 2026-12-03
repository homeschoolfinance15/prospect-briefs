import "server-only";

import type { GtmContainer } from "@/lib/types";
import { urlsInText } from "./html";
import { findTagIds } from "./tags";
import { fetchPage, hostOf } from "./util";

/** GTM built-in tag templates (function names inside gtm.js). Community templates show as __cvt_*. */
const TAG_LABELS: Record<string, string> = {
  __html: "Custom HTML",
  __img: "Custom image",
  __awct: "Google Ads conversion",
  __sp: "Google Ads remarketing",
  __awud: "Google Ads user-provided data",
  __gclidw: "Conversion linker",
  __googtag: "Google tag",
  __gaawe: "GA4 event",
  __gaawc: "GA4 configuration",
  __ua: "Universal Analytics",
  __baut: "Microsoft UET",
  __flc: "Floodlight counter",
  __fls: "Floodlight sales",
  __hjtc: "Hotjar",
  __bzi: "LinkedIn Insight",
  __twitter_website_tag: "X (Twitter) website tag",
  __pntr: "Pinterest tag",
  __crto: "Criteo OneTag",
  __zone: "GTM zone",
};
const LISTENERS = new Set(["__cl", "__lcl", "__sdl", "__tl", "__fsl", "__ytl", "__evl", "__hl", "__jel"]);

function extractDataObject(js: string): string | null {
  const i = js.indexOf("var data = ");
  if (i < 0) return null;
  const j = js.indexOf("{", i);
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let k = j; k < js.length; k++) {
    const ch = js[k];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return js.slice(j, k + 1);
    }
  }
  return null;
}

type Macro = { function?: string; vtp_value?: unknown };

/** Resolve a tag field: literals, ['macro', n] constants, and ['template', ...parts] strings. */
function resolve(value: unknown, macros: Macro[], depth = 0): string {
  if (depth > 3 || value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value[0] === "macro" && typeof value[1] === "number") {
      const m = macros[value[1]];
      return m && m.function === "__c" ? resolve(m.vtp_value, macros, depth + 1) : "";
    }
    if (value[0] === "template") return value.slice(1).map((p) => resolve(p, macros, depth + 1)).join("");
    if (value[0] === "escape") return resolve(value[1], macros, depth + 1);
    return value.map((p) => resolve(p, macros, depth + 1)).join(" ");
  }
  return "";
}

/** Fetch https://www.googletagmanager.com/gtm.js?id=… and summarize its tags. Never throws. */
export async function decodeGtm(id: string): Promise<GtmContainer> {
  const base: GtmContainer = { id, ok: false, error: null, tag_count: 0, paused: 0, listeners: 0, tag_types: [], ids: [], vendor_hosts: [] };
  const res = await fetchPage(`https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(id)}`, {
    timeoutMs: 8000,
    accept: "*/*",
    maxBytes: 4_000_000,
  });
  if (!res.ok) return { ...base, error: res.error ?? `HTTP ${res.status}` };
  const raw = extractDataObject(res.text);
  if (!raw) return { ...base, error: "container data block not found" };
  let data: { resource?: { tags?: Record<string, unknown>[]; macros?: Macro[] } };
  try {
    data = JSON.parse(raw);
  } catch {
    return { ...base, error: "container data block not parseable" };
  }
  const tags = data.resource?.tags ?? [];
  const macros = data.resource?.macros ?? [];
  const counts = new Map<string, number>();
  const texts: string[] = [];
  const ids = new Map<string, { platform: string; id: string }>();
  const addId = (platform: string, value: string) => {
    if (value) ids.set(`${platform}:${value}`, { platform, id: value });
  };
  let paused = 0;
  let listeners = 0;
  for (const tag of tags) {
    const fn = String(tag.function ?? "");
    if (LISTENERS.has(fn)) {
      listeners++;
      continue;
    }
    if (fn === "__paused") {
      paused++;
      continue;
    }
    counts.set(fn, (counts.get(fn) ?? 0) + 1);
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(tag)) if (k.startsWith("vtp_")) fields[k] = resolve(v, macros);
    texts.push(Object.values(fields).join("\n"));
    if ((fn === "__awct" || fn === "__sp" || fn === "__awud") && /^\d{6,12}$/.test(fields.vtp_conversionId ?? "")) {
      addId("google_ads", `AW-${fields.vtp_conversionId}`);
    }
    if (fn === "__baut" && /^\d{5,12}$/.test(fields.vtp_tagId ?? "")) addId("microsoft", fields.vtp_tagId);
    if (fn.startsWith("__cvt") && /^(t2|a2)_[a-z0-9]{4,16}$/i.test(fields.vtp_id ?? "")) addId("reddit", fields.vtp_id);
  }
  for (const m of macros) if (m.function === "__c") texts.push(resolve(m.vtp_value, macros));
  const allText = texts.join("\n");
  for (const h of findTagIds(allText, `GTM ${id}`)) if (h.id !== id) addId(h.platform, h.id);
  const hosts = new Set<string>();
  for (const u of urlsInText(allText)) {
    const h = hostOf(u);
    if (h && !h.endsWith("googletagmanager.com")) hosts.add(h);
  }
  return {
    ...base,
    ok: true,
    tag_count: tags.length,
    paused,
    listeners,
    tag_types: [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([fn, count]) => ({ fn, label: TAG_LABELS[fn] ?? (fn.startsWith("__cvt") ? "Community template" : fn), count })),
    ids: [...ids.values()],
    vendor_hosts: [...hosts].slice(0, 60),
  };
}

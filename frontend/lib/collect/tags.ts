import "server-only";

import type { TagSighting } from "@/lib/types";

/** Ad/analytics tag IDs visible in code or config text. Each regex captures the ID in group 1. */
const PATTERNS: { platform: string; re: RegExp }[] = [
  { platform: "meta", re: /fbq\(\s*['"]init['"]\s*,\s*['"]?(\d{8,20})/g },
  { platform: "meta", re: /facebook\.com\/tr\/?\?[^"'\s<>]*?\bid=(\d{8,20})/g },
  { platform: "meta", re: /connect\.facebook\.net\/signals\/config\/(\d{8,20})/g },
  { platform: "meta", re: /"pixel_id"\s*:\s*"(\d{8,20})"/g },
  { platform: "tiktok", re: /ttq\.load\(\s*['"]([A-Z0-9]{15,25})['"]/g },
  { platform: "tiktok", re: /[?&]sdkid=([A-Z0-9]{15,25})/g },
  { platform: "tiktok", re: /"pixelCode"\s*:\s*"([A-Z0-9]{15,25})"/g },
  { platform: "snap", re: /snaptr\(\s*['"]init['"]\s*,\s*['"]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]/gi },
  { platform: "pinterest", re: /pintrk\(\s*['"]load['"]\s*,\s*['"]?(\d{10,16})/g },
  { platform: "pinterest", re: /ct\.pinterest\.com\/v3\/?\?[^"'\s<>]*?\btid=(\d{10,16})/g },
  { platform: "reddit", re: /rdt\(\s*['"]init['"]\s*,\s*['"]((?:t2|a2)_[a-z0-9]{4,16})['"]/gi },
  { platform: "x", re: /twq\(\s*['"](?:config|init)['"]\s*,\s*['"]([a-z0-9]{5,8})['"]/gi },
  { platform: "linkedin", re: /_linkedin_partner_id\s*=\s*['"]?(\d{4,10})/g },
  { platform: "linkedin", re: /px\.ads\.linkedin\.com\/collect\/?\?[^"'\s<>]*?\bpid=(\d{4,10})/g },
  { platform: "microsoft", re: /\bti\s*:\s*['"]?(\d{5,12})['"]?\s*[,}][^;]{0,120}?(?:uetq|enableAutoSpaTracking|q\s*:)/g },
  { platform: "microsoft", re: /bat\.bing\.com\/action\/0\?[^"'\s<>]*?\bti=(\d{5,12})/g },
  { platform: "gtm", re: /\b(GTM-[A-Z0-9]{5,9})\b/g },
  { platform: "ga4", re: /\b(G-[A-Z0-9]{8,12})\b/g },
  { platform: "google_ads", re: /\b(AW-\d{8,12})\b/g },
  { platform: "google_tag", re: /\b(GT-[A-Z0-9]{6,10})\b/g },
  { platform: "amazon", re: /amazon-adsystem\.com\/(?:iu3|iui3)\?[^"'\s<>]*?\bpid=([a-f0-9-]{20,40})/gi },
];

export const PLATFORM_LABEL: Record<string, string> = {
  meta: "Meta pixel",
  tiktok: "TikTok pixel",
  snap: "Snap pixel",
  pinterest: "Pinterest tag",
  reddit: "Reddit pixel",
  x: "X (Twitter) pixel",
  linkedin: "LinkedIn Insight tag",
  microsoft: "Microsoft UET tag",
  gtm: "Google Tag Manager",
  ga4: "GA4",
  google_ads: "Google Ads",
  google_tag: "Google tag",
  amazon: "Amazon Ads pixel",
};

export function findTagIds(text: string, where: string): { platform: string; id: string; where: string }[] {
  if (!text) return [];
  const t = text.replace(/\\\//g, "/").replace(/\\"/g, '"');
  const out: { platform: string; id: string; where: string }[] = [];
  const seen = new Set<string>();
  for (const { platform, re } of PATTERNS) {
    for (const m of t.matchAll(re)) {
      const id = m[1];
      const key = `${platform}:${id}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ platform, id, where });
      }
    }
  }
  return out;
}

/** Merge raw hits into sightings: one entry per (platform, id) with every place it was found. */
export function mergeSightings(hits: { platform: string; id: string; where: string }[]): TagSighting[] {
  const map = new Map<string, TagSighting>();
  for (const h of hits) {
    const key = `${h.platform}:${h.id}`;
    const s = map.get(key) ?? { platform: h.platform, id: h.id, where: [] };
    if (!s.where.includes(h.where)) s.where.push(h.where);
    map.set(key, s);
  }
  const order = Object.keys(PLATFORM_LABEL);
  return [...map.values()].sort((a, b) => order.indexOf(a.platform) - order.indexOf(b.platform) || a.id.localeCompare(b.id));
}

import type { AdActivity, MetaAdActivity, RawSignals } from "./types";

/** Fact sentences for ad activity (public ad libraries). Counts only: no spend is public. */

export const FORMAT_LABEL: Record<string, string> = {
  IMAGE: "Image",
  VIDEO: "Video",
  CAROUSEL: "Carousel",
  DCO: "Dynamic creative",
  DPA: "Catalog (DPA)",
  MULTI_IMAGES: "Multi-image",
  MULTI_MEDIUM: "Mixed media",
  TEXT: "Text",
  unknown: "Unknown",
};

export const LANDING_LABEL: Record<string, string> = {
  brand: "Brand's site",
  amazon: "Amazon",
  other: "Other sites",
  none: "No link",
};

export function formatLabel(f: string): string {
  return FORMAT_LABEL[f] ?? f.charAt(0) + f.slice(1).toLowerCase().replace(/_/g, " ");
}

/** Active Meta ads: the Ad Library's own count for the page, 0 when no matching page has ads, else null. */
export function metaActive(m: MetaAdActivity): number | null {
  if (m.outcome === "no_ads_found") return 0;
  if (m.active_ads_reported !== null) return m.active_ads_reported;
  return m.cards_parsed || null;
}

export function landingPct(m: MetaAdActivity, kind: string): number | null {
  const n = Object.values(m.landing_split).reduce((a, b) => a + b, 0);
  return n ? Math.round((1000 * (m.landing_split[kind] ?? 0)) / n) / 10 : null;
}

/** Google count for a format/platform key: "~300" when the Transparency Center gave a range. */
export function googleCount(g: AdActivity["google"], key: string, v: number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  return `${g.approximate?.includes(key) ? "~" : ""}${v.toLocaleString("en-US")}`;
}

/** The Transparency Center's own count text ("~200 ads"), else the range it returned. */
export function googleTotal(g: AdActivity["google"]): string {
  if (g.ad_count_text) return g.ad_count_text;
  if (g.ad_count_min !== null && g.ad_count_max !== null && g.ad_count_min !== g.ad_count_max) {
    return `${g.ad_count_min.toLocaleString("en-US")}–${g.ad_count_max.toLocaleString("en-US")} ads`;
  }
  return `${(g.ad_count_max ?? 0).toLocaleString("en-US")} ads`;
}

export function googleFound(a: AdActivity): boolean | null {
  const g = a.google;
  if (g.status !== "ok") return null;
  return (g.ad_count_max ?? 0) > 0;
}

function metaPixelOnSite(raw: RawSignals): boolean {
  const px = raw.storefront.meta_pixel_audit;
  return px.pixel_ids_found.length > 0 || px.fbevents_script_loaded || !!raw.ad_channels?.some((c) => c.channel === "Meta");
}

function googleAdsTagOnSite(raw: RawSignals): boolean {
  return raw.storefront.google_tag_ids.some((t) => t.startsWith("AW-")) || !!raw.ad_channels?.some((c) => c.channel === "Google Ads");
}

function n(v: number): string {
  return v.toLocaleString("en-US");
}

/** Headline facts, one sentence each. */
export function adFacts(raw: RawSignals): string[] {
  const a = raw.ad_activity;
  if (!a) return [];
  const m = a.meta;
  const g = a.google;
  const out: string[] = [];

  const active = metaActive(m);
  if (m.outcome === "page_found" || m.outcome === "advertiser_cards_only") {
    const parts = [`${n(active ?? 0)} active Meta ads${m.page_name ? ` (page "${m.page_name}")` : ""}`];
    if (m.new_last_30d !== null) parts.push(`${m.new_last_30d} of ${m.cards_parsed} parsed started in the last 30 days`);
    const amz = landingPct(m, "amazon");
    if (amz !== null) parts.push(`${amz}% link to Amazon`);
    out.push(parts.join("; ") + ".");
  } else if (m.outcome === "no_ads_found") {
    out.push("0 active Meta ads found from a page matching the brand name or domain.");
  } else {
    out.push(`Meta Ad Library: no data (${m.outcome.replace(/_/g, " ")}).`);
  }

  if (active !== null) {
    const pixel = metaPixelOnSite(raw);
    if (pixel && active === 0) out.push("Meta pixel found on the site; 0 active Meta ads.");
    else if (!pixel && active > 0) out.push(`${n(active)} active Meta ads; no Meta pixel observed on the site visit.`);
  }

  const found = googleFound(a);
  if (found === null) {
    out.push("Google Ads Transparency Center: no data.");
  } else if (found) {
    const fmt = Object.entries(g.formats)
      .filter(([, v]) => v)
      .map(([k, v]) => `${googleCount(g, k, v)} ${k}`)
      .join(", ");
    out.push(
      `Google: ${googleTotal(g)} pointing to ${g.domain}${fmt ? ` (${fmt})` : ""}${g.platforms.shopping ? `, ${googleCount(g, "shopping", g.platforms.shopping)} on Shopping` : ""}${
        g.last_shown ? `; last shown ${g.last_shown}` : ""
      }.`,
    );
  } else {
    out.push(`Google: 0 ads pointing to ${g.domain} in the Transparency Center.`);
  }
  if (found === false && googleAdsTagOnSite(raw)) out.push("Google Ads tag found on the site; 0 Google ads pointing to the domain.");
  return out;
}

/** Batch / CSV cells. */
export function adCells(raw: RawSignals | undefined) {
  const a = raw?.ad_activity ?? null;
  if (!a) return { has: false, metaActive: null, metaNew30: null, metaParsed: null, metaAmazonPct: null, google: null as boolean | null, googleText: null as string | null };
  return {
    has: true,
    metaActive: metaActive(a.meta),
    metaNew30: a.meta.new_last_30d,
    metaParsed: a.meta.cards_parsed,
    metaAmazonPct: landingPct(a.meta, "amazon"),
    google: googleFound(a),
    googleText: a.google.status === "ok" ? googleTotal(a.google) : null,
  };
}

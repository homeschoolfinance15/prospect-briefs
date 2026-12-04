import type { AmazonSearch, AmazonSlot } from "./types";

/** Facts from one logged-out amazon.com search for the brand's own name. Counts only: no spend or bids are visible. */

export const AMAZON_NOTE = "One search at one moment; sponsored slots rotate. No spend or bids are visible.";

export const KIND_LABEL: Record<AmazonSlot["kind"], string> = {
  product: "Sponsored product",
  top_banner: "Top banner",
  video: "Video",
  carousel: "Carousel",
  brand_unit: "Brand ad",
};

export const SOURCE_LABEL: Record<AmazonSlot["brand_source"], string> = {
  card: "brand on the card",
  title: "brand at the start of the title",
  banner: "brand logo on the ad",
  product_page: "product page byline",
  none: "",
};

export function amazonOk(z: AmazonSearch | null | undefined): z is AmazonSearch {
  return !!z && (z.outcome === "found" || z.outcome === "not_found");
}

/** Short status for tables and CSV: never 0 when the search didn't run or was blocked. */
export function amazonStatus(z: AmazonSearch | null | undefined): string | null {
  if (!z) return null;
  switch (z.outcome) {
    case "found":
      return "found";
    case "not_found":
      return "not found";
    case "blocked":
      return "blocked";
    default:
      return "no data";
  }
}

export function topBannerText(z: AmazonSearch): string {
  switch (z.top_banner) {
    case "brand":
      return "Theirs";
    case "competitor":
      return z.top_banner_brand ? `Competitor (${z.top_banner_brand})` : "Competitor";
    case "unknown":
      return "Brand unclear";
    default:
      return "None shown";
  }
}

/** Batch cells: "theirs/total" and competitor count, with text for blocked / not found / no data. */
export function amazonCells(z: AmazonSearch | null | undefined) {
  if (!z) return { has: false, ownText: null as string | null, ownSort: null as number | null, competitors: null as number | null, compText: null as string | null };
  if (!amazonOk(z)) {
    const s = amazonStatus(z);
    return { has: true, ownText: s, ownSort: null, competitors: null, compText: s };
  }
  const own = z.outcome === "found" ? `${z.sponsored_brand}/${z.sponsored_total}` : "not found";
  return {
    has: true,
    ownText: own,
    ownSort: z.outcome === "found" && z.sponsored_total ? z.sponsored_brand / z.sponsored_total : null,
    competitors: z.competitors.length,
    compText: String(z.competitors.length),
  };
}

/** One sentence per fact, for the page header card and the Markdown export. */
export function amazonFacts(z: AmazonSearch | null | undefined): string[] {
  if (!z) return [];
  if (z.outcome === "blocked") return ["Amazon showed a captcha or error page; the search wasn't read."];
  if (!amazonOk(z)) return ["Amazon search: no data."];
  const out: string[] = [];
  const q = `"${z.query}"`;
  if (z.outcome === "not_found") {
    out.push(`No result or sponsored slot on page 1 of the Amazon search for ${q} is from the brand.`);
  } else {
    out.push(`${z.sponsored_brand} of ${z.sponsored_total} sponsored slots on page 1 of the Amazon search for ${q} are the brand's own.`);
  }
  if (z.competitors.length) {
    out.push(
      `${z.competitors.length} competitor brand${z.competitors.length === 1 ? "" : "s"} hold${z.competitors.length === 1 ? "s" : ""} ${z.sponsored_competitor} sponsored slot${z.sponsored_competitor === 1 ? "" : "s"}: ${z.competitors
        .slice(0, 6)
        .map((c) => `${c.name} (${c.slots})`)
        .join(", ")}${z.competitors.length > 6 ? ", …" : ""}.`,
    );
  } else {
    out.push("No competitor brand identified in the sponsored slots.");
  }
  if (z.sponsored_unknown) out.push(`${z.sponsored_unknown} sponsored slot${z.sponsored_unknown === 1 ? "" : "s"} with no identifiable brand.`);
  out.push(`Top banner: ${topBannerText(z).toLowerCase()}.`);
  if (z.organic_top10_total) out.push(`${z.organic_top10_brand} of the top ${z.organic_top10_total} organic results are the brand's.`);
  return out;
}

export function amazonContext(z: AmazonSearch): string {
  return [z.searched_at_et, z.location ? `delivering to ${z.location}` : null, z.logged_out ? "logged out" : null].filter(Boolean).join(" · ");
}

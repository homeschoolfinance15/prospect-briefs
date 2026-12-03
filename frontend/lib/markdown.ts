import { catalogSource, fitLabel, longDate, money, num, pct } from "./format";
import { computeRoas, describeAssumptions, formatRoas, profitPer1000, ROAS_LEVELS, thresholdComparison, type RoasAssumptions, type SiteInputs } from "./roas";
import { hasBrief, vendorsOf, type BriefRecord } from "./types";

function eidNote(px: BriefRecord["raw_signals"]["storefront"]["meta_pixel_audit"]): string {
  const pv = (px.pings ?? []).filter((p) => p.event === "PageView" && p.page === "home");
  if (pv.length < 2) return "";
  const ids = pv.map((p) => p.event_id ?? "none");
  return ` (event IDs: ${ids.join(", ")}; ${new Set(ids).size} distinct)`;
}

function list(items: string[] | undefined): string {
  return (items ?? []).length ? (items ?? []).map((i) => `- ${i}`).join("\n") : "- _None_";
}

export function briefToMarkdown(record: BriefRecord): string {
  const raw = record.raw_signals;
  const c = raw.catalog;
  const s = raw.storefront;
  const d = raw.derived;
  const px = s.meta_pixel_audit;
  const b = hasBrief(record.brief_data) ? record.brief_data : null;
  const out: string[] = [];

  out.push(`# ${record.brand_name}: prospect brief`);
  out.push(`${record.domain} · ${s.platform} · ${catalogSource(c.catalog_method)} · collected ${longDate(raw.collected_at)}`);

  if (b) {
    out.push(`\n## Verdict: ${b.laurence_fit_score}/10, ${fitLabel(b.laurence_fit_score)} (${b.martech_maturity_stage})`);
    out.push(b.executive_summary);
    out.push(`\n**Why this score:** ${b.laurence_fit_rationale}`);
  } else {
    out.push(`\n_No AI verdict yet: collected data only._`);
  }

  out.push(`\n## Key numbers`);
  out.push(
    list([
      `Products: ${num(c.sku_count ?? c.sku_count_estimate)}${c.sku_count === null && c.sku_count_estimate !== null ? " (sitemap estimate)" : ""}`,
      `Price: median ${money(c.price_median, c.currency)} (range ${money(c.price_min, c.currency)} – ${money(c.price_max, c.currency)})`,
      `Free shipping at: ${s.free_shipping_threshold === null ? "not found" : money(s.free_shipping_threshold)}${d.shipping_threshold_to_median_price_ratio !== null ? ` (${d.shipping_threshold_to_median_price_ratio}× median price)` : ""}`,
      `Variants on sale: ${pct(c.pct_variants_on_sale)} (median markdown ${pct(c.median_discount_pct)})`,
      `New products last 90 days: ${num(c.new_skus_last_90d)} vs ${num(c.new_skus_prev_90d)} before`,
      `Meta pixel IDs: ${px.pixel_ids_found.join(", ") || "not observed"}; PageView events on homepage load: ${px.pageview_fires_on_load}${eidNote(px)}`,
      `First-party tracking endpoint: ${s.first_party_tracking.detected ? s.first_party_tracking.subdomains.join(", ") || "found" : "not observed"}`,
      `Attribution tools: ${d.attribution_stack.filter((t) => !t.startsWith("First-party")).join(", ") || "not observed"}`,
    ]),
  );

  if (raw.ad_channels) {
    out.push(`\n## Ad channels`);
    out.push(raw.ad_channels.length ? `Tracking tags found for: ${raw.ad_channels.map((c) => c.channel).join(", ")}.` : "No ad-platform tags found.");
    for (const c of raw.ad_channels) out.push(`- **${c.channel}**: ${c.evidence.slice(0, 3).join("; ")}`);
  }
  if (raw.amazon) {
    const a = raw.amazon;
    out.push(`\n## Amazon signals (${a.signal_count})`);
    const rows: [string, string[]][] = [
      ["Amazon ad tags", a.ad_tags],
      ["Amazon Attribution links", a.attribution_links],
      ["Buy with Prime", a.buy_with_prime],
      ["Links to Amazon", a.store_links],
      ["ASINs", a.asins],
      ["Amazon text", a.text_mentions],
      ["Where-to-buy widgets", a.where_to_buy],
    ];
    const found = rows.filter(([, v]) => v.length);
    out.push(found.length ? found.map(([k, v]) => `- ${k}: ${v.slice(0, 5).join(", ")}`).join("\n") : "- None found on the brand's own pages.");
    out.push("- amazon.com itself was not checked.");
  }

  if (b) {
    out.push(`\n## Profit signals\n${list(b.unit_economics_and_margin_signals)}`);
    out.push(`\n## Call prep\n${b.discovery_questions_for_founders.map((q, i) => `${i + 1}. ${q}`).join("\n")}`);
    out.push(`\n### Likely objections\n${list(b.likely_sales_objections)}`);
    out.push(
      `\n### Back-of-envelope math\n${list(b.back_of_envelope_pitch_math.assumptions)}\n\n**Opportunity:** ${b.back_of_envelope_pitch_math.estimated_opportunity_note}`,
    );
  }

  const vendors = vendorsOf(s);
  const cls = new Map((b?.discovered_tools_breakdown ?? []).map((t) => [t.tool_or_domain.toLowerCase(), t]));
  out.push(`\n## Vendors the storefront contacts (${vendors.length})`);
  if (vendors.length) {
    out.push(`| Vendor | Domain | Category | Requests |\n|---|---|---|---|`);
    for (const v of vendors) {
      const t = cls.get(v.domain.toLowerCase());
      out.push(`| ${t?.vendor ?? "?"} | \`${v.domain}\` | ${t?.category ?? "unclassified"} | ${v.requests} |`);
    }
  } else {
    out.push("- _No third-party vendors observed._");
  }

  if (b) out.push(`\n## Where this might be wrong\n${list(b.where_this_brief_might_be_wrong)}`);
  out.push(`\n## Data gaps\n${list(raw.data_gaps)}`);
  return out.join("\n") + "\n";
}

/** Break-even ROAS section with the assumptions used (appended by the copy button). */
export function roasMarkdown(site: SiteInputs, a: RoasAssumptions, aov: number | null): string {
  const out = ["", "## Break-even ROAS (calculator)"];
  if (!aov || aov <= 0) return [...out, "- No average order value available."].join("\n") + "\n";
  const inputs = { discountPct: site.discountPct, freeShippingThreshold: site.freeShippingThreshold };
  const r = computeRoas(aov, inputs, a);
  out.push(
    `- From the site: average order value $${aov.toFixed(2)}${aov === site.aov ? " (catalog median price)" : " (edited)"}; average discount ${site.discountPct ?? 0}%; free-shipping threshold ${site.freeShippingThreshold === null ? "not found" : site.freeShippingThreshold === 0 ? "every order" : "$" + site.freeShippingThreshold.toFixed(2)}`,
    `- Assumptions: ${describeAssumptions(a)}; shipping: ${r.shippingReason}`,
    `- Break-even ROAS ≈ ${formatRoas(r)} at these assumptions; contribution $${r.contribution.toFixed(2)} per order on $${r.collected.toFixed(2)} collected (${(r.margin * 100).toFixed(1)}% margin)`,
    `- Profit per $1,000 of ad spend: ${ROAS_LEVELS.map((x) => {
      const p = Math.round(profitPer1000(r.margin, x));
      return `${x}× → ${p < 0 ? "−" : "+"}$${Math.abs(p).toLocaleString("en-US")}`;
    }).join(", ")}`,
  );
  const cmp = thresholdComparison(inputs, a);
  if (cmp) out.push(`- Break-even ROAS just under the threshold: ${formatRoas(cmp.under)}; just over: ${formatRoas(cmp.over)}`);
  return out.join("\n") + "\n";
}

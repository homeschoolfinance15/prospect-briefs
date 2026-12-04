import { adFacts, formatLabel, googleCount, googleTotal, LANDING_LABEL } from "./ad-activity";
import { AMAZON_NOTE, amazonContext, amazonFacts, KIND_LABEL } from "./amazon-search";
import { catalogSource, longDate, money, num, pct } from "./format";
import { explainRoas, explanationLines, formatRoas, thresholdComparison, type RoasAssumptions, type SiteInputs } from "./roas";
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
    out.push(`\n## AI summary (${b.martech_maturity_stage})`);
    out.push(b.executive_summary);
  } else {
    out.push(`\n_No AI brief yet: collected data only._`);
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

  out.push(...amazonSearchMarkdown(record));
  out.push(...adActivityMarkdown(record));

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

function amazonSearchMarkdown(record: BriefRecord): string[] {
  const z = record.raw_signals.amazon_search;
  const out = ["\n## Amazon search for the brand's name"];
  if (!z) {
    out.push("- Not collected for this brief.");
    return out;
  }
  if (z.outcome !== "found" && z.outcome !== "not_found") {
    out.push(list([...amazonFacts(z), ...z.data_gaps]));
    return out;
  }
  out.push(`_Searched "${z.query}" on amazon.com, page 1 · ${amazonContext(z)}. ${AMAZON_NOTE}_`);
  out.push(list(amazonFacts(z)));
  out.push(`- Amazon brand: ${z.amazon_brand ?? "unconfirmed"}${z.amazon_brand && !z.brand_confirmed ? " (unconfirmed)" : ""}${z.brand_match ? ` (${z.brand_match})` : ""}`);
  const sp = z.slots.filter((s) => s.sponsored);
  if (sp.length) {
    out.push("\nSponsored slots, in page order:");
    out.push(
      sp
        .map(
          (s) =>
            `${s.position}. ${KIND_LABEL[s.kind]}: ${s.brand ?? "brand not shown"} (${s.classification === "brand" ? "theirs" : s.classification})${s.title ? `: ${s.title}` : ""}`,
        )
        .join("\n"),
    );
  }
  return out;
}

function adActivityMarkdown(record: BriefRecord): string[] {
  const raw = record.raw_signals;
  const a = raw.ad_activity;
  const out = ["\n## Ad activity"];
  if (!a) {
    out.push("- Not collected for this brief.");
    return out;
  }
  out.push(`_Meta Ad Library and Google Ads Transparency Center, US, collected ${longDate(a.collected_at)}. Counts only: no spend is public for these ads._`);
  out.push(list(adFacts(raw)));
  const m = a.meta;
  if (m.cards_parsed) {
    const share = (o: Record<string, number>, label: (k: string) => string) => {
      const n = Object.values(o).reduce((x, y) => x + y, 0);
      return Object.entries(o)
        .filter(([, v]) => v)
        .map(([k, v]) => `${label(k)} ${v} (${Math.round((100 * v) / n)}%)`)
        .join(", ");
    };
    out.push(`\n**Meta** (page ${m.page_name ?? "?"}${m.page_id ? `, ID ${m.page_id}` : ""}; ${m.cards_parsed} ads parsed)`);
    out.push(
      list([
        `Median days running: ${m.median_days_running ?? "—"}; age buckets: ${Object.entries(m.age_buckets)
          .map(([k, v]) => `${k} ${v}`)
          .join(", ")}`,
        `Landing: ${share(m.landing_split, (k) => LANDING_LABEL[k] ?? k)}`,
        `Formats: ${share(m.formats, formatLabel)}`,
        `Offer terms in copy: ${Object.entries(m.offers).map(([k, v]) => `${k} ${v}`).join(", ") || "none found"}`,
        ...(m.other_matching_pages.length ? [`Other pages matching the name or domain (not counted): ${m.other_matching_pages.join(", ")}`] : []),
        ...m.notes.filter((x) => !x.startsWith("Active ads in the US") && !x.startsWith("Ages, formats")),
      ]),
    );
    if (m.longest_running.length) {
      out.push("\nLongest-running:");
      out.push(
        list(
          m.longest_running.map(
            (x) => `${x.days_running} days (since ${x.started_on}), ${formatLabel(x.format ?? "unknown")}, → ${x.landing_domain ?? "no link"}: "${x.text.slice(0, 140)}"`,
          ),
        ),
      );
    }
  }
  const g = a.google;
  if (g.status === "ok" && (g.ad_count_max ?? 0) > 0) {
    out.push(`\n**Google** (${googleTotal(g)} pointing to ${g.domain})`);
    out.push(
      list([
        `Formats: ${Object.entries(g.formats).map(([k, v]) => `${k} ${googleCount(g, k, v)}`).join(", ")}`,
        `Platforms: ${Object.entries(g.platforms).map(([k, v]) => `${k} ${googleCount(g, k, v)}`).join(", ")}`,
        `Advertisers (first ${g.sample_size} ads): ${g.advertisers.map((x) => `${x.name}${x.verified ? " (verified)" : ""} ${x.ads_in_sample}`).join(", ")}`,
        `Most recent last-shown date: ${g.last_shown ?? "—"}`,
      ]),
    );
  }
  return out;
}

/** Break-even ROAS section with the assumptions used (appended by the copy button). */
export function roasMarkdown(site: SiteInputs, a: RoasAssumptions, aov: number | null): string {
  const out = ["", "## Break-even ROAS (calculator)"];
  if (!aov || aov <= 0) return [...out, "- No average order value available."].join("\n") + "\n";
  const ex = explainRoas(site, a, aov);
  out.push(`Break-even ROAS ≈ ${formatRoas(ex.result)} at these assumptions. Computed from the inputs below, not from the brand's actual costs.`, "");
  out.push(...explanationLines(ex).map((l) => (l.startsWith("  ") ? `  - ${l.trim()}` : `- ${l}`)));
  const cmp = thresholdComparison({ discountPct: site.discountPct, freeShippingThreshold: site.freeShippingThreshold }, a);
  if (cmp) out.push(`- At the free-shipping threshold: just under it ${formatRoas(cmp.under)}, just over it ${formatRoas(cmp.over)}`);
  return out.join("\n") + "\n";
}

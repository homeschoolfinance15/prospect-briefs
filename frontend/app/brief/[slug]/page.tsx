import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { AnalyzeButton, CopyMarkdownButton } from "@/components/BriefClient";
import RoasCalculator from "@/components/RoasCalculator";
import type { SiteInputs } from "@/lib/roas";
import { Bullets, Card, Labeled, Notice, Pill, Section, Stat, type Tone } from "@/components/ui";
import { getBrief } from "@/lib/briefs";
import { catalogSource, dateTime, longDate, money, num, pct, stageParts } from "@/lib/format";
import { AMAZON_NOTE, amazonContext, amazonFacts, KIND_LABEL as SLOT_KIND_LABEL, SOURCE_LABEL, topBannerText } from "@/lib/amazon-search";
import { adFacts, formatLabel, googleCount, googleTotal, LANDING_LABEL, metaActive, NEW_ADS_CAVEAT } from "@/lib/ad-activity";
import { briefToMarkdown } from "@/lib/markdown";
import { hasBrief, vendorsOf, type AdActivity, type AmazonSlot, type BriefRecord, type FounderBrief, type PixelPing, type RawSignals, type VendorHit } from "@/lib/types";


export const dynamic = "force-dynamic";

export default async function BriefPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { record, error } = await getBrief(slug);
  if (!record) {
    if (error) {
      return (
        <div className="mx-auto max-w-5xl space-y-4">
          <BackLink />
          <Notice tone="bad">{error}</Notice>
        </div>
      );
    }
    notFound();
  }

  const raw = record.raw_signals;
  const brief = hasBrief(record.brief_data) ? record.brief_data : null;

  return (
    <div className="mx-auto max-w-5xl space-y-12">
      <Header record={record} markdown={briefToMarkdown(record)} roas={{ slug: record.slug, site: siteInputs(raw) }} />
      <AiBrief slug={record.slug} brief={brief} />
      <KeyNumbers raw={raw} />
      <AmazonChannels raw={raw} />
      <AmazonSearchSection raw={raw} />
      <AdActivitySection record={record} />
      <ProfitSignals raw={raw} brief={brief} />
      <BreakEven slug={record.slug} site={siteInputs(raw)} />
      <Tracking raw={raw} brief={brief} />
      <CallPrep brief={brief} />
      <Caveats raw={raw} brief={brief} />
      <RawData record={record} />
    </div>
  );
}

// --------------------------------------------------------------------------- //
// Header + AI brief
// --------------------------------------------------------------------------- //
function BackLink() {
  return (
    <Link href="/" className="text-sm text-subtle hover:text-fg">
      ← All briefs
    </Link>
  );
}

function siteInputs(raw: RawSignals): SiteInputs {
  return {
    aov: raw.catalog.price_median,
    discountPct: raw.catalog.median_discount_pct,
    freeShippingThreshold: raw.storefront.free_shipping_threshold,
  };
}

function BreakEven({ slug, site }: { slug: string; site: SiteInputs }) {
  return (
    <Section n={5} title="Break-even ROAS" lede="What ROAS the median order needs to break even, at assumptions you set. Calculated in your browser.">
      <RoasCalculator slug={slug} site={site} />
    </Section>
  );
}

function Header({ record, markdown, roas }: { record: BriefRecord; markdown: string; roas: { slug: string; site: SiteInputs } }) {
  const raw = record.raw_signals;
  const resolved = raw.resolved_domain && raw.resolved_domain !== record.domain ? raw.resolved_domain : null;
  const meta = [raw.storefront.platform, catalogSource(raw.catalog.catalog_method), `Collected ${longDate(raw.collected_at)}`];
  return (
    <header className="space-y-3">
      <BackLink />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{record.brand_name}</h1>
          <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
            <a
              href={`https://${record.domain}`}
              target="_blank"
              rel="noreferrer"
              className="font-medium text-accent hover:underline"
            >
              {record.domain} ↗
            </a>
            {resolved ? <span className="text-subtle">→ {resolved}</span> : null}
            {meta.map((m) => (
              <span key={m} className="before:mr-2 before:text-subtle before:content-['·']">
                {m}
              </span>
            ))}
          </p>
        </div>
        <CopyMarkdownButton markdown={markdown} roas={roas} />
      </div>
    </header>
  );
}

function AiBrief({ slug, brief }: { slug: string; brief: FounderBrief | null }) {
  if (!brief) {
    return (
      <Card className="border-dashed p-6">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="max-w-xl">
            <h2 className="text-lg font-semibold">No AI brief yet</h2>
            <p className="mt-1 text-[15px] leading-relaxed text-muted">
              Everything below was collected from the brand&apos;s public storefront. Add a free Gemini key to get a
              plain-English summary, every vendor named and categorized, and a call-prep sheet.
            </p>
          </div>
          <div className="shrink-0">
            <AnalyzeButton slug={slug} />
          </div>
        </div>
      </Card>
    );
  }
  const stage = stageParts(brief.martech_maturity_stage);
  return (
    <Card className="overflow-hidden">
      <div className="grid grid-cols-1 gap-6 p-6 md:grid-cols-[200px_1fr]">
        <div className="space-y-2 md:border-r md:border-line md:pr-6">
          <div className="text-xs font-medium text-subtle">Martech stage (AI read)</div>
          {stage.n !== null ? (
            <div className="flex items-baseline gap-1">
              <span className="text-6xl font-semibold tabular-nums tracking-tight">{stage.n}</span>
              <span className="text-lg text-subtle">of 3</span>
            </div>
          ) : null}
          <div className="text-sm font-semibold">{stage.name}</div>
        </div>
        <div className="min-w-0 space-y-4">
          <div>
            <div className="mb-1 text-xs font-medium text-subtle">Summary</div>
            <p className="text-[15px] leading-relaxed">
              <Labeled text={brief.executive_summary} />
            </p>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-sunken/60 px-6 py-3">
        <span className="text-xs text-subtle">
          Written by {brief._meta?.model ?? "LLM"}
          {brief._meta?.generated_at ? ` · ${dateTime(brief._meta.generated_at)}` : ""} · tags mark{" "}
          <span className="text-accent">facts</span>, <span className="text-good">math</span> and{" "}
          <span className="text-warn">hypotheses</span>
        </span>
        <AnalyzeButton slug={slug} label="Re-run AI brief" compact />
      </div>
    </Card>
  );
}

// --------------------------------------------------------------------------- //
// Key numbers
// --------------------------------------------------------------------------- //
function KeyNumbers({ raw }: { raw: RawSignals }) {
  const c = raw.catalog;
  const s = raw.storefront;
  const d = raw.derived;
  const vendors = vendorsOf(s);
  const ratio = d.shipping_threshold_to_median_price_ratio;
  const products = c.sku_count ?? c.sku_count_estimate;
  const attribution = d.attribution_stack.map((t) => (t.startsWith("First-party") ? "1st-party endpoint" : t));
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <Stat
        label="Products"
        value={products === null ? "—" : `${c.sku_count === null ? "~" : ""}${num(products)}`}
        hint={
          c.sku_count !== null
            ? `${num(c.variant_count)} variants`
            : c.sku_count_estimate !== null
              ? "estimated from sitemap"
              : "catalog not reachable"
        }
      />
      <Stat
        label="Median price"
        value={money(c.price_median, c.currency)}
        hint={c.price_min !== null ? `${money(c.price_min, c.currency)} – ${money(c.price_max, c.currency)}` : undefined}
      />
      <Stat
        label="Free shipping at"
        value={
          s.free_shipping_threshold === null
            ? "Not found"
            : s.free_shipping_threshold === 0
              ? "Every order"
              : money(s.free_shipping_threshold)
        }
        hint={ratio !== null ? `${ratio.toFixed(2)}× the median price` : undefined}
      />
      <Stat
        label="Variants on sale"
        value={pct(c.pct_variants_on_sale)}
        hint={c.median_discount_pct ? `median markdown ${c.median_discount_pct}%` : undefined}
      />
      <Stat
        label="New products, last 90 days"
        value={c.new_skus_last_90d === null ? "—" : num(c.new_skus_last_90d)}
        hint={c.new_skus_prev_90d !== null ? `vs ${c.new_skus_prev_90d} in the 90 days before` : "needs the full catalog"}
      />
      <Stat
        label="Ad channels tagged"
        value={raw.ad_channels ? num(raw.ad_channels.length) : "—"}
        hint={raw.ad_channels ? raw.ad_channels.map((c) => c.channel).join(", ") || "none found" : "not in this brief"}
      />
      <Stat
        label="Amazon signals"
        value={raw.amazon ? num(raw.amazon.signal_count) : "—"}
        hint={raw.amazon ? raw.amazon.signals.join(", ") || "none found" : "not in this brief"}
      />
      <Stat
        label="Marketing vendors"
        value={num(vendors.length)}
        hint={attribution.length ? attribution.join(" + ") : "attribution tools: not observed"}
      />
    </div>
  );
}

// --------------------------------------------------------------------------- //
// 01 Amazon & ad channels
// --------------------------------------------------------------------------- //
function AmazonChannels({ raw }: { raw: RawSignals }) {
  const a = raw.amazon;
  const channels = raw.ad_channels;
  if (!a || !channels) {
    return (
      <Section n={1} title="Amazon & ad channels" lede="Amazon presence and ad-platform tags on the brand's own pages.">
        <Notice>Not part of this brief (saved by an earlier version). Create the brief again to add Amazon and ad-channel data.</Notice>
      </Section>
    );
  }
  const rows: { label: string; items: string[] }[] = [
    { label: "Amazon ad tags", items: a.ad_tags },
    { label: "Amazon Attribution links", items: a.attribution_links },
    { label: "Buy with Prime", items: a.buy_with_prime },
    { label: "Links to Amazon", items: a.store_links },
    { label: "ASINs in links", items: a.asins },
    { label: "Amazon text on the page", items: a.text_mentions },
    { label: "Where-to-buy widgets", items: a.where_to_buy },
  ];
  return (
    <Section n={1} title="Amazon & ad channels" lede="Amazon presence and ad-platform tags on the brand's own pages.">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card className="min-w-0 p-5">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <div className="text-sm font-semibold">Amazon</div>
            <span className="text-xs text-subtle">{a.signal_count} of 6 signal types found</span>
          </div>
          {a.signal_count ? (
            <dl className="space-y-3">
              {rows
                .filter((r) => r.items.length)
                .map((r) => (
                  <div key={r.label}>
                    <dt className="text-xs font-medium text-subtle">
                      {r.label} <span className="font-normal">· {r.items.length}</span>
                    </dt>
                    <dd className="mt-0.5 space-y-0.5">
                      {r.items.slice(0, 5).map((it) => (
                        <div key={it} className="break-words font-mono text-xs text-muted">
                          {it}
                        </div>
                      ))}
                    </dd>
                  </div>
                ))}
            </dl>
          ) : (
            <p className="text-[15px] text-muted">No Amazon ad tags, links, Buy with Prime or Amazon text in the scanned pages.</p>
          )}
          <p className="mt-3 border-t border-line pt-2 text-xs text-subtle">amazon.com itself was not checked.</p>
        </Card>
        <Card className="min-w-0 p-5">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <div className="text-sm font-semibold">Ad channels</div>
            <span className="text-xs text-subtle">{channels.length} tagged</span>
          </div>
          {channels.length ? (
            <>
              <p className="mb-3 text-[15px]">
                Tracking tags found for: <span className="font-medium">{channels.map((c) => c.channel).join(", ")}</span>.
              </p>
              <dl className="space-y-2.5">
                {channels.map((c) => (
                  <div key={c.channel}>
                    <dt className="text-xs font-medium text-subtle">{c.channel}</dt>
                    <dd className="mt-0.5 space-y-0.5">
                      {c.evidence.slice(0, 3).map((e) => (
                        <div key={e} className="break-words font-mono text-xs text-muted">
                          {e}
                        </div>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          ) : (
            <p className="text-[15px] text-muted">No requests to ad platforms during the homepage + product page visit.</p>
          )}
        </Card>
      </div>
    </Section>
  );
}

// --------------------------------------------------------------------------- //
// 02 Amazon search for the brand's name
// --------------------------------------------------------------------------- //
const AMAZON_TITLE = "Amazon search for the brand's name";
const AMAZON_LEDE = "Who holds the sponsored slots when a shopper searches the brand's own name on amazon.com (page 1).";

const SLOTS_SHOWN = 12;

const SLOT_TONE: Record<AmazonSlot["classification"], { bar: string; tone: Tone; label: string }> = {
  brand: { bar: "bg-good", tone: "good", label: "Theirs" },
  competitor: { bar: "bg-bad", tone: "bad", label: "Competitor" },
  unknown: { bar: "bg-line-strong", tone: "neutral", label: "Unknown" },
};

function AmazonSearchSection({ raw }: { raw: RawSignals }) {
  const z = raw.amazon_search;
  if (!z) {
    return (
      <Section n={2} title={AMAZON_TITLE} lede={AMAZON_LEDE}>
        <Notice>
          The Amazon search wasn&apos;t run for this brief (the step was skipped, or the brief predates it). Create the brief
          again to add it.
        </Notice>
      </Section>
    );
  }
  if (z.outcome === "blocked" || z.outcome === "error" || z.outcome === "not_run") {
    return (
      <Section n={2} title={AMAZON_TITLE} lede={AMAZON_LEDE}>
        <Notice tone={z.outcome === "blocked" ? "bad" : "neutral"}>
          {z.outcome === "blocked"
            ? "Amazon showed a captcha or error page, so the search results weren't read. Nothing here is a zero."
            : "The Amazon search didn't complete, so there's no data. Nothing here is a zero."}
          {z.data_gaps.length ? <span className="mt-1 block text-xs">{z.data_gaps.join(" · ")}</span> : null}
        </Notice>
      </Section>
    );
  }
  const sponsored = z.slots.filter((s) => s.sponsored);
  const found = z.outcome === "found";
  return (
    <Section
      n={2}
      title={AMAZON_TITLE}
      lede={AMAZON_LEDE}
      right={
        z.search_url ? (
          <a href={z.search_url} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
            Open the search ↗
          </a>
        ) : null
      }
    >
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat
          label="Sponsored slots that are theirs"
          value={found ? `${z.sponsored_brand} of ${z.sponsored_total}` : "Not found"}
          hint={found ? (z.sponsored_unknown ? `${z.sponsored_unknown} unknown` : "every slot identified") : "brand not on page 1"}
        />
        <Stat
          label="Competitors bidding on their name"
          value={z.competitors.length}
          hint={z.competitors.length ? `${z.sponsored_competitor} slot${z.sponsored_competitor === 1 ? "" : "s"}` : "none identified"}
        />
        <Stat
          label="Top 10 organic results"
          value={z.organic_top10_total ? `${z.organic_top10_brand} of ${z.organic_top10_total}` : "—"}
          hint="are the brand's"
        />
        <Stat label="Top banner" value={topBannerText(z).replace(/ \(.*\)$/, "")} hint={z.top_banner === "competitor" ? z.top_banner_brand : z.top_banner === "brand" ? z.top_banner_brand : "Sponsored Brands ad at the top"} />
      </div>

      <Card className="p-5">
        <ul className="space-y-1.5 text-[15px]">
          {amazonFacts(z).map((f) => (
            <li key={f} className="flex gap-2">
              <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
              <span className="min-w-0">{f}</span>
            </li>
          ))}
        </ul>
        <p className="mt-3 border-t border-line pt-2 text-xs text-subtle">
          Searched &ldquo;{z.query}&rdquo; on amazon.com · {amazonContext(z)}. {AMAZON_NOTE}
        </p>
      </Card>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card className="min-w-0 p-5">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <div className="text-sm font-semibold">Sponsored slots, in page order</div>
            <span className="flex flex-wrap gap-1.5">
              {(["brand", "competitor", "unknown"] as const).map((c) => (
                <Pill key={c} tone={SLOT_TONE[c].tone}>
                  {SLOT_TONE[c].label}
                </Pill>
              ))}
            </span>
          </div>
          {sponsored.length ? (
            <>
              <ol className="divide-y divide-line">
                {sponsored.slice(0, SLOTS_SHOWN).map((s) => (
                  <SlotRow key={`${s.position}-${s.asin ?? s.brand ?? ""}`} s={s} />
                ))}
              </ol>
              {sponsored.length > SLOTS_SHOWN ? (
                <details className="group">
                  <summary className="cursor-pointer select-none border-t border-line pt-2 text-sm text-accent hover:underline">
                    <span className="group-open:hidden">Show {sponsored.length - SLOTS_SHOWN} more</span>
                    <span className="hidden group-open:inline">Show fewer</span>
                  </summary>
                  <ol className="divide-y divide-line">
                    {sponsored.slice(SLOTS_SHOWN).map((s) => (
                      <SlotRow key={`${s.position}-${s.asin ?? s.brand ?? ""}`} s={s} />
                    ))}
                  </ol>
                </details>
              ) : null}
            </>
          ) : (
            <p className="text-[15px] text-muted">No sponsored slots on page 1.</p>
          )}
        </Card>
        <div className="min-w-0 space-y-4">
          <Card className="p-5">
            <div className="mb-2 text-sm font-semibold">Competitors on their name</div>
            {z.competitors.length ? (
              <ul className="space-y-1">
                {z.competitors.map((c) => (
                  <li key={c.name} className="flex items-baseline justify-between gap-3 text-sm">
                    <span className="min-w-0 truncate">{c.name}</span>
                    <span className="shrink-0 tabular-nums text-muted">
                      {c.slots} slot{c.slots === 1 ? "" : "s"}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted">None identified.</p>
            )}
          </Card>
          <Card className="p-5">
            <div className="mb-2 text-sm font-semibold">The brand on Amazon</div>
            <p className="text-sm">
              {z.amazon_brand ? <span className="font-medium">{z.amazon_brand}</span> : <span className="text-muted">Brand name unconfirmed</span>}
              {z.amazon_brand && !z.brand_confirmed ? <span className="text-muted"> (unconfirmed)</span> : null}
            </p>
            {z.brand_match ? <p className="mt-1 text-xs text-subtle">{z.brand_match}</p> : null}
            {z.store_url ? (
              <a href={z.store_url} target="_blank" rel="noreferrer" className="mt-2 inline-block text-xs text-accent hover:underline">
                Brand store ↗
              </a>
            ) : null}
          </Card>
        </div>
      </div>

      <details className="group rounded-xl border border-line bg-surface">
        <summary className="cursor-pointer select-none px-5 py-3 text-sm font-medium text-muted hover:text-fg">
          All {z.slots.length} results and ads on page 1
        </summary>
        <ol className="divide-y divide-line border-t border-line px-5">
          {z.slots.map((s) => (
            <SlotRow key={`all-${s.position}-${s.asin ?? s.brand ?? ""}`} s={s} />
          ))}
        </ol>
      </details>
      {z.notes.length ? <p className="text-xs text-subtle">{z.notes.join(" ")}</p> : null}
    </Section>
  );
}

function SlotRow({ s }: { s: AmazonSlot }) {
  const t = SLOT_TONE[s.classification];
  const where = s.sponsored ? SLOT_KIND_LABEL[s.kind] : `Organic #${s.organic_position}`;
  return (
    <li className="flex gap-3 py-2">
      <span className={`mt-1 w-1 shrink-0 self-stretch rounded-full ${t.bar}`} aria-hidden />
      <span className="w-7 shrink-0 pt-0.5 text-right font-mono text-xs text-subtle">{s.position}</span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-sm font-medium">{s.brand ?? "Brand not shown"}</span>
          <Pill tone={t.tone}>{t.label}</Pill>
          <span className="text-xs text-subtle">
            {where}
            {s.brand_source !== "none" ? ` · ${SOURCE_LABEL[s.brand_source]}` : ""}
          </span>
        </span>
        {s.title ? <span className="mt-0.5 block truncate text-xs text-muted">{s.title}</span> : null}
        {s.note ? <span className="mt-0.5 block text-xs text-subtle">{s.note}</span> : null}
      </span>
    </li>
  );
}

// --------------------------------------------------------------------------- //
// 03 Ad activity (deep scan only)
// --------------------------------------------------------------------------- //
const AD_LEDE = "Ads in the public Meta Ad Library and Google Ads Transparency Center (US). Counts are a proxy for activity: neither library shows spend for these ads.";

function AdActivitySection({ record }: { record: BriefRecord }) {
  const raw = record.raw_signals;
  const a = raw.ad_activity;
  if (!a) {
    return (
      <Section n={3} title="Ad activity" lede={AD_LEDE}>
        <Notice>
          Ad activity wasn&apos;t collected for this brief (the ad-library step was skipped, or the brief predates it).
          Create the brief again to add it.
        </Notice>
      </Section>
    );
  }
  const facts = adFacts(raw);
  return (
    <Section
      n={3}
      title="Ad activity"
      lede={AD_LEDE}
      right={
        <span className="text-xs text-subtle">
          Collected {longDate(a.collected_at)}
        </span>
      }
    >
      <Card className="p-5">
        <ul className="space-y-1.5 text-[15px]">
          {facts.map((f) => (
            <li key={f} className="flex gap-2">
              <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
              <span className="min-w-0">{f}</span>
            </li>
          ))}
        </ul>
      </Card>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <MetaAdsCard a={a} />
        <GoogleAdsCard a={a} />
      </div>
      <LongestRunning a={a} />
    </Section>
  );
}

function CardHead({ title, href, linkText }: { title: string; href: string | null; linkText: string }) {
  return (
    <div className="mb-3 flex items-baseline justify-between gap-2">
      <div className="text-sm font-semibold">{title}</div>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" className="shrink-0 text-xs text-accent hover:underline">
          {linkText} ↗
        </a>
      ) : null}
    </div>
  );
}

function MiniRow({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
      <span className="text-muted">{label}</span>
      <span className="text-right tabular-nums">
        <span className="font-medium">{value}</span>
        {sub ? <span className="ml-1 text-xs text-subtle">{sub}</span> : null}
      </span>
    </div>
  );
}

function Bars({ rows }: { rows: { label: string; count: number }[] }) {
  const total = rows.reduce((t, r) => t + r.count, 0);
  if (!total) return <p className="text-sm text-subtle">None.</p>;
  return (
    <div className="space-y-1.5">
      {rows.map((r) => (
        <div key={r.label} className="grid grid-cols-[minmax(0,8rem)_1fr_auto] items-center gap-2 text-xs">
          <span className="truncate text-muted">{r.label}</span>
          <span className="h-1.5 overflow-hidden rounded-full bg-sunken">
            <span className="block h-full rounded-full bg-accent" style={{ width: `${(100 * r.count) / total}%` }} />
          </span>
          <span className="w-16 text-right tabular-nums text-muted">
            {r.count} · {Math.round((100 * r.count) / total)}%
          </span>
        </div>
      ))}
    </div>
  );
}

function SubHead({ children }: { children: ReactNode }) {
  return <div className="mb-1.5 mt-4 text-xs font-medium text-subtle">{children}</div>;
}

function MetaAdsCard({ a }: { a: AdActivity }) {
  const m = a.meta;
  const active = metaActive(m);
  const ok = m.outcome === "page_found" || m.outcome === "advertiser_cards_only";
  return (
    <Card className="min-w-0 p-5">
      <CardHead title="Meta Ad Library" href={m.library_url} linkText="Open in Ad Library" />
      <div className="flex flex-wrap items-baseline gap-x-2">
        {m.outcome === "no_ads_found" ? (
          <span className="text-2xl font-semibold tracking-tight text-muted">Page not found</span>
        ) : (
          <>
            <span className="text-4xl font-semibold tabular-nums tracking-tight">{active === null ? "—" : active.toLocaleString("en-US")}</span>
            <span className="text-sm text-muted">active ads{m.active_ads_reported_text ? ` (Ad Library: "${m.active_ads_reported_text}")` : ""}</span>
          </>
        )}
      </div>
      {m.page_name ? (
        <p className="mt-1 text-sm text-muted">
          Page:{" "}
          {m.page_url ? (
            <a href={m.page_url} target="_blank" rel="noreferrer" className="font-medium text-accent hover:underline">
              {m.page_name}
            </a>
          ) : (
            <span className="font-medium text-fg">{m.page_name}</span>
          )}{" "}
          <span className="text-subtle">· {m.page_match}</span>
        </p>
      ) : null}
      {m.other_matching_pages.length ? (
        <p className="mt-1 text-xs text-subtle">Other pages matching the name or domain (not counted): {m.other_matching_pages.join(", ")}</p>
      ) : null}
      {m.outcome === "advertiser_cards_only" ? (
        <p className="mt-2 text-xs text-warn">Page view unavailable; figures are from advertiser-matched cards in the search.</p>
      ) : null}
      {ok ? (
        <>
          <div className="mt-3 divide-y divide-line border-y border-line">
            <MiniRow label="Started in the last 30 days" value={m.new_last_30d ?? "—"} sub={`of ${m.cards_parsed} parsed`} />
            <MiniRow label="Median days running" value={m.median_days_running ?? "—"} sub={`of ${m.cards_parsed} parsed`} />
          </div>
          <p className="mt-1 text-xs text-subtle">{NEW_ADS_CAVEAT}</p>
          <SubHead>Days running</SubHead>
          <Bars
            rows={[
              ["<30d", "Under 30"],
              ["30-89d", "30–89"],
              ["90-179d", "90–179"],
              ["180d+", "180 or more"],
            ].map(([k, label]) => ({ label, count: m.age_buckets[k] ?? 0 }))}
          />
          <SubHead>Where the ads link</SubHead>
          <Bars rows={Object.entries(m.landing_split).filter(([, v]) => v).map(([k, v]) => ({ label: LANDING_LABEL[k] ?? k, count: v }))} />
          {Object.keys(m.landing_domains).length ? (
            <p className="mt-1.5 text-xs break-words text-subtle">
              {Object.entries(m.landing_domains)
                .map(([d, c]) => `${d} ${c}`)
                .join(" · ")}
            </p>
          ) : null}
          <SubHead>Formats</SubHead>
          <Bars rows={Object.entries(m.formats).map(([k, v]) => ({ label: formatLabel(k), count: v }))} />
          <SubHead>Offer terms in ad copy</SubHead>
          {Object.keys(m.offers).length ? (
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(m.offers).map(([k, v]) => (
                <Pill key={k} tone="warn">
                  {k} · {v} {v === 1 ? "ad" : "ads"}
                </Pill>
              ))}
            </div>
          ) : (
            <p className="text-sm text-subtle">None of the offer terms checked (% off, $ off, free shipping, BOGO, subscribe &amp; save, free gift, code, sale).</p>
          )}
        </>
      ) : (
        <p className="mt-3 text-sm text-muted">
          {m.outcome === "page_no_active_ads"
            ? "The Ad Library lists 0 active US ads for this page."
            : m.outcome === "no_ads_found"
            ? "No page whose name matches the brand, or whose ads link to its domain, has active US ads."
            : (m.data_gaps[0]?.replace(/^ads: /, "") ?? "No data.")}
        </p>
      )}
      {m.searches.length ? <p className="mt-4 border-t border-line pt-2 text-xs text-subtle">Searches: {m.searches.join(" · ")}</p> : null}
      {m.notes.filter((n) => n !== NEW_ADS_CAVEAT).map((n) => (
        <p key={n} className="mt-1 text-xs break-words text-subtle">
          {n}
        </p>
      ))}
    </Card>
  );
}

function GoogleAdsCard({ a }: { a: AdActivity }) {
  const g = a.google;
  const ok = g.status === "ok";
  return (
    <Card className="min-w-0 p-5">
      <CardHead title="Google Ads Transparency Center" href={g.url} linkText="Open in Transparency Center" />
      {ok ? (
        <>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-4xl font-semibold tabular-nums tracking-tight">{googleTotal(g).replace(/\s*ads?$/, "")}</span>
            <span className="text-sm text-muted">ads pointing to {g.domain}</span>
          </div>
          {g.last_shown ? <p className="mt-1 text-sm text-muted">Most recent last-shown date: {longDate(g.last_shown)}</p> : null}
          {(g.ad_count_max ?? 0) > 0 ? (
            <>
              <div className="mt-3 grid grid-cols-2 gap-x-6">
                <div className="divide-y divide-line border-y border-line">
                  {Object.entries(g.formats).map(([k, v]) => (
                    <MiniRow key={k} label={k.charAt(0).toUpperCase() + k.slice(1)} value={googleCount(g, k, v)} />
                  ))}
                </div>
                <div className="divide-y divide-line border-y border-line">
                  {Object.entries(g.platforms).map(([k, v]) => (
                    <MiniRow key={k} label={k === "youtube" ? "YouTube" : k.charAt(0).toUpperCase() + k.slice(1)} value={googleCount(g, k, v)} />
                  ))}
                </div>
              </div>
              <p className="mt-1 text-xs text-subtle">
                Formats (left) and platforms (right), as the Transparency Center filters count them. An ad can run on several platforms.
                {g.approximate?.length ? " ~N: the Transparency Center gave a range; the upper end is shown, as on its site." : ""}
              </p>
              <SubHead>Advertiser accounts (first {g.sample_size} ads listed)</SubHead>
              <ul className="space-y-1 text-sm">
                {g.advertisers.map((x) => (
                  <li key={x.name} className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{x.name}</span>
                      {x.verified ? <Pill tone="good">Verified</Pill> : null}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-subtle">{x.ads_in_sample}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="mt-3 text-sm text-muted">No ads pointing to {g.domain} in the US.</p>
          )}
        </>
      ) : (
        <p className="text-sm text-muted">{g.data_gaps[0]?.replace(/^ads: /, "") ?? "No data."}</p>
      )}
    </Card>
  );
}

function LongestRunning({ a }: { a: AdActivity }) {
  const ads = a.meta.longest_running;
  if (!ads.length) return null;
  return (
    <Card className="min-w-0 p-5">
      <div className="mb-3 text-sm font-semibold">Longest-running active Meta ads</div>
      <ol className="divide-y divide-line">
        {ads.map((ad) => (
          <li key={ad.library_id} className="py-2.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-subtle">
              <span className="font-medium text-fg tabular-nums">{ad.days_running} days</span>
              <span>since {ad.started_on}</span>
              {ad.format ? <Pill>{formatLabel(ad.format)}</Pill> : null}
              {ad.landing_domain ? <Pill tone={ad.landing_kind === "amazon" ? "warn" : "neutral"}>{ad.landing_domain}</Pill> : null}
              <a
                href={`https://www.facebook.com/ads/library/?id=${ad.library_id}`}
                target="_blank"
                rel="noreferrer"
                className="text-accent hover:underline"
              >
                Library ID {ad.library_id} ↗
              </a>
            </div>
            {ad.text ? <p className="mt-1 line-clamp-2 text-sm break-words text-muted">{ad.text}</p> : null}
          </li>
        ))}
      </ol>
    </Card>
  );
}

// --------------------------------------------------------------------------- //
// 03 Profit signals
// --------------------------------------------------------------------------- //
function Fact({ title, children, tone }: { title: string; children: ReactNode; tone?: Tone }) {
  const bar =
    tone === "warn"
      ? "before:bg-warn"
      : tone === "bad"
        ? "before:bg-bad"
        : tone === "good"
          ? "before:bg-good"
          : "before:bg-line-strong";
  return (
    <Card className={`relative min-w-0 p-4 pl-5 before:absolute before:inset-y-4 before:left-0 before:w-[3px] before:rounded-full ${bar}`}>
      <div className="text-sm font-semibold">{title}</div>
      <div className="mt-1 text-[15px] leading-relaxed text-muted">{children}</div>
    </Card>
  );
}

function ProfitSignals({ raw, brief }: { raw: RawSignals; brief: FounderBrief | null }) {
  const c = raw.catalog;
  const s = raw.storefront;
  const d = raw.derived;
  const ratio = d.shipping_threshold_to_median_price_ratio;
  return (
    <Section n={4} title="Profit signals" lede="From the public catalog and the homepage + product page.">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Fact title="Shipping math">
          {d.shipping_ratio_interpretation ??
            (s.free_shipping_threshold === null
              ? "No free-shipping threshold found on the homepage or product page."
              : "Median price unknown, so the threshold can't be compared.")}
          {s.free_shipping_evidence ? (
            <span className="mt-1 block truncate text-xs text-subtle" title={s.free_shipping_evidence}>
              Seen on site: “{s.free_shipping_evidence.replace(/^\[[^\]]+\]\s*/, "").slice(0, 140)}”
            </span>
          ) : null}
        </Fact>
        <Fact title="Discounting">
          {c.pct_variants_on_sale === null
            ? "Discount depth needs the full catalog (products.json), which wasn't available."
            : `${pct(c.pct_variants_on_sale)} of priced variants show a compare-at price${
                c.median_discount_pct ? `, with a median markdown of ${c.median_discount_pct}%` : ""
              }.`}
        </Fact>
        <Fact title="Subscriptions & bundles">
          {c.subscription_signals.length || c.bundle_or_multipack_count ? (
            <>
              {c.subscription_signals.length ? `${c.subscription_signals.length} subscription signals` : "No subscription signals"}
              {c.bundle_or_multipack_count !== null ? `, ${c.bundle_or_multipack_count} bundles or multi-packs` : ""}.
              {c.subscription_signals[0] ? (
                <span className="mt-1 block truncate text-xs text-subtle">e.g. {c.subscription_signals[0]}</span>
              ) : null}
            </>
          ) : (
            "No subscription or bundle signals in product titles and tags."
          )}
        </Fact>
        <Fact title="Launch pace">
          {c.new_skus_last_90d === null
            ? "Launch dates need the full catalog (products.json), which wasn't available."
            : `${c.new_skus_last_90d} new products in the last 90 days vs ${c.new_skus_prev_90d ?? "?"} in the 90 days before${
                d.sku_launch_velocity_ratio !== null ? ` (${d.sku_launch_velocity_ratio}×)` : ""
              }.`}
        </Fact>
      </div>
      {brief ? (
        <Card className="p-5">
          <div className="mb-3 text-sm font-semibold">AI read</div>
          <Bullets items={brief.unit_economics_and_margin_signals} />
        </Card>
      ) : null}
    </Section>
  );
}

// --------------------------------------------------------------------------- //
// 05 Tracking & measurement
// --------------------------------------------------------------------------- //
function short(id: string): string {
  return id.length > 16 ? `${id.slice(0, 14)}…` : id;
}

/** Factual statement about the event IDs (eid) carried by a set of pixel events. */
function eventIdFact(pings: PixelPing[]): string {
  const ids = pings.map((p) => p.event_id);
  const present = ids.filter((x): x is string => !!x);
  if (!pings.length) return "";
  if (!present.length) return `None of the ${ids.length} events carried an event ID.`;
  const distinct = new Set(present).size;
  const listed = present.map(short).join(", ");
  if (present.length < ids.length) return `${present.length} of ${ids.length} events carried an event ID (${listed}).`;
  if (distinct === 1) return `All ${ids.length} events carried the same event ID (${short(present[0])}).`;
  if (distinct === present.length) return `Each event carried a different event ID (${listed}).`;
  return `The ${ids.length} events carried ${distinct} distinct event IDs (${listed}).`;
}

function pixelSummary(raw: RawSignals): { title: string; body: string; tone?: Tone } {
  const px = raw.storefront.meta_pixel_audit;
  const ids = px.pixel_ids_found;
  const pings = px.pings ?? [];
  const homePv = pings.filter((p) => p.event === "PageView" && p.page === "home");
  const events = Object.entries(px.events_seen)
    .map(([k, v]) => `${k} ×${v}`)
    .join(", ");
  if (ids.length > 1) {
    return {
      title: `${ids.length} pixel IDs sent events`,
      body: `Pixel IDs: ${ids.join(", ")}. Events sent: ${events || "none"}.`,
      tone: "warn",
    };
  }
  if (px.pageview_fires_on_load > 1) {
    return {
      title: `PageView sent ${px.pageview_fires_on_load}× on one homepage load`,
      body: `Pixel ${ids[0] ?? homePv[0]?.pixel_id ?? "?"}. ${eventIdFact(homePv)}`.trim(),
      tone: "warn",
    };
  }
  if (ids.length === 1) {
    return { title: `pixel ${ids[0]}`, body: `Events sent: ${events || "none"}.` };
  }
  if (px.fbevents_script_loaded) {
    return { title: "script loaded, no events", body: "fbevents.js loaded; no facebook.com/tr requests during the visit." };
  }
  return { title: "not observed", body: "No Meta Pixel requests in the homepage + product page visit." };
}

function Tracking({ raw, brief }: { raw: RawSignals; brief: FounderBrief | null }) {
  const s = raw.storefront;
  const fp = s.first_party_tracking;
  const px = pixelSummary(raw);
  const attribution = raw.derived.attribution_stack.filter((t) => !t.startsWith("First-party"));
  const endpoint = fp.evidence[0]?.replace(/\s*\([^)]*\)\s*$/, "");
  return (
    <Section
      n={6}
      title="Tracking & measurement"
      lede="Requests observed during a homepage + product page visit."
    >
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Fact title={`Meta pixel: ${px.title}`} tone={px.tone}>
          {px.body}
        </Fact>
        <Fact title={fp.detected ? "First-party tracking endpoint: found" : "First-party tracking endpoint: not observed"}>
          {fp.detected
            ? `Tracking-style URLs on ${fp.subdomains.join(", ") || "the store's own domain"}.`
            : "No tracking requests to the store's own domains in the homepage + product page visit."}
          {fp.detected && endpoint ? (
            <span className="mt-1 block truncate font-mono text-xs text-subtle" title={endpoint}>
              {endpoint}
            </span>
          ) : null}
        </Fact>
        <Fact title={attribution.length ? `Attribution tools: ${attribution.join(", ")}` : "Attribution tools: not observed"}>
          {attribution.length
            ? `Requests to ${attribution.join(", ")} observed.`
            : "No Triple Whale, Northbeam, Rockerbox or Elevar requests in the homepage + product page visit."}
          {s.google_tag_ids.length ? (
            <span className="mt-1 block truncate text-xs text-subtle" title={s.google_tag_ids.join(", ")}>
              Google tag IDs: {s.google_tag_ids.join(", ")}
            </span>
          ) : null}
        </Fact>
      </div>
      <Vendors raw={raw} brief={brief} />
    </Section>
  );
}

const KIND_LABEL: Record<VendorHit["kind"], string> = {
  third_party: "",
  first_party_subdomain: "on brand's subdomain",
  cloud_cdn: "cloud host",
  shopify_app_extension: "Shopify app",
};

type ToolClass = FounderBrief["discovered_tools_breakdown"][number];

function classify(vendors: VendorHit[], brief: FounderBrief | null): Map<string, ToolClass> {
  const out = new Map<string, ToolClass>();
  const entries = brief?.discovered_tools_breakdown ?? [];
  const exact = new Map(entries.map((t) => [t.tool_or_domain.trim().toLowerCase(), t]));
  for (const v of vendors) {
    const key = v.domain.toLowerCase();
    const hit = exact.get(key) ?? entries.find((t) => t.tool_or_domain.toLowerCase().includes(key));
    if (hit) out.set(v.domain, hit);
  }
  return out;
}

function Vendors({ raw, brief }: { raw: RawSignals; brief: FounderBrief | null }) {
  const s = raw.storefront;
  const vendors = vendorsOf(s);
  const legacy = !Array.isArray(s.vendors);
  const cls = classify(vendors, brief);
  const classified = cls.size > 0;

  if (!legacy && vendors.length === 0) {
    return (
      <Notice>
        {s.status !== "unavailable" && s.requests_captured >= 25
          ? `No third-party vendors contacted in ${num(s.requests_captured)} requests; only ${s.platform} scripts loaded.`
          : "No vendors captured (see caveats)."}
      </Notice>
    );
  }

  // Group by AI category when classified, else one list by request volume.
  const groups = new Map<string, VendorHit[]>();
  for (const v of [...vendors].sort((a, b) => b.requests - a.requests)) {
    const key = classified ? (cls.get(v.domain)?.category ?? "Unclassified") : "all";
    groups.set(key, [...(groups.get(key) ?? []), v]);
  }
  const last = (k: string) => k === "Unknown" || k === "Unclassified";
  const ordered = [...groups.entries()].sort((a, b) =>
    last(a[0]) !== last(b[0]) ? (last(a[0]) ? 1 : -1) : b[1].length - a[1].length,
  );

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3">
        <div>
          <div className="text-sm font-semibold">
            Every vendor the storefront contacts ({vendors.length})
          </div>
          <div className="text-xs text-subtle">
            {`Homepage + one product page · ${num(s.requests_after_funnel)} of ${num(s.requests_captured)} requests`}{" "}
            · fonts and public code CDNs excluded
          </div>
        </div>
        {classified ? (
          <Pill tone="good">
            Named by AI · {cls.size}/{vendors.length}
          </Pill>
        ) : (
          <Pill>Raw domains · the AI brief names them</Pill>
        )}
      </div>
      {legacy ? (
        <p className="border-b border-line px-5 py-2 text-xs text-warn">
          Saved before full vendor capture. Regenerate this brief to see every vendor with request counts.
        </p>
      ) : null}
      <div className="max-h-[36rem] overflow-y-auto px-5 py-2">
        {ordered.map(([group, list]) => (
          <div key={group} className="py-2">
            {classified ? (
              <div className="mb-1 text-xs font-semibold text-subtle">
                {group} <span className="font-normal">· {list.length}</span>
              </div>
            ) : null}
            <ul className="divide-y divide-line">
              {list.map((v) => {
                const c = cls.get(v.domain);
                const named = c?.vendor && c.vendor !== "Unknown" ? c.vendor : null;
                return (
                  <li key={v.domain} className="flex items-start justify-between gap-4 py-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        {named ? <span className="text-[15px] font-medium">{named}</span> : null}
                        <span className={named ? "break-all font-mono text-xs text-subtle" : "break-all font-mono text-sm"}>{v.domain}</span>
                        {KIND_LABEL[v.kind] ? <span className="text-xs text-warn">{KIND_LABEL[v.kind]}</span> : null}
                      </div>
                      {c?.significance && c.significance !== "Unidentified" ? (
                        <p className="text-sm text-muted">{c.significance}</p>
                      ) : v.sample_urls[0] ? (
                        <p className="truncate font-mono text-[11px] text-subtle" title={v.sample_urls.join("\n")}>
                          {v.sample_urls[0]}
                        </p>
                      ) : null}
                    </div>
                    {v.requests ? (
                      <span className="shrink-0 pt-0.5 text-xs tabular-nums text-subtle">
                        {v.requests} req
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </Card>
  );
}

// --------------------------------------------------------------------------- //
// 06 Call prep
// --------------------------------------------------------------------------- //
function CallPrep({ brief }: { brief: FounderBrief | null }) {
  return (
    <Section n={7} title="Call prep" lede="What to ask the founder, what pushback to expect, and a rough size of the prize.">
      {!brief ? (
        <Notice>Call prep is written by the AI brief. Add an LLM key and generate it from the top of this page.</Notice>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3">
            {brief.discovery_questions_for_founders.map((q, i) => (
              <Card key={i} className="flex gap-4 p-4">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-sm font-semibold text-accent">
                  {i + 1}
                </span>
                <p className="text-[15px] leading-relaxed">
                  <Labeled text={q} />
                </p>
              </Card>
            ))}
          </div>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Card className="p-5">
              <div className="mb-3 text-sm font-semibold">Likely objections</div>
              <Bullets items={brief.likely_sales_objections} />
            </Card>
            <Card className="p-5">
              <div className="mb-3 text-sm font-semibold">Back-of-envelope math</div>
              <Bullets items={brief.back_of_envelope_pitch_math.assumptions} />
              {brief.back_of_envelope_pitch_math.estimated_opportunity_note ? (
                <div className="mt-4 rounded-lg bg-sunken p-3 text-[15px] leading-relaxed">
                  <Labeled text={brief.back_of_envelope_pitch_math.estimated_opportunity_note} />
                </div>
              ) : null}
            </Card>
          </div>
        </div>
      )}
    </Section>
  );
}

// --------------------------------------------------------------------------- //
// 07 Caveats + raw data
// --------------------------------------------------------------------------- //
function Caveats({ raw, brief }: { raw: RawSignals; brief: FounderBrief | null }) {
  return (
    <Section n={8} title="Caveats" lede="Where this brief could be wrong, and what couldn't be collected.">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card className="p-5">
          <div className="mb-3 text-sm font-semibold">Where this might be wrong</div>
          {brief ? (
            <Bullets items={brief.where_this_brief_might_be_wrong} />
          ) : (
            <Bullets items={raw.storefront.observability_notes} empty="No notes." />
          )}
        </Card>
        <Card className="p-5">
          <div className="mb-3 text-sm font-semibold">
            Data gaps <span className="font-normal text-subtle">({raw.data_gaps.length})</span>
          </div>
          {raw.data_gaps.length ? (
            <ul className="space-y-1.5 text-sm text-muted">
              {raw.data_gaps.map((g, i) => (
                <li key={i} className="flex gap-2">
                  <span className="text-warn">•</span>
                  <span>{g.replace(/^(catalog|storefront): /, "")}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">Every source responded.</p>
          )}
          {brief && raw.storefront.observability_notes.length ? (
            <p className="mt-3 border-t border-line pt-3 text-xs text-subtle">{raw.storefront.observability_notes.at(-1)}</p>
          ) : null}
        </Card>
      </div>
    </Section>
  );
}

function RawData({ record }: { record: BriefRecord }) {
  const raw = record.raw_signals;
  return (
    <details className="group rounded-xl border border-line bg-surface">
      <summary className="flex cursor-pointer items-center justify-between px-5 py-3 text-sm text-muted hover:text-fg">
        <span>
          <span className="mr-2 inline-block transition-transform group-open:rotate-90">▸</span>
          Raw collected data (JSON)
        </span>
        <span className="text-xs text-subtle">
          {(JSON.stringify(raw).length / 1024).toFixed(1)} KB · collected in {raw.durations_s?.total ?? "?"}s
        </span>
      </summary>
      <pre className="max-h-[70vh] overflow-auto border-t border-line p-4 font-mono text-[11px] leading-relaxed text-muted">
        {JSON.stringify({ raw_signals: raw, brief_data: record.brief_data }, null, 2)}
      </pre>
    </details>
  );
}

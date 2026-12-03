import Link from "next/link";
import GenerateForm from "@/components/GenerateForm";
import { Card, FitBadge, Notice } from "@/components/ui";
import { listBriefs } from "@/lib/briefs";
import { longDate, num } from "@/lib/format";
import type { BriefSummary } from "@/lib/types";

export const dynamic = "force-dynamic";

const STEPS = [
  {
    title: "Catalog & pricing",
    body: "Product count, price points, share on sale, subscriptions and launch pace, from the store's public catalog.",
  },
  {
    title: "Tags, Amazon & vendors",
    body: "Ad-platform tags, Amazon signals and every vendor in the page HTML, Shopify's pixel config and the GTM container.",
  },
  {
    title: "AI verdict (optional)",
    body: "With a free Gemini key: a fit score for Laurence, every vendor named, and questions for the first call.",
  },
];

export default async function Home() {
  const { briefs, source, error } = await listBriefs();

  return (
    <div className="space-y-14">
      <section className="space-y-6">
        <div className="max-w-2xl space-y-3">
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Know the brand before the first call.</h1>
          <p className="text-lg leading-relaxed text-muted">
            Enter an e-commerce site. In a few seconds you get its catalog and pricing numbers, the ad platforms it has
            tracking tags for, its Amazon signals and every marketing vendor its storefront references, with an
            optional AI verdict on fit for Laurence. Got a list?{" "}
            <Link href="/batch" className="font-medium text-accent hover:underline">
              Scan up to 25 at once
            </Link>
            .
          </p>
        </div>
        <GenerateForm />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {STEPS.map((s, i) => (
            <div key={s.title} className="space-y-1">
              <div className="text-sm font-semibold">
                <span className="mr-2 font-mono font-normal text-subtle">0{i + 1}</span>
                {s.title}
              </div>
              <p className="text-sm leading-relaxed text-muted">{s.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-4">
        <div className="flex items-baseline justify-between border-b border-line pb-3">
          <h2 className="text-lg font-semibold tracking-tight">
            Saved briefs <span className="font-normal text-subtle">{briefs.length}</span>
          </h2>
          <span className="text-xs text-subtle">
            {source === "mysql" ? "MySQL" : source === "ephemeral_json" ? "temporary storage" : "local storage"}
          </span>
        </div>
        {error ? <Notice tone="bad">{error}</Notice> : null}
        {source === "ephemeral_json" ? (
          <Notice tone="warn">
            No database is configured (<code className="font-mono text-xs">MYSQL_URL</code>), so saved briefs live in this
            server instance&apos;s temporary storage and can disappear.
          </Notice>
        ) : null}
        {!error && briefs.length === 0 ? <Notice>No briefs yet. Create one above.</Notice> : null}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {briefs.map((b) => (
            <BriefCard key={b.slug} b={b} />
          ))}
        </div>
      </section>
    </div>
  );
}

function BriefCard({ b }: { b: BriefSummary }) {
  const products = b.sku_count ?? b.sku_count_estimate;
  const facts = [
    b.platform,
    products !== null && products !== undefined ? `${b.sku_count === null ? "~" : ""}${num(products)} products` : null,
    b.vendor_count !== null && b.vendor_count !== undefined ? `${b.vendor_count} vendors` : null,
  ].filter(Boolean);
  const amazon = b.amazon_signal_count;
  return (
    <Link href={`/brief/${b.slug}`} className="group block">
      <Card className="h-full p-5 transition group-hover:border-line-strong group-hover:shadow-sm">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="truncate text-[17px] font-semibold">{b.brand_name}</div>
            <div className="truncate text-sm text-subtle">{b.domain}</div>
          </div>
          <FitBadge score={b.has_brief ? b.fit_score : null} />
        </div>
        <p className="mt-4 text-sm text-muted">{facts.join(" · ") || "—"}</p>
        <p className="mt-1 truncate text-sm text-muted" title={b.ad_channels.join(", ")}>
          {b.collector === "http-v1"
            ? b.ad_channels.length
              ? `Tags: ${b.ad_channels.join(", ")}`
              : "No ad-platform tags found"
            : "Browser deep scan"}
        </p>
        {amazon !== null && amazon !== undefined ? (
          <p className="mt-1 text-sm text-muted">Amazon signals: {amazon}</p>
        ) : null}
        {b.meta_outcome ? (
          <p className="mt-1 truncate text-sm text-muted">
            Meta: {b.meta_active_ads !== null && b.meta_active_ads !== undefined ? `${num(b.meta_active_ads)} active ads` : b.meta_outcome === "no_ads_found" ? "page not found" : "no data"}
            {b.google_ads ? ` · Google: ${b.google_ads}` : ""}
          </p>
        ) : null}
        <div className="mt-4 flex items-center justify-between text-xs text-subtle">
          <span>{b.maturity_stage?.replace(/^Stage \d: /, "") ?? ""}</span>
          <span>{longDate(b.updated_at)}</span>
        </div>
      </Card>
    </Link>
  );
}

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
    body: "Products, price points, discount depth, subscriptions and launch pace, read from the public catalog.",
  },
  {
    title: "Tracking audit",
    body: "A headless browser visits the homepage and a product page and records every vendor contacted, every Meta pixel event and first-party tracking endpoints.",
  },
  {
    title: "AI brief (optional)",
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
            Enter an e-commerce brand. In about 30 seconds you get its catalog and pricing numbers and every marketing
            and measurement vendor its storefront contacts, with an optional AI verdict on fit for Laurence.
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
            {source === "mysql" ? "from MySQL" : source === "backend" ? "from local backend" : ""}
          </span>
        </div>

        {error ? <Notice tone="bad">{error}</Notice> : null}
        {source === "none" ? (
          <Notice>
            No data source configured. Set <code className="font-mono text-xs">MYSQL_URL</code> to read saved briefs from
            MySQL, or <code className="font-mono text-xs">BACKEND_URL</code> to read them through the collector.
          </Notice>
        ) : null}
        {!error && source !== "none" && briefs.length === 0 ? (
          <Notice>No briefs yet. Generate one above.</Notice>
        ) : null}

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
  const attribution = b.attribution_stack.map((t) => (t.startsWith("First-party") ? "first-party tracking endpoint" : t));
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
        <p className="mt-1 text-sm text-muted">
          {attribution.length ? `Tracking: ${attribution.join(", ")}` : "Attribution tools: not observed"}
        </p>
        <div className="mt-4 flex items-center justify-between text-xs text-subtle">
          <span>{b.maturity_stage?.replace(/^Stage \d: /, "") ?? ""}</span>
          <span>{longDate(b.updated_at)}</span>
        </div>
      </Card>
    </Link>
  );
}

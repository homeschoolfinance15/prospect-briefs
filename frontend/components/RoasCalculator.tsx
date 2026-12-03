"use client";

import type { ReactNode } from "react";
import { Card } from "@/components/ui";
import { DEFAULT_ASSUMPTIONS, explainRoas, formatRoas, thresholdComparison, usd, type SiteInputs, type SourceKind } from "@/lib/roas";
import { resetAssumptions, setAov, setAssumptions, useRoasState } from "@/lib/roas-state";

const SOURCE_STYLE: Record<SourceKind, string> = {
  site: "bg-accent-soft text-accent",
  assumption: "bg-sunken text-muted",
  missing: "bg-warn-soft text-warn",
  computed: "bg-good-soft text-good",
};
const SOURCE_LABEL: Record<SourceKind, string> = {
  site: "from the site",
  assumption: "your assumption",
  missing: "not found, using assumption",
  computed: "computed",
};

function Tag({ kind, title }: { kind: SourceKind; title?: string }) {
  return (
    <span title={title} className={`inline-block whitespace-nowrap rounded px-1.5 py-px text-[11px] font-medium ${SOURCE_STYLE[kind]}`}>
      {SOURCE_LABEL[kind]}
    </span>
  );
}

function Field({ label, tag, note, children }: { label: string; tag: ReactNode; note?: string; children: ReactNode }) {
  return (
    <label className="block">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs">
        <span className="font-medium text-muted">{label}</span>
        {tag}
      </div>
      {children}
      {note ? <div className="mt-0.5 text-[11px] text-subtle">{note}</div> : null}
    </label>
  );
}

const numCls =
  "h-9 w-full rounded-lg border border-line-strong bg-surface px-2.5 text-sm tabular-nums outline-none focus:border-accent focus:ring-2 focus:ring-accent/20";

function Num({ value, onChange, step = 1 }: { value: number | null; onChange: (v: number | null) => void; step?: number }) {
  return (
    <input
      type="number"
      inputMode="decimal"
      value={value ?? ""}
      step={step}
      min={0}
      onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
      className={numCls}
    />
  );
}

function Slider({ value, onChange, max, suffix }: { value: number; onChange: (v: number) => void; max: number; suffix: string }) {
  return (
    <div className="flex items-center gap-3">
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-1.5 min-w-0 flex-1 accent-[var(--color-accent)]"
      />
      <span className="w-12 shrink-0 text-right text-sm tabular-nums">
        {value}
        {suffix}
      </span>
    </div>
  );
}

/** Break-even ROAS for the median order: every input tagged with its source, every step shown. Browser-only math. */
export default function RoasCalculator({ slug, site }: { slug: string; site: SiteInputs }) {
  const { assumptions: a, aovBySlug } = useRoasState();
  const aov = slug in aovBySlug ? aovBySlug[slug] : site.aov;
  const ex = aov && aov > 0 ? explainRoas(site, a, aov) : null;
  const cmp = thresholdComparison({ discountPct: site.discountPct, freeShippingThreshold: site.freeShippingThreshold }, a);
  const changed = JSON.stringify(a) !== JSON.stringify(DEFAULT_ASSUMPTIONS);
  const aovKind: SourceKind = site.aov === null ? "missing" : aov !== null && Math.abs(aov - site.aov) < 0.005 ? "site" : "assumption";

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)]">
        {/* Inputs */}
        <div className="space-y-5 border-b border-line p-5 lg:border-r lg:border-b-0">
          <div className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-subtle">Inputs</div>
            <Field
              label="Average order value"
              tag={<Tag kind={aovKind} />}
              note={site.aov !== null ? `Catalog median price: ${usd(site.aov)}. Edit to try another order value.` : "No catalog price found on the site."}
            >
              <Num value={aov} step={0.01} onChange={(v) => setAov(slug, v)} />
            </Field>
            <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
              <div>
                <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-xs font-medium text-muted">
                  Average discount <Tag kind={site.discountPct === null ? "missing" : "site"} />
                </div>
                <div className="tabular-nums">{site.discountPct !== null ? `${site.discountPct}% (median markdown)` : "0% (not found)"}</div>
              </div>
              <div>
                <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-xs font-medium text-muted">
                  Free-shipping threshold <Tag kind={site.freeShippingThreshold === null ? "missing" : "site"} />
                </div>
                <div className="tabular-nums">
                  {site.freeShippingThreshold === null ? "not found" : site.freeShippingThreshold === 0 ? "every order" : usd(site.freeShippingThreshold)}
                </div>
              </div>
            </div>
          </div>
          <div className="space-y-3">
            <div className="flex items-baseline justify-between">
              <div className="text-xs font-semibold uppercase tracking-wide text-subtle">Assumptions</div>
              {changed ? (
                <button type="button" onClick={resetAssumptions} className="text-xs text-accent hover:underline">
                  reset to defaults
                </button>
              ) : null}
            </div>
            <Field label="Product cost (COGS), % of list price" tag={<Tag kind="assumption" />}>
              <Slider value={a.cogsPct} max={90} suffix="%" onChange={(v) => setAssumptions({ cogsPct: v })} />
            </Field>
            <Field label="Shipping cost per order" tag={<Tag kind="assumption" />} note="Counted only when the brand pays shipping.">
              <Num value={a.shippingCost} step={0.5} onChange={(v) => setAssumptions({ shippingCost: v ?? 0 })} />
            </Field>
            {site.freeShippingThreshold === null ? (
              <label className="flex flex-wrap items-center gap-2 text-sm text-muted">
                <input
                  type="checkbox"
                  checked={a.brandPaysShippingWhenUnknown}
                  onChange={(e) => setAssumptions({ brandPaysShippingWhenUnknown: e.target.checked })}
                  className="h-4 w-4 accent-[var(--color-accent)]"
                />
                Brand pays shipping <Tag kind="missing" title="No free-shipping threshold was found on the site." />
              </label>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Payment fee %" tag={<Tag kind="assumption" />}>
                <Num value={a.feePct} step={0.1} onChange={(v) => setAssumptions({ feePct: v ?? 0 })} />
              </Field>
              <Field label="Fee per order $" tag={<Tag kind="assumption" />}>
                <Num value={a.feeFixed} step={0.05} onChange={(v) => setAssumptions({ feeFixed: v ?? 0 })} />
              </Field>
            </div>
            <Field label="Returns, % of revenue refunded" tag={<Tag kind="assumption" />}>
              <Slider value={a.returnsPct} max={40} suffix="%" onChange={(v) => setAssumptions({ returnsPct: v })} />
            </Field>
          </div>
        </div>

        {/* Results */}
        <div className="min-w-0 space-y-5 p-5">
          {!ex ? (
            <p className="text-[15px] text-muted">Enter an average order value to compute break-even ROAS.</p>
          ) : (
            <>
              <div>
                <div className="text-xs font-medium text-subtle">Break-even ROAS</div>
                {ex.result.breakEvenRoas !== null ? (
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-5xl font-semibold tabular-nums tracking-tight">≈ {ex.result.breakEvenRoas.toFixed(2)}×</span>
                    <span className="text-sm text-muted">at these assumptions</span>
                  </div>
                ) : (
                  <div className="text-2xl font-semibold text-bad">Loses money on every order before ads</div>
                )}
                <p className="mt-1 text-sm text-muted">
                  Contribution per order {usd(ex.result.contribution)} on {usd(ex.result.collected)} collected (
                  {(ex.result.margin * 100).toFixed(1)}% margin).
                </p>
              </div>

              <div>
                <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-subtle">How it&apos;s calculated</div>
                <ol className="divide-y divide-line rounded-lg border border-line">
                  {ex.steps.map((s, i) => (
                    <li key={s.label} className={`px-3 py-2 ${s.source === "computed" ? "bg-sunken/50" : ""}`}>
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                          <span className="w-4 text-right font-mono text-xs text-subtle">{i + 1}</span>
                          <span className="font-medium">{s.label}</span>
                          <Tag kind={s.source} title={s.sourceText} />
                        </div>
                        <span className={`text-sm font-semibold tabular-nums ${s.label === "Break-even ROAS" ? "text-fg" : ""}`}>{s.result}</span>
                      </div>
                      {s.formula ? <div className="mt-0.5 pl-6 font-mono text-xs break-words text-muted">{s.formula}</div> : null}
                      {s.source !== "computed" ? <div className="pl-6 text-[11px] text-subtle">{s.sourceText}</div> : null}
                    </li>
                  ))}
                </ol>
              </div>

              <div>
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-subtle">Profit or loss per $1,000 of ad spend</div>
                <p className="mb-2 font-mono text-xs text-muted">{ex.tableFormula}</p>
                <table className="w-full text-sm tabular-nums">
                  <tbody className="divide-y divide-line">
                    {ex.table.map((row) => (
                      <tr key={row.roas}>
                        <td className="py-1.5 pr-2 font-medium">{row.roas}×</td>
                        <td className="py-1.5 pr-2 font-mono text-xs break-all text-muted">{row.formula}</td>
                        <td className={`py-1.5 text-right font-medium whitespace-nowrap ${row.value >= 0 ? "text-good" : "text-bad"}`}>
                          {row.value >= 0 ? "+" : ""}
                          {usd(row.value)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <p className="text-sm text-muted">
                Shipping is {usd(a.shippingCost)} = {((a.shippingCost / ex.result.collected) * 100).toFixed(1)}% of the{" "}
                {usd(ex.result.collected)} median order when the brand pays it.
                {cmp ? (
                  <>
                    {" "}
                    At the {usd(site.freeShippingThreshold ?? 0)} threshold: break-even ROAS for an order just under it (customer pays
                    shipping) is <span className="font-medium text-fg">{formatRoas(cmp.under)}</span>; just over it (brand pays) is{" "}
                    <span className="font-medium text-fg">{formatRoas(cmp.over)}</span>.
                  </>
                ) : null}
              </p>
              <p className="border-t border-line pt-3 text-sm text-subtle">
                Same ROAS can be profit or loss depending on margin; this is why bidding on profit per click differs from bidding on ROAS.
                These figures come from the inputs above, not from the brand&apos;s actual costs.
              </p>
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

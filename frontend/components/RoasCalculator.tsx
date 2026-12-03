"use client";

import type { ReactNode } from "react";
import { Card } from "@/components/ui";
import {
  computeRoas,
  DEFAULT_ASSUMPTIONS,
  formatRoas,
  profitPer1000,
  ROAS_LEVELS,
  thresholdComparison,
  type SiteInputs,
} from "@/lib/roas";
import { resetAssumptions, setAov, setAssumptions, useRoasState } from "@/lib/roas-state";

function usd(v: number): string {
  const sign = v < 0 ? "−" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <div className="mb-1 flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-muted">{label}</span>
        {hint ? <span className="text-subtle">{hint}</span> : null}
      </div>
      {children}
    </label>
  );
}

const numCls =
  "h-9 w-full rounded-lg border border-line-strong bg-surface px-2.5 text-sm tabular-nums outline-none focus:border-accent focus:ring-2 focus:ring-accent/20";

function Num({ value, onChange, step = 1, min = 0, max }: { value: number | null; onChange: (v: number | null) => void; step?: number; min?: number; max?: number }) {
  return (
    <input
      type="number"
      inputMode="decimal"
      value={value ?? ""}
      step={step}
      min={min}
      max={max}
      onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
      className={numCls}
    />
  );
}

function Slider({ value, onChange, min, max, step = 1, suffix }: { value: number; onChange: (v: number) => void; min: number; max: number; step?: number; suffix: string }) {
  return (
    <div className="flex items-center gap-3">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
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

/** Break-even ROAS for the median order at the user's assumptions. Pure browser math. */
export default function RoasCalculator({ slug, site }: { slug: string; site: SiteInputs }) {
  const { assumptions: a, aovBySlug } = useRoasState();
  const aov = slug in aovBySlug ? aovBySlug[slug] : site.aov;
  const inputs = { discountPct: site.discountPct, freeShippingThreshold: site.freeShippingThreshold };
  const r = aov && aov > 0 ? computeRoas(aov, inputs, a) : null;
  const cmp = thresholdComparison(inputs, a);
  const changed = JSON.stringify(a) !== JSON.stringify(DEFAULT_ASSUMPTIONS);

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        {/* Inputs */}
        <div className="space-y-5 border-b border-line p-5 lg:border-r lg:border-b-0">
          <div className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-subtle">From the site</div>
            <Field label="Average order value" hint={site.aov !== null ? `catalog median ${usd(site.aov)}` : "no catalog price found"}>
              <Num value={aov} step={0.01} onChange={(v) => setAov(slug, v)} />
            </Field>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <div className="text-xs font-medium text-muted">Average discount</div>
                <div className="tabular-nums">{site.discountPct !== null ? `${site.discountPct}% median markdown` : "not found (0%)"}</div>
              </div>
              <div>
                <div className="text-xs font-medium text-muted">Free-shipping threshold</div>
                <div className="tabular-nums">
                  {site.freeShippingThreshold === null ? "not found" : site.freeShippingThreshold === 0 ? "every order" : usd(site.freeShippingThreshold)}
                </div>
              </div>
            </div>
          </div>
          <div className="space-y-3">
            <div className="flex items-baseline justify-between">
              <div className="text-xs font-semibold uppercase tracking-wide text-subtle">Your assumptions</div>
              {changed ? (
                <button type="button" onClick={resetAssumptions} className="text-xs text-accent hover:underline">
                  reset
                </button>
              ) : null}
            </div>
            <Field label="Product cost (COGS)" hint="% of list price">
              <Slider value={a.cogsPct} min={0} max={90} suffix="%" onChange={(v) => setAssumptions({ cogsPct: v })} />
            </Field>
            <Field label="Shipping cost per order" hint="paid by the brand when the order ships free">
              <Num value={a.shippingCost} step={0.5} onChange={(v) => setAssumptions({ shippingCost: v ?? 0 })} />
            </Field>
            {site.freeShippingThreshold === null ? (
              <label className="flex items-center gap-2 text-sm text-muted">
                <input
                  type="checkbox"
                  checked={a.brandPaysShippingWhenUnknown}
                  onChange={(e) => setAssumptions({ brandPaysShippingWhenUnknown: e.target.checked })}
                  className="h-4 w-4 accent-[var(--color-accent)]"
                />
                Brand pays shipping (no threshold found)
              </label>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Payment fee %">
                <Num value={a.feePct} step={0.1} onChange={(v) => setAssumptions({ feePct: v ?? 0 })} />
              </Field>
              <Field label="Fee per order $">
                <Num value={a.feeFixed} step={0.05} onChange={(v) => setAssumptions({ feeFixed: v ?? 0 })} />
              </Field>
            </div>
            <Field label="Returns" hint="% of revenue refunded">
              <Slider value={a.returnsPct} min={0} max={40} suffix="%" onChange={(v) => setAssumptions({ returnsPct: v })} />
            </Field>
          </div>
        </div>

        {/* Results */}
        <div className="space-y-5 p-5">
          {!r ? (
            <p className="text-[15px] text-muted">Enter an average order value to compute break-even ROAS.</p>
          ) : (
            <>
              <div>
                <div className="text-xs font-medium text-subtle">Break-even ROAS</div>
                {r.breakEvenRoas !== null ? (
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-5xl font-semibold tabular-nums tracking-tight">≈ {r.breakEvenRoas.toFixed(2)}×</span>
                    <span className="text-sm text-muted">at these assumptions</span>
                  </div>
                ) : (
                  <div className="text-2xl font-semibold text-bad">Loses money on every order before ads</div>
                )}
                <p className="mt-1 text-sm text-muted">
                  Contribution per order: <span className="font-medium text-fg tabular-nums">{usd(r.contribution)}</span> on{" "}
                  {usd(r.collected)} collected ({(r.margin * 100).toFixed(1)}% margin).
                </p>
              </div>

              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm tabular-nums sm:grid-cols-3">
                {[
                  ["Collected", usd(r.collected)],
                  ["COGS", `−${usd(r.cogs)}`],
                  ["Shipping", r.shipping ? `−${usd(r.shipping)}` : "$0.00"],
                  ["Fees", `−${usd(r.fees)}`],
                  ["Returns", r.returns ? `−${usd(r.returns)}` : "$0.00"],
                  ["Contribution", usd(r.contribution)],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-2 border-b border-line py-1">
                    <dt className="text-muted">{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>

              <div>
                <div className="mb-1 text-xs font-medium text-subtle">Profit or loss per $1,000 of ad spend</div>
                <table className="w-full text-sm tabular-nums">
                  <thead>
                    <tr className="text-left text-xs text-subtle">
                      <th className="py-1 font-medium">ROAS</th>
                      {ROAS_LEVELS.map((x) => (
                        <th key={x} className="py-1 text-right font-medium">
                          {x}×
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className="py-1 text-muted">Result</td>
                      {ROAS_LEVELS.map((x) => {
                        const p = profitPer1000(r.margin, x);
                        return (
                          <td key={x} className={`py-1 text-right font-medium ${p >= 0 ? "text-good" : "text-bad"}`}>
                            {p >= 0 ? "+" : "−"}${Math.abs(Math.round(p)).toLocaleString("en-US")}
                          </td>
                        );
                      })}
                    </tr>
                  </tbody>
                </table>
              </div>

              <p className="text-sm text-muted">
                Shipping: {r.shippingPaidByBrand ? `${usd(a.shippingCost)} = ${((a.shippingCost / r.collected) * 100).toFixed(1)}% of the order` : "not paid by the brand on this order"} ({r.shippingReason}).
                {cmp ? (
                  <>
                    {" "}
                    Break-even ROAS just under the threshold: <span className="font-medium text-fg">{formatRoas(cmp.under)}</span>; just
                    over it: <span className="font-medium text-fg">{formatRoas(cmp.over)}</span>.
                  </>
                ) : null}
              </p>
              <p className="border-t border-line pt-3 text-sm text-subtle">
                Same ROAS can be profit or loss depending on margin; this is why bidding on profit per click differs from bidding on ROAS.
              </p>
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

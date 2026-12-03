/**
 * Break-even ROAS at user-supplied assumptions. Pure functions, no imports (runs in the browser,
 * on the server and directly under Node for tests).
 *
 *   collected     = AOV × (1 − discount)
 *   contribution  = collected − COGS (% of list price) − shipping (if brand-paid) − fees (% of collected + fixed)
 *                   − returns (% of collected)
 *   margin        = contribution / collected
 *   break-even    = 1 / margin            (no ROAS breaks even when contribution ≤ 0)
 *   profit / spend = ROAS × margin − 1
 */

export interface RoasAssumptions {
  cogsPct: number; // % of list price
  shippingCost: number; // $ per order, when the brand pays it
  feePct: number; // % of collected
  feeFixed: number; // $ per order
  returnsPct: number; // % of collected
  brandPaysShippingWhenUnknown: boolean; // used only when no free-shipping threshold was found
}

export const DEFAULT_ASSUMPTIONS: RoasAssumptions = {
  cogsPct: 35,
  shippingCost: 6,
  feePct: 3,
  feeFixed: 0.3,
  returnsPct: 0,
  brandPaysShippingWhenUnknown: true,
};

export interface SiteInputs {
  aov: number | null; // default: catalog median price
  discountPct: number | null; // median markdown %
  freeShippingThreshold: number | null; // null = not found, 0 = every order
}

export interface RoasResult {
  aov: number;
  discountPct: number;
  collected: number;
  cogs: number;
  shipping: number;
  shippingPaidByBrand: boolean;
  shippingReason: string;
  fees: number;
  returns: number;
  contribution: number;
  margin: number;
  breakEvenRoas: number | null; // null when contribution ≤ 0
  lossBeforeAds: boolean;
}

export const ROAS_LEVELS = [1.5, 2, 3, 4];

function shippingPaid(collected: number, threshold: number | null, a: RoasAssumptions): [boolean, string] {
  if (threshold === null) {
    return [a.brandPaysShippingWhenUnknown, `no free-shipping threshold found; assumed ${a.brandPaysShippingWhenUnknown ? "brand-paid" : "customer-paid"}`];
  }
  if (threshold === 0) return [true, "free shipping on every order"];
  return collected >= threshold
    ? [true, `the $${collected.toFixed(2)} order clears the $${threshold.toFixed(2)} free-shipping threshold`]
    : [false, `the $${collected.toFixed(2)} order is under the $${threshold.toFixed(2)} threshold, so the customer pays shipping`];
}

/** Break-even ROAS for one order. `aov` is the list-price order value; `collectedOverride` sets the paid amount directly. */
export function computeRoas(aov: number, site: Omit<SiteInputs, "aov">, a: RoasAssumptions, collectedOverride?: number): RoasResult {
  const discountPct = Math.min(95, Math.max(0, site.discountPct ?? 0));
  const collected = collectedOverride ?? aov * (1 - discountPct / 100);
  const listPrice = collectedOverride !== undefined ? collectedOverride / (1 - discountPct / 100) : aov;
  const cogs = (listPrice * a.cogsPct) / 100;
  const [paid, reason] = shippingPaid(collected, site.freeShippingThreshold, a);
  const shipping = paid ? a.shippingCost : 0;
  const fees = (collected * a.feePct) / 100 + a.feeFixed;
  const returns = (collected * a.returnsPct) / 100;
  const contribution = collected - cogs - shipping - fees - returns;
  const margin = collected > 0 ? contribution / collected : 0;
  return {
    aov: listPrice,
    discountPct,
    collected,
    cogs,
    shipping,
    shippingPaidByBrand: paid,
    shippingReason: reason,
    fees,
    returns,
    contribution,
    margin,
    breakEvenRoas: contribution > 0 && margin > 0 ? 1 / margin : null,
    lossBeforeAds: contribution <= 0,
  };
}

/** Profit (or loss) per $1,000 of ad spend at a given ROAS. */
export function profitPer1000(margin: number, roas: number): number {
  return 1000 * (roas * margin - 1);
}

/** Break-even ROAS for an order just under vs. just over a free-shipping threshold (null when no threshold > 0). */
export function thresholdComparison(site: Omit<SiteInputs, "aov">, a: RoasAssumptions): { under: RoasResult; over: RoasResult } | null {
  const t = site.freeShippingThreshold;
  if (t === null || t <= 0) return null;
  return {
    under: computeRoas(0, site, a, Math.max(0.01, t - 0.01)),
    over: computeRoas(0, site, a, t + 0.01),
  };
}

export function formatRoas(r: RoasResult): string {
  return r.breakEvenRoas === null ? "loses money on every order before ads" : `${r.breakEvenRoas.toFixed(2)}×`;
}

export function describeAssumptions(a: RoasAssumptions): string {
  return `COGS ${a.cogsPct}% of list price; shipping $${a.shippingCost.toFixed(2)} per order when brand-paid; payment fees ${a.feePct}% + $${a.feeFixed.toFixed(2)}; returns ${a.returnsPct}%`;
}

// --------------------------------------------------------------------------- //
// Step-by-step explanation (shared by the page, the Markdown export and batch tooltips)
// --------------------------------------------------------------------------- //
export type SourceKind = "site" | "assumption" | "missing" | "computed";

export interface Step {
  label: string;
  source: SourceKind;
  sourceText: string; // e.g. "from the site: catalog median price $31.96"
  formula: string; // e.g. "3% × $30.40 + $0.30"
  result: string; // e.g. "−$1.21"
}

export interface Explanation {
  result: RoasResult;
  steps: Step[];
  tableFormula: string;
  table: { roas: number; formula: string; value: number }[];
}

export function usd(v: number): string {
  const s = `$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return v < 0 ? `−${s}` : s;
}

/** A cost line: "−$1.21", or "$0.00" when nothing is deducted. */
function cost(v: number): string {
  return v > 0.004 ? `−${usd(v)}` : usd(0);
}

function pctText(v: number): string {
  return `${Number(v.toFixed(2))}%`;
}

/** Every input with its source, and every arithmetic step as formula = result. */
export function explainRoas(site: SiteInputs, a: RoasAssumptions, aov: number): Explanation {
  const inputs = { discountPct: site.discountPct, freeShippingThreshold: site.freeShippingThreshold };
  const r = computeRoas(aov, inputs, a);
  const steps: Step[] = [];

  const aovSource: [SourceKind, string] =
    site.aov === null
      ? ["missing", "not found on the site; using your value"]
      : Math.abs(aov - site.aov) < 0.005
        ? ["site", `from the site: catalog median price ${usd(site.aov)}`]
        : ["assumption", `your value (catalog median price is ${usd(site.aov)})`];
  steps.push({ label: "Average order value", source: aovSource[0], sourceText: aovSource[1], formula: "", result: usd(aov) });

  const discountSource: [SourceKind, string] =
    site.discountPct === null
      ? ["missing", "not found on the site; using 0%"]
      : ["site", "from the site: median markdown of on-sale variants"];
  const discountAmount = aov - r.collected;
  steps.push({
    label: `Discount ${pctText(r.discountPct)}`,
    source: discountSource[0],
    sourceText: discountSource[1],
    formula: `${pctText(r.discountPct)} × ${usd(aov)} = ${cost(discountAmount)}; collected = ${usd(aov)} − ${usd(discountAmount)}`,
    result: usd(r.collected),
  });

  steps.push({
    label: `Product cost (COGS) ${pctText(a.cogsPct)}`,
    source: "assumption",
    sourceText: "your assumption, % of list price",
    formula: `${pctText(a.cogsPct)} × ${usd(r.aov)}`,
    result: cost(r.cogs),
  });

  const t = site.freeShippingThreshold;
  const shipSource: [SourceKind, string] =
    t === null
      ? ["missing", `no free-shipping threshold found on the site; your assumption: ${a.brandPaysShippingWhenUnknown ? "brand pays" : "customer pays"}`]
      : t === 0
        ? ["site", "from the site: free shipping on every order, so the brand pays"]
        : r.shippingPaidByBrand
          ? ["site", `from the site: ${usd(r.collected)} order ≥ ${usd(t)} free-shipping threshold, so the brand pays`]
          : ["site", `from the site: ${usd(r.collected)} order < ${usd(t)} free-shipping threshold, so the customer pays`];
  steps.push({
    label: "Shipping",
    source: shipSource[0],
    sourceText: `${shipSource[1]}; ${usd(a.shippingCost)} per order is your assumption`,
    formula: r.shippingPaidByBrand ? `${usd(a.shippingCost)} paid by the brand` : "$0.00 to the brand",
    result: cost(r.shipping),
  });

  steps.push({
    label: "Payment fees",
    source: "assumption",
    sourceText: "your assumption",
    formula: `${pctText(a.feePct)} × ${usd(r.collected)} + ${usd(a.feeFixed)}`,
    result: cost(r.fees),
  });

  steps.push({
    label: `Returns ${pctText(a.returnsPct)}`,
    source: "assumption",
    sourceText: "your assumption, % of collected revenue refunded",
    formula: `${pctText(a.returnsPct)} × ${usd(r.collected)}`,
    result: cost(r.returns),
  });

  steps.push({
    label: "Contribution per order",
    source: "computed",
    sourceText: "computed",
    formula: `${usd(r.collected)} − ${usd(r.cogs)} − ${usd(r.shipping)} − ${usd(r.fees)} − ${usd(r.returns)}`,
    result: usd(r.contribution),
  });

  steps.push({
    label: "Contribution margin",
    source: "computed",
    sourceText: "computed",
    formula: `${usd(r.contribution)} ÷ ${usd(r.collected)}`,
    result: `${(r.margin * 100).toFixed(1)}% (${r.margin.toFixed(4)})`,
  });

  steps.push({
    label: "Break-even ROAS",
    source: "computed",
    sourceText: "computed",
    formula: r.breakEvenRoas === null ? "contribution ≤ $0, so no ROAS covers the ad cost" : `1 ÷ ${r.margin.toFixed(4)}`,
    result: r.breakEvenRoas === null ? "loses money on every order before ads" : `${r.breakEvenRoas.toFixed(2)}×`,
  });

  const table = ROAS_LEVELS.map((x) => ({
    roas: x,
    formula: `$1,000 × (${x} × ${r.margin.toFixed(4)} − 1)`,
    value: profitPer1000(r.margin, x),
  }));
  return { result: r, steps, tableFormula: "profit per $1,000 of ad spend = $1,000 × (ROAS × margin − 1), computed with the unrounded margin", table };
}

/** Plain-text breakdown (Markdown list items or tooltip lines). */
export function explanationLines(e: Explanation): string[] {
  const lines = e.steps.map((s) => `${s.label}${s.formula ? `: ${s.formula}` : ""} = ${s.result} (${s.sourceText})`);
  lines.push(`${e.tableFormula}:`);
  for (const row of e.table) lines.push(`  ${row.roas}×: ${row.formula} = ${usd(row.value)}`);
  return lines;
}

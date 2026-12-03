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

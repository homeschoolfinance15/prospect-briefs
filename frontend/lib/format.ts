export function money(v: number | null | undefined, currency?: string | null): string {
  if (v === null || v === undefined) return "—";
  const cur = currency && /^[A-Z]{3}$/.test(currency) ? currency : "USD";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: cur, maximumFractionDigits: 2 }).format(v);
  } catch {
    return `$${v.toFixed(2)}`;
  }
}

export function num(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined) return "—";
  return v.toLocaleString("en-US", { maximumFractionDigits: digits });
}

export function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? "—" : `${v.toFixed(1)}%`;
}

export function shortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export const LABELS = ["Observed Fact", "Derived Math", "Hypothesis"] as const;
export type EvidenceLabel = (typeof LABELS)[number];

/** Split "[Observed Fact] foo [Hypothesis] bar" into labeled segments. */
export function splitLabeled(text: string): { label: EvidenceLabel | null; text: string }[] {
  const re = /\[(Observed Fact|Derived Math|Hypothesis)\]/g;
  const out: { label: EvidenceLabel | null; text: string }[] = [];
  let last = 0;
  let current: EvidenceLabel | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const chunk = text.slice(last, m.index).trim();
    if (chunk || current) out.push({ label: current, text: chunk });
    current = m[1] as EvidenceLabel;
    last = m.index + m[0].length;
  }
  const tail = text.slice(last).trim();
  if (tail || current) out.push({ label: current, text: tail });
  return out.filter((s) => s.text || s.label);
}

/** "Stage 2: Scaling / Margin Pain" -> { n: 2, name: "Scaling / Margin Pain" }. */
export function stageParts(stage: string | null | undefined): { n: number | null; name: string } {
  const m = /^Stage (\d):\s*(.*)$/.exec(stage ?? "");
  return m ? { n: Number(m[1]), name: m[2] } : { n: null, name: stage ?? "" };
}

/** "Tier 1: Shopify products.json" -> "Full catalog (products.json)" etc. */
export function catalogSource(method: string | null): string {
  if (!method) return "Catalog not reachable";
  const via = method.includes("headless browser") ? ", via browser" : "";
  if (method.includes("products.json")) return `Full catalog (products.json${via})`;
  if (method.includes("Sitemap")) return `Sitemap + product pages${via}`;
  return "Page text only (low confidence)";
}

export function longDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

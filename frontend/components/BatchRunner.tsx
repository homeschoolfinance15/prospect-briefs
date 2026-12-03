"use client";

import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import { inputCls, useHealth } from "@/components/GenerateForm";
import { openLlmSettings } from "@/components/LlmSettingsButton";
import { Button, Card, Pill } from "@/components/ui";
import { llmPayload, useLlmSettings } from "@/lib/llm-settings";
import { adCells } from "@/lib/ad-activity";
import { DEFAULT_ASSUMPTIONS, describeAssumptions, explainRoas, explanationLines, type Explanation } from "@/lib/roas";
import type { FounderBrief, RawSignals } from "@/lib/types";

const ROAS_TOOLTIP = `Default assumptions: ${describeAssumptions(DEFAULT_ASSUMPTIONS)}; shipping brand-paid when the order clears the free-shipping threshold (or when no threshold was found). Order value = catalog median price, discount = median markdown.`;

const AD_TOOLTIP =
  "From a saved deep scan of this site (Meta Ad Library and Google Ads Transparency Center, US). The HTTP scan can't read ad libraries; run the deep scan (backend/run_local.py) to fill these in. Counts only: no spend is public.";

const MAX_ROWS = 25;
const CONCURRENCY = 3;

type Status = "queued" | "scanning" | "analyzing" | "done" | "error";
interface Row {
  key: string;
  brand: string;
  domain: string;
  status: Status;
  raw?: RawSignals;
  brief?: FounderBrief;
  aiError?: string;
  error?: string;
  seconds?: number;
  slug?: string;
}

type SortKey =
  | "default"
  | "brand"
  | "products"
  | "median"
  | "onSale"
  | "freeShip"
  | "channels"
  | "amazon"
  | "vendors"
  | "fit"
  | "roas"
  | "metaAds"
  | "metaNew"
  | "amazonAds"
  | "googleAds";

function roasTooltip(ex: Explanation): string {
  return `${ROAS_TOOLTIP}\n\n${explanationLines(ex).join("\n")}\n\nClick the value to expand.`;
}

function parseLines(text: string): { brand: string; domain: string }[] {
  const out: { brand: string; domain: string }[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\n/)) {
    const parts = line.split(/[,\t]/).map((p) => p.trim()).filter(Boolean);
    if (!parts.length) continue;
    const domainIdx = parts.findIndex((p) => /^[^\s]+\.[a-z]{2,}(\/.*)?$/i.test(p.replace(/^https?:\/\//, "")));
    if (domainIdx < 0) continue;
    const domain = parts[domainIdx].replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
    const brand = parts.filter((_, i) => i !== domainIdx).join(" ");
    if (seen.has(domain)) continue;
    seen.add(domain);
    out.push({ brand, domain });
    if (out.length >= MAX_ROWS) break;
  }
  return out;
}

function cells(r: Row) {
  const raw = r.raw;
  const c = raw?.catalog;
  return {
    products: c ? (c.sku_count ?? c.sku_count_estimate) : null,
    productsEstimated: !!c && c.sku_count === null && c.sku_count_estimate !== null,
    median: c?.price_median ?? null,
    onSale: c?.pct_variants_on_sale ?? null,
    freeShip: raw?.storefront.free_shipping_threshold ?? null,
    channels: raw?.ad_channels?.map((x) => x.channel) ?? [],
    amazon: raw?.amazon?.signal_count ?? null,
    amazonList: raw?.amazon?.signals ?? [],
    attribution: (raw?.derived.attribution_stack ?? []).filter((t) => !t.startsWith("First-party")),
    vendors: raw?.storefront.vendors?.length ?? null,
    fit: r.brief?.laurence_fit_score ?? null,
    gaps: raw?.data_gaps.length ?? null,
    ads: adCells(raw),
    roasEx:
      c?.price_median && c.price_median > 0
        ? explainRoas(
            { aov: c.price_median, discountPct: c.median_discount_pct, freeShippingThreshold: raw?.storefront.free_shipping_threshold ?? null },
            DEFAULT_ASSUMPTIONS,
            c.price_median,
          )
        : null,
  };
}

function money(v: number | null): string {
  return v === null ? "—" : `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function AdTds({ raw }: { raw: RawSignals | undefined }) {
  const a = adCells(raw);
  if (!raw) return <td colSpan={4} />;
  if (!a.has) {
    return (
      <td colSpan={4} className="px-3 py-2.5 text-left text-xs text-subtle" title={AD_TOOLTIP}>
        deep scan only
      </td>
    );
  }
  const from = raw.ad_activity?.collected_at?.slice(0, 10);
  const title = `${AD_TOOLTIP}\n\nCollected ${from}${raw.ad_activity_from ? ` (brief /${raw.ad_activity_from.slug})` : ""}.`;
  return (
    <>
      <td className="px-3 py-2.5 text-right tabular-nums" title={title}>
        {a.metaActive !== null ? a.metaActive.toLocaleString() : a.metaStatus === "not found" ? <span className="text-xs text-subtle">not found</span> : "—"}
      </td>
      <td className="px-3 py-2.5 text-right tabular-nums" title={title}>
        {a.metaNew30 === null ? "—" : (
          <>
            {a.metaNew30}
            <span className="text-xs text-subtle"> / {a.metaParsed}</span>
          </>
        )}
      </td>
      <td className="px-3 py-2.5 text-right tabular-nums" title={title}>
        {a.metaAmazonPct === null ? "—" : `${a.metaAmazonPct}%`}
      </td>
      <td className="px-3 py-2.5 text-right" title={title}>
        {a.google === null ? "—" : a.google ? <span>yes{a.googleText ? <span className="text-xs text-subtle"> · {a.googleText}</span> : null}</span> : "no"}
      </td>
    </>
  );
}

export default function BatchRunner() {
  const settings = useLlmSettings();
  const health = useHealth();
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);
  const [withAi, setWithAi] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "default", dir: -1 });
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [openRoas, setOpenRoas] = useState<string | null>(null);
  const rowsRef = useRef<Row[]>([]);
  const canAi = settings.apiKey.trim().length > 0 || !!health.serverKey;
  const parsed = useMemo(() => parseLines(text), [text]);

  function update(key: string, patch: Partial<Row>) {
    rowsRef.current = rowsRef.current.map((r) => (r.key === key ? { ...r, ...patch } : r));
    setRows(rowsRef.current);
  }

  async function scanOne(row: Row) {
    const t0 = Date.now();
    update(row.key, { status: "scanning" });
    try {
      const res = await fetch("/api/scan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ domain: row.domain, brand_name: row.brand }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.raw) throw new Error(data.detail ?? `HTTP ${res.status}`);
      const raw = data.raw as RawSignals;
      update(row.key, { raw, brand: raw.brand_name, seconds: Math.round((Date.now() - t0) / 100) / 10 });
      if (withAi && canAi) {
        update(row.key, { status: "analyzing" });
        const ai = await fetch("/api/analyze", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ raw, llm: llmPayload(settings) }),
        });
        const aiData = await ai.json().catch(() => ({}));
        if (ai.ok && aiData.brief) update(row.key, { brief: aiData.brief });
        else update(row.key, { aiError: aiData.detail ?? `HTTP ${ai.status}` });
      }
      update(row.key, { status: "done" });
    } catch (e) {
      update(row.key, { status: "error", error: e instanceof Error ? e.message : String(e), seconds: Math.round((Date.now() - t0) / 100) / 10 });
    }
  }

  async function run() {
    const initial: Row[] = parsed.map((p, i) => ({ key: `${i}-${p.domain}`, brand: p.brand, domain: p.domain, status: "queued" }));
    rowsRef.current = initial;
    setRows(initial);
    setSaveMsg(null);
    setRunning(true);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, initial.length) }, async () => {
        while (next < initial.length) await scanOne(initial[next++]);
      }),
    );
    setRunning(false);
  }

  async function saveAll() {
    const done = rowsRef.current.filter((r) => r.status === "done" && r.raw);
    if (!done.length) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const res = await fetch("/api/briefs/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items: done.map((r) => ({ raw_signals: r.raw, brief_data: r.brief ?? null })) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? `HTTP ${res.status}`);
      for (const s of data.saved as { slug: string; domain: string }[]) {
        const row = rowsRef.current.find((r) => r.raw?.input_domain === s.domain);
        if (row) update(row.key, { slug: s.slug });
      }
      setSaveMsg(`Saved ${data.saved.length}${data.failed.length ? `, ${data.failed.length} failed` : ""}.`);
    } catch (e) {
      setSaveMsg(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  function exportCsv() {
    const header = [
      "brand", "domain", "products", "median_price", "pct_variants_on_sale", "free_shipping_threshold", "ad_channels_tagged", "amazon_signals",
      "attribution_tools", "vendors", "break_even_roas_default_assumptions", "meta_status", "meta_active_ads", "meta_new_last_30d", "meta_ads_parsed",
      "meta_pct_ads_to_amazon", "google_ads_found", "google_ad_count", "ad_activity_collected_at", "fit_score", "data_gaps", "status", "brief_url",
    ];
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [header.join(",")];
    for (const r of sorted) {
      const c = cells(r);
      lines.push(
        [
          r.brand, r.domain, c.products, c.median, c.onSale, c.freeShip, c.channels.join("; "), c.amazonList.join("; "),
          c.attribution.join("; "), c.vendors, c.roasEx ? (c.roasEx.result.breakEvenRoas === null ? "loss before ads" : c.roasEx.result.breakEvenRoas.toFixed(2)) : "",
          c.ads.metaStatus, c.ads.metaActive, c.ads.metaNew30, c.ads.metaParsed, c.ads.metaAmazonPct, c.ads.google === null ? "" : c.ads.google ? "yes" : "no", c.ads.googleText,
          r.raw?.ad_activity?.collected_at ?? "", c.fit, c.gaps, r.status === "error" ? `error: ${r.error}` : r.status,
          r.slug ? `${location.origin}/brief/${r.slug}` : "",
        ].map(esc).join(","),
      );
    }
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `prospect-scan-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const sorted = useMemo(() => {
    const val = (r: Row, k: SortKey): number | string => {
      const c = cells(r);
      switch (k) {
        case "brand":
          return r.brand.toLowerCase();
        case "products":
          return c.products ?? -1;
        case "median":
          return c.median ?? -1;
        case "onSale":
          return c.onSale ?? -1;
        case "freeShip":
          return c.freeShip ?? -1;
        case "channels":
          return c.channels.length;
        case "amazon":
          return c.amazon ?? -1;
        case "vendors":
          return c.vendors ?? -1;
        case "fit":
          return c.fit ?? -1;
        case "roas":
          return c.roasEx ? (c.roasEx.result.breakEvenRoas ?? 99) : -1;
        case "metaAds":
          return c.ads.metaActive ?? -1;
        case "metaNew":
          return c.ads.metaNew30 ?? -1;
        case "amazonAds":
          return c.ads.metaAmazonPct ?? -1;
        case "googleAds":
          return c.ads.google === null ? -1 : c.ads.google ? 1 : 0;
        default:
          return 0;
      }
    };
    const list = [...rows];
    if (sort.key === "default") {
      return list.sort((a, b) => {
        const ca = cells(a);
        const cb = cells(b);
        return (cb.amazon ?? -1) - (ca.amazon ?? -1) || cb.channels.length - ca.channels.length || (cb.products ?? -1) - (ca.products ?? -1);
      });
    }
    return list.sort((a, b) => {
      const x = val(a, sort.key);
      const y = val(b, sort.key);
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });
  }, [rows, sort]);

  const doneCount = rows.filter((r) => r.status === "done" || r.status === "error").length;
  const th = (k: SortKey, label: string, align = "text-right", title?: string) => (
    <th className={`whitespace-nowrap px-3 py-2 font-medium ${align}`} title={title}>
      <button
        type="button"
        onClick={() => setSort((s) => ({ key: k, dir: s.key === k ? (s.dir === 1 ? -1 : 1) : k === "brand" ? 1 : -1 }))}
        className={`hover:text-fg ${sort.key === k ? "text-fg" : ""}`}
      >
        {label}
        {sort.key === k ? (sort.dir === 1 ? " ↑" : " ↓") : ""}
      </button>
    </th>
  );

  return (
    <div className="space-y-6">
      <Card className="space-y-3 p-5 shadow-sm">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">
            Brands, one per line <span className="font-normal text-subtle">(up to {MAX_ROWS}: &quot;Brand, domain&quot; or just a domain)</span>
          </span>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={running}
            rows={6}
            spellCheck={false}
            placeholder={"Magic Spoon, magicspoon.com\ngraza.co\nGymshark, gymshark.com"}
            className={`${inputCls} h-auto py-2 font-mono text-sm`}
          />
        </label>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className={`flex flex-wrap items-center gap-2 text-sm ${canAi ? "text-muted" : "text-subtle"}`}>
            <input
              type="checkbox"
              checked={withAi && canAi}
              disabled={!canAi || running}
              onChange={(e) => setWithAi(e.target.checked)}
              className="h-4 w-4 accent-[var(--color-accent)]"
            />
            Add AI fit score (slower)
            {!canAi ? (
              <button type="button" onClick={openLlmSettings} className="font-medium text-accent hover:underline">
                add a key
              </button>
            ) : null}
          </label>
          <div className="flex items-center gap-3">
            <span className="text-sm text-subtle">{parsed.length} site{parsed.length === 1 ? "" : "s"}</span>
            <Button variant="primary" onClick={run} disabled={running || !parsed.length}>
              {running ? `Scanning… ${doneCount}/${rows.length}` : "Scan all"}
            </Button>
          </div>
        </div>
      </Card>

      {rows.length ? (
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
            <div className="text-sm text-muted">
              {doneCount}/{rows.length} finished · sorted by{" "}
              {sort.key === "default" ? "Amazon signals, then ad channels, then products" : sort.key}
              {sort.key !== "default" ? (
                <button type="button" onClick={() => setSort({ key: "default", dir: -1 })} className="ml-2 text-accent hover:underline">
                  reset
                </button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {saveMsg ? <span className="text-xs text-subtle">{saveMsg}</span> : null}
              <Button onClick={exportCsv} disabled={!doneCount}>
                Export CSV
              </Button>
              <Button onClick={saveAll} disabled={running || saving || !rows.some((r) => r.status === "done")}>
                {saving ? "Saving…" : "Save all"}
              </Button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1420px] text-sm">
              <thead className="bg-sunken/60 text-xs text-subtle">
                <tr>
                  {th("brand", "Brand", "text-left")}
                  {th("products", "Products")}
                  {th("median", "Median price")}
                  {th("onSale", "% on sale")}
                  {th("freeShip", "Free ship at")}
                  {th("channels", "Ad channels tagged", "text-left")}
                  {th("amazon", "Amazon signals", "text-left")}
                  {th("metaAds", "Meta active ads ⓘ", "text-right", AD_TOOLTIP)}
                  {th("metaNew", "New in 30 days", "text-right", `${AD_TOOLTIP}\n\nAmong the Meta ads parsed (up to 100).`)}
                  {th("amazonAds", "% to Amazon", "text-right", `${AD_TOOLTIP}\n\nShare of parsed Meta ads whose link goes to Amazon.`)}
                  {th("googleAds", "Google ads", "text-right", AD_TOOLTIP)}
                  <th className="px-3 py-2 text-left font-medium">Attribution</th>
                  {th("vendors", "Vendors")}
                  {th("roas", "Break-even ROAS ⓘ", "text-right", ROAS_TOOLTIP)}
                  {withAi ? th("fit", "Fit") : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {sorted.map((r) => {
                  const c = cells(r);
                  return [
                    <tr key={r.key} className="align-top">
                      <td className="px-3 py-2.5">
                        <div className="font-medium">
                          {r.slug ? (
                            <Link href={`/brief/${r.slug}`} className="text-accent hover:underline">
                              {r.brand || r.domain}
                            </Link>
                          ) : (
                            r.brand || r.domain
                          )}
                        </div>
                        <div className="text-xs text-subtle">
                          {r.domain}
                          {r.seconds ? ` · ${r.seconds}s` : ""}
                        </div>
                        {r.status === "error" ? <div className="text-xs text-bad">{r.error}</div> : null}
                        {r.status === "scanning" || r.status === "analyzing" || r.status === "queued" ? (
                          <div className="text-xs text-accent">{r.status}…</div>
                        ) : null}
                        {r.aiError ? <div className="text-xs text-warn">AI: {r.aiError}</div> : null}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">
                        {c.products === null ? "—" : `${c.productsEstimated ? "~" : ""}${c.products.toLocaleString()}`}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{money(c.median)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{c.onSale === null ? "—" : `${c.onSale}%`}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{c.freeShip === null ? "—" : c.freeShip === 0 ? "all orders" : money(c.freeShip)}</td>
                      <td className="px-3 py-2.5">
                        <div className="flex max-w-[16rem] flex-wrap gap-1">
                          {c.channels.length ? c.channels.map((ch) => <Pill key={ch}>{ch}</Pill>) : r.raw ? <span className="text-subtle">none</span> : null}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        {c.amazon === null ? null : c.amazon ? (
                          <div className="max-w-[14rem] text-xs text-muted">
                            <span className="font-medium text-fg">{c.amazon}</span> · {c.amazonList.join(", ")}
                          </div>
                        ) : (
                          <span className="text-subtle">none</span>
                        )}
                      </td>
                      <AdTds raw={r.raw} />
                      <td className="px-3 py-2.5 text-xs text-muted">{r.raw ? c.attribution.join(", ") || "—" : null}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{c.vendors ?? "—"}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums" title={c.roasEx ? roasTooltip(c.roasEx) : ROAS_TOOLTIP}>
                        {c.roasEx ? (
                          <button
                            type="button"
                            onClick={() => setOpenRoas((k) => (k === r.key ? null : r.key))}
                            className="tabular-nums underline decoration-dotted underline-offset-2 hover:text-accent"
                          >
                            {c.roasEx.result.breakEvenRoas === null ? <span className="text-bad">loss</span> : `${c.roasEx.result.breakEvenRoas.toFixed(2)}×`}
                          </button>
                        ) : (
                          "—"
                        )}
                      </td>
                      {withAi ? <td className="px-3 py-2.5 text-right tabular-nums">{c.fit ?? "—"}</td> : null}
                    </tr>,
                    openRoas === r.key && c.roasEx ? (
                      <tr key={`${r.key}-roas`} className="bg-sunken/50">
                        <td colSpan={withAi ? 15 : 14} className="px-3 py-3">
                          <div className="mb-1 text-xs font-semibold text-subtle">
                            Break-even ROAS for {r.brand || r.domain}, default assumptions
                          </div>
                          <ul className="space-y-0.5 font-mono text-xs text-muted">
                            {explanationLines(c.roasEx).map((l, i) => (
                              <li key={i} className="whitespace-pre-wrap">
                                {l}
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    ) : null,
                  ];
                })}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
    </div>
  );
}

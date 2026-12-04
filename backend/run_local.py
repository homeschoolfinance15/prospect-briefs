"""Run the full pipeline locally and save the result to MySQL (MYSQL_URL) or the local JSON store.

    python run_local.py --brand "SPYLT" --domain "drinkspylt.com"
    python run_local.py --brand "Magic Spoon" --domain magicspoon.com --no-llm
    python run_local.py --analyze magic-spoon            # (re)write the AI brief for a saved record
    python run_local.py --batch brands.txt --csv out.csv  # several brands, one at a time, paced

Batch files have one brand per line: "Brand, domain" (or just a domain).

The AI brief (Phase 2) runs only if an LLM key is available: --llm-key, or LLM_API_KEY in .env.
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import logging
import os
import sys
from pathlib import Path

from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
load_dotenv(HERE / ".env")

from analyzer import LLMOverride  # noqa: E402
from collector.ads import amazon_share, summary_line  # noqa: E402
from collector.amazon import batch_cells as amazon_batch_cells  # noqa: E402
from collector.amazon import summary_line as amazon_summary_line  # noqa: E402
from collector.common import normalize_domain, registrable_domain  # noqa: E402
from db import get_store  # noqa: E402
from schemas import AdActivity, AmazonSearch  # noqa: E402
from service import analyze_existing, generate_and_save  # noqa: E402

BATCH_COLUMNS = [
    "brand", "domain", "slug", "platform", "products", "median_price", "free_shipping_threshold",
    "meta_page", "meta_status", "meta_active_ads", "meta_ads_parsed", "meta_new_last_30d", "meta_pct_to_amazon",
    "meta_pct_to_brand_site", "meta_median_days_running", "google_ads_found", "google_ad_count",
    "google_last_shown", "amazon_search_status", "amazon_own_slots", "amazon_competitors", "amazon_competitor_names",
    "amazon_top_banner", "amazon_organic_top10", "data_gaps",
]


def progress(step: str, status: str, message: str) -> None:
    mark = {"running": "…", "done": "✓", "failed": "✗", "skipped": "–"}.get(status, "·")
    print(f"  {mark} {step:<10} {message}", flush=True)


async def main() -> int:
    ap = argparse.ArgumentParser(description="Prospect Briefs: local run")
    ap.add_argument("--brand", help="Brand name, e.g. 'SPYLT'")
    ap.add_argument("--domain", help="Storefront domain, e.g. drinkspylt.com")
    ap.add_argument("--analyze", metavar="SLUG", help="Only (re)run the LLM brief for an existing record")
    ap.add_argument("--no-llm", action="store_true", help="Collect + save signals only")
    ap.add_argument("--llm-key", help="LLM API key for this run (default: LLM_API_KEY from .env)")
    ap.add_argument("--llm-base-url", help="OpenAI-compatible base URL (default: Gemini)")
    ap.add_argument("--llm-model", help="Model id (default: provider default)")
    ap.add_argument("--print-json", action="store_true", help="Print the saved record as JSON")
    ap.add_argument("--no-ads", action="store_true", help="Skip the Meta Ad Library / Google Ads Transparency step")
    ap.add_argument("--no-amazon", action="store_true", help="Skip the Amazon search for the brand's name")
    ap.add_argument("--batch", metavar="FILE", help="Run several brands from a file ('Brand, domain' per line)")
    ap.add_argument("--csv", metavar="FILE", help="With --batch: write one row per brand to this CSV")
    ap.add_argument("--pace", type=float, default=20.0, help="With --batch: seconds between brands (default 20)")
    args = ap.parse_args()

    llm = LLMOverride(api_key=args.llm_key, base_url=args.llm_base_url, model=args.llm_model)
    store = get_store()

    if args.batch:
        return await run_batch(args, llm)

    if args.analyze:
        print(f"Re-analyzing '{args.analyze}' (storage: {store.kind})")
        try:
            result = await analyze_existing(args.analyze, llm, progress=progress)
        except KeyError:
            print(f"No saved brief named '{args.analyze}'", file=sys.stderr)
            return 1
    else:
        if not (args.brand and args.domain):
            ap.error("--brand and --domain are required (or use --analyze SLUG)")
        print(f"Collecting {args.brand} ({args.domain}); storage: {store.kind}")
        result = await generate_and_save(
            args.brand,
            args.domain,
            collection_mode="local_full",
            llm=llm,
            run_analysis=not args.no_llm,
            progress=progress,
            ad_activity=False if args.no_ads else None,
            amazon_search=False if args.no_amazon else None,
        )

    record, analysis = result["record"], result["analysis"]
    raw = record.get("raw_signals") or {}
    brief = record.get("brief_data") or {}
    print()
    print(f"slug:      {record['slug']}  ({result['storage']})")
    print(f"domain:    {record['domain']} -> {raw.get('resolved_domain')}")
    print(f"timings:   {raw.get('durations_s')}")
    print(f"data gaps: {len(raw.get('data_gaps') or [])}")
    if raw.get("ad_activity"):
        print(f"ads:       {summary_line(AdActivity.model_validate(raw['ad_activity']))}")
    if raw.get("amazon_search"):
        print(f"amazon:    {amazon_summary_line(AmazonSearch.model_validate(raw['amazon_search']))}")
    print(f"analysis:  {analysis['status']}" + (f" ({analysis['error']})" if analysis.get("error") else ""))
    if brief:
        print(f"stage:     {brief.get('martech_maturity_stage')}")
        print(f"summary:   {brief.get('executive_summary', '')[:400]}")
    if args.print_json:
        print(json.dumps(record, indent=2, default=str))
    return 0 if analysis["status"] != "failed" else 2


def read_batch(path: str) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    seen: set[str] = set()
    for line in Path(path).read_text().splitlines():
        parts = [p.strip() for p in line.replace("\t", ",").split(",") if p.strip()]
        if not parts or parts[0].startswith("#"):
            continue
        domain_i = next((i for i, p in enumerate(parts) if "." in p and " " not in p), None)
        if domain_i is None:
            continue
        try:
            host = normalize_domain(parts[domain_i])
        except ValueError:
            continue
        if host in seen:
            continue
        seen.add(host)
        brand = " ".join(p for i, p in enumerate(parts) if i != domain_i) or registrable_domain(host).split(".")[0]
        out.append((brand, host))
    return out


def batch_row(record: dict) -> dict:
    raw = record.get("raw_signals") or {}
    c, s = raw.get("catalog") or {}, raw.get("storefront") or {}
    row = {
        "brand": record.get("brand_name"),
        "domain": record.get("domain"),
        "slug": record.get("slug"),
        "platform": s.get("platform"),
        "products": c.get("sku_count") if c.get("sku_count") is not None else c.get("sku_count_estimate"),
        "median_price": c.get("price_median"),
        "free_shipping_threshold": s.get("free_shipping_threshold"),
        "data_gaps": len(raw.get("data_gaps") or []),
    }
    if raw.get("ad_activity"):
        a = AdActivity.model_validate(raw["ad_activity"])
        m, g = a.meta, a.google
        parsed = sum(m.landing_split.values())
        row.update(
            meta_page=m.page_name,
            meta_status={"page_found": "found", "advertiser_cards_only": "found (search cards only)", "page_no_active_ads": "found, 0 active",
                         "no_ads_found": "not found"}.get(m.outcome, m.outcome),
            meta_active_ads=0 if m.outcome == "page_no_active_ads" else m.active_ads_reported,
            meta_ads_parsed=m.cards_parsed or None,
            meta_new_last_30d=m.new_last_30d,
            meta_pct_to_amazon=amazon_share(m),
            meta_pct_to_brand_site=round(100 * m.landing_split.get("brand", 0) / parsed, 1) if parsed else None,
            meta_median_days_running=m.median_days_running,
            google_ads_found=("yes" if (g.ad_count_max or 0) > 0 else "no") if g.status == "ok" else None,
            google_ad_count=g.ad_count_text,
            google_last_shown=g.last_shown,
        )
    if raw.get("amazon_search"):
        z = AmazonSearch.model_validate(raw["amazon_search"])
        row.update(
            amazon_search_status=z.outcome,
            **amazon_batch_cells(z),
            amazon_competitor_names="; ".join(f"{c.name} ({c.slots})" for c in z.competitors) or None,
            amazon_top_banner=(f"{z.top_banner}: {z.top_banner_brand}" if z.top_banner_brand else z.top_banner)
            if z.outcome in ("found", "not_found") else None,
            amazon_organic_top10=f"{z.organic_top10_brand}/{z.organic_top10_total}" if z.outcome == "found" else None,
        )
    return row


async def run_batch(args, llm: LLMOverride) -> int:
    brands = read_batch(args.batch)
    if not brands:
        print(f"No 'Brand, domain' lines in {args.batch}", file=sys.stderr)
        return 1
    print(f"Batch: {len(brands)} brands, one at a time, {args.pace:g}s apart (storage: {get_store().kind})")
    rows: list[dict] = []
    for i, (brand, domain) in enumerate(brands):
        if i:
            await asyncio.sleep(args.pace)
        print(f"\n[{i + 1}/{len(brands)}] {brand} ({domain})")
        try:
            result = await generate_and_save(
                brand,
                domain,
                collection_mode="local_full",
                llm=llm,
                run_analysis=not args.no_llm,
                progress=progress,
                ad_activity=False if args.no_ads else None,
                amazon_search=False if args.no_amazon else None,
            )
        except Exception as exc:  # one brand failing never stops the batch
            print(f"  ✗ failed: {type(exc).__name__}: {exc}")
            rows.append({"brand": brand, "domain": domain})
            continue
        rows.append(batch_row(result["record"]))
    if args.csv:
        with open(args.csv, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=BATCH_COLUMNS, extrasaction="ignore")
            w.writeheader()
            w.writerows(rows)
        print(f"\nWrote {len(rows)} rows to {args.csv}")
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "WARNING"))
    sys.exit(asyncio.run(main()))

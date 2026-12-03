"""Quick CLI check for the Phase 1 collectors.

    python smoke_collectors.py --domain drinkspylt.com
    python smoke_collectors.py --domain brand.com --start-tier 2      # force the sitemap path
    python smoke_collectors.py --domain brand.com --only catalog
    python smoke_collectors.py --domain graza.co --brand Graza --only ads   # Meta Ad Library + Google Ads Transparency

Prints a compact summary (nothing is written to disk). Add --json to dump the full payload.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
from pathlib import Path

from dotenv import load_dotenv

from collector import collect_catalog, collect_storefront
from collector.ads import collect_ad_activity, summary_line

HERE = Path(__file__).resolve().parent


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--domain", required=True)
    ap.add_argument("--only", choices=["catalog", "storefront", "ads"])
    ap.add_argument("--brand", help="Brand name for the ad-library search (default: the domain's first label)")
    ap.add_argument("--start-tier", type=int, default=1, choices=[1, 2, 3])
    ap.add_argument("--product-url", help="Override the sample product URL passed to the storefront collector")
    ap.add_argument("--json", action="store_true", help="Print the full JSON payload")
    args = ap.parse_args()

    out: dict = {"domain": args.domain}
    if args.only == "ads":
        ads = await collect_ad_activity(args.brand or args.domain.split(".")[0], args.domain)
        if args.json:
            print(json.dumps(ads.model_dump(), indent=2, default=str))
        print(f"\n=== {args.domain}\n[ads] {summary_line(ads)} ({ads.duration_s}s)")
        m = ads.meta
        print(f"   meta: page={m.page_name} ({m.page_id}) match={m.page_match!r}")
        print(f"   meta: landing={m.landing_split} formats={m.formats} offers={m.offers} median_days={m.median_days_running}")
        g = ads.google
        print(f"   google: {g.ad_count_text} formats={g.formats} platforms={g.platforms} approx={g.approximate} last_shown={g.last_shown}")
        for gap in ads.data_gaps:
            print(f"   gap: {gap}")
        return
    sample_url = args.product_url
    if args.only != "storefront":
        catalog = await collect_catalog(args.domain, start_tier=args.start_tier)
        out["catalog"] = catalog.model_dump()
        sample_url = sample_url or (catalog.sample_product_urls[0] if catalog.sample_product_urls else None)
        target = catalog.resolved_domain or args.domain
    else:
        target = args.domain
    if args.only != "catalog":
        storefront = await collect_storefront(target, sample_url)
        out["storefront"] = storefront.model_dump()

    if args.json:
        print(json.dumps(out, indent=2, default=str))
    print(f"\n=== {args.domain}")
    if "catalog" in out:
        c = out["catalog"]
        print(f"[catalog] status={c['status']} method={c['catalog_method']} resolved={c['resolved_domain']} "
              f"skus={c['sku_count']} est={c['sku_count_estimate']} prices={c['price_min']}/{c['price_median']}/"
              f"{c['price_max']} {c['currency']} new90={c['new_skus_last_90d']} prev90={c['new_skus_prev_90d']} "
              f"({c['duration_s']}s)")
        for g in c["data_gaps"]:
            print(f"   gap: {g}")
    if "storefront" in out:
        s = out["storefront"]
        px = s["meta_pixel_audit"]
        print(f"[storefront] status={s['status']} http={s['http_status']} platform={s['platform']} "
              f"requests={s['requests_captured']}->{s['requests_after_funnel']} ({s['duration_s']}s)")
        print(f"   vendors ({s['vendors_total']}):")
        for v in s["vendors"]:
            print(f"     {v['requests']:4d}  {v['domain']:<45} {v['kind']:<22} {','.join(v['resource_types'])}")
        print(f"   pixel ids={px['pixel_ids_found']} pageviews_on_load={px['pageview_fires_on_load']} "
              f"dup={px['duplicate_warning']} events={px['events_seen']}")
        print(f"   first_party_tracking={s['first_party_tracking']['detected']} {s['first_party_tracking']['subdomains']}")
        print(f"   free_shipping={s['free_shipping_threshold']}  evidence={s['free_shipping_evidence']!r}")
        for g in s["data_gaps"]:
            print(f"   gap: {g}")


if __name__ == "__main__":
    load_dotenv(HERE / ".env")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    asyncio.run(main())

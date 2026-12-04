"""Phase 1 orchestration: catalog -> storefront (with a sample product URL from the catalog) -> ad
activity (Meta Ad Library, Google Ads Transparency Center) -> Amazon search for the brand's name. One browser
at a time.

Every collector is additionally wrapped in a timeout + try/except here, so one failure only ever
produces a data gap, never a crashed pipeline.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import math
import re
import time
from typing import Any, Awaitable, Callable, TypeVar

from schemas import AdActivity, AmazonSearch, CatalogSignals, DerivedMetrics, RawSignals, StorefrontSignals

from .ads import collect_ad_activity, summary_line
from .amazon import collect_amazon_search
from .amazon import summary_line as amazon_summary_line
from .catalog import collect_catalog
from .common import env_bool, normalize_domain, registrable_domain, short_error, strip_www
from .storefront import attribution_hints, collect_storefront

log = logging.getLogger(__name__)

# step, status ("running" | "done" | "failed"), human-readable message
ProgressFn = Callable[[str, str, str], Any]

STEP_TIMEOUTS_S = {"catalog": 200.0, "storefront": 150.0, "ads": 180.0, "amazon": 130.0}

M = TypeVar("M")


async def collect_raw_signals(
    brand_name: str,
    domain: str,
    *,
    collection_mode: str = "local_full",
    progress: ProgressFn | None = None,
    ad_activity: bool | None = None,
    amazon_search: bool | None = None,
) -> RawSignals:
    brand = (brand_name or "").strip()
    host = normalize_domain(domain)  # raises ValueError on garbage input (validated by callers)
    t0 = time.monotonic()

    async def emit(step: str, status: str, message: str) -> None:
        if progress is None:
            return
        try:
            result = progress(step, status, message)
            if inspect.isawaitable(result):
                await result
        except Exception:
            pass

    async def catalog_then_storefront() -> tuple[CatalogSignals, StorefrontSignals]:
        await emit("catalog", "running", "Catalog: products.json → sitemap + JSON-LD → headless browser")
        catalog = await _guard(
            "catalog", collect_catalog(host), STEP_TIMEOUTS_S["catalog"], lambda: CatalogSignals(input_domain=host)
        )
        await emit("catalog", _step_status(catalog.status), _catalog_summary(catalog))

        target = catalog.resolved_domain or host
        sample = catalog.sample_product_urls[0] if catalog.sample_product_urls else None
        await emit("storefront", "running", f"Storefront: scrolling {target}" + (" + 1 product page" if sample else ""))
        storefront = await _guard(
            "storefront",
            collect_storefront(target, sample),
            STEP_TIMEOUTS_S["storefront"],
            lambda: StorefrontSignals(input_domain=target),
        )
        await emit("storefront", _step_status(storefront.status), _storefront_summary(storefront))
        return catalog, storefront

    catalog, storefront = await catalog_then_storefront()
    if not brand:
        brand = brand_from_title(storefront.page_title, catalog.resolved_domain or storefront.final_domain or host)

    ads: AdActivity | None = None
    if ad_activity if ad_activity is not None else env_bool("COLLECT_AD_ACTIVITY", True):
        await emit("ads", "running", "Ad activity: Meta Ad Library, then Google Ads Transparency Center")
        ads_domain = catalog.resolved_domain or storefront.final_domain or host
        ads = await _guard("ads", collect_ad_activity(brand, ads_domain), STEP_TIMEOUTS_S["ads"], AdActivity)
        ok = ads.meta.status != "unavailable" or ads.google.status != "unavailable"
        await emit("ads", "done" if ok else "failed", summary_line(ads))
    else:
        await emit("ads", "skipped", "Ad activity skipped")

    amazon: AmazonSearch | None = None
    if amazon_search if amazon_search is not None else env_bool("COLLECT_AMAZON", True):
        await emit("amazon", "running", f'Amazon: searching "{brand}" on amazon.com (logged out)')
        site_amazon = storefront.amazon if storefront.status != "unavailable" else None
        amazon = await _guard(
            "amazon",
            collect_amazon_search(brand, site_amazon, domain=catalog.resolved_domain or storefront.final_domain or host),
            STEP_TIMEOUTS_S["amazon"],
            AmazonSearch,
        )
        await emit("amazon", "done" if amazon.outcome in ("found", "not_found") else "failed", amazon_summary_line(amazon))
    else:
        await emit("amazon", "skipped", "Amazon search skipped")

    raw = RawSignals(
        brand_name=brand,
        input_domain=host,
        resolved_domain=catalog.resolved_domain or storefront.final_domain or host,
        collection_mode=collection_mode,
        catalog=catalog,
        storefront=storefront,
        derived=compute_derived(catalog, storefront),
        amazon=storefront.amazon if storefront.status != "unavailable" else None,
        ad_channels=storefront.ad_channels if storefront.status != "unavailable" else None,
        ad_activity=ads,
        amazon_search=amazon,
    )
    raw.data_gaps = [
        *catalog.data_gaps, *storefront.data_gaps, *(ads.data_gaps if ads else []), *(amazon.data_gaps if amazon else [])
    ]
    raw.durations_s = {
        "catalog": catalog.duration_s or 0.0,
        "storefront": storefront.duration_s or 0.0,
        **({"ads": ads.duration_s or 0.0} if ads else {}),
        **({"amazon": amazon.duration_s or 0.0} if amazon else {}),
        "total": round(time.monotonic() - t0, 2),
    }
    return raw


def brand_from_title(title: str | None, host: str) -> str:
    """Brand name for an empty input: the title segment matching the domain ("Shop Protein Cereal | Magic Spoon"
    on magicspoon.com -> "Magic Spoon"), else the domain's first label."""
    label = registrable_domain(strip_www(host)).split(".")[0]
    for seg in re.split(r"\s+[|–—:·-]\s+", title or ""):
        norm = re.sub(r"[^a-z0-9]", "", seg.lower())
        if norm and (norm in label or label in norm) and len(seg) <= 60:
            return seg.strip()
    return label.capitalize()


async def _guard(name: str, coro: Awaitable[M], timeout_s: float, fallback: Callable[[], M]) -> M:
    """Belt and braces: collectors already never raise, but the pipeline must not depend on that."""
    try:
        return await asyncio.wait_for(coro, timeout=timeout_s)
    except TimeoutError:
        model = fallback()
        model.data_gaps.append(f"{name}: collector exceeded pipeline timeout ({timeout_s:.0f}s)")
        return model
    except Exception as exc:
        log.exception("%s collector crashed", name)
        model = fallback()
        model.data_gaps.append(f"{name}: collector crashed ({short_error(exc)})")
        return model


# --------------------------------------------------------------------------- #
# Derived metrics
# --------------------------------------------------------------------------- #
def compute_derived(catalog: CatalogSignals, storefront: StorefrontSignals) -> DerivedMetrics:
    d = DerivedMetrics(free_shipping_threshold=storefront.free_shipping_threshold, price_median=catalog.price_median)
    threshold, median = d.free_shipping_threshold, d.price_median

    if threshold is not None and median:
        if threshold == 0:
            d.shipping_threshold_to_median_price_ratio = 0.0
            d.shipping_ratio_interpretation = "Free shipping on every order (no minimum)."
        else:
            ratio = round(threshold / median, 2)
            items = max(1, math.ceil(ratio))
            d.shipping_threshold_to_median_price_ratio = ratio
            d.shipping_ratio_interpretation = (
                f"${threshold:,.2f} threshold ÷ ${median:,.2f} median price = {ratio}×: "
                f"{items} median-priced item{'s' if items > 1 else ''} to reach free shipping."
            )
        if catalog.price_basis and "low confidence" in catalog.price_basis:
            d.notes.append("Median price is computed from dollar amounts in page text.")
    elif threshold is None:
        d.notes.append("Free-shipping threshold not observed; shipping ratio not computed.")
    else:
        d.notes.append("Median price unknown; shipping ratio not computed.")

    new, prev = catalog.new_skus_last_90d, catalog.new_skus_prev_90d
    if new is not None and prev:
        d.sku_launch_velocity_ratio = round(new / prev, 2)
    elif new is not None and prev == 0:
        d.notes.append(f"{new} SKUs launched in the last 90 days vs 0 in the prior 90; ratio undefined.")

    d.attribution_stack = attribution_hints(storefront.vendors)
    if storefront.first_party_tracking.detected:
        d.attribution_stack.append("First-party tracking endpoint")
    return d


# --------------------------------------------------------------------------- #
# Progress summaries
# --------------------------------------------------------------------------- #
def _step_status(status: str) -> str:
    return "failed" if status == "unavailable" else "done"


def _catalog_summary(c: CatalogSignals) -> str:
    if not c.catalog_method:
        return "Catalog unavailable (see data gaps)"
    count = c.sku_count if c.sku_count is not None else c.sku_count_estimate
    price = f", median ${c.price_median:,.2f}" if c.price_median is not None else ""
    return f"{c.catalog_method}: {count if count is not None else '?'} SKUs{price}"


def _storefront_summary(s: StorefrontSignals) -> str:
    top = ", ".join(v.domain for v in s.vendors[:4])
    return f"{s.platform}; {s.vendors_total} vendors" + (f" ({top}, …)" if top else "")

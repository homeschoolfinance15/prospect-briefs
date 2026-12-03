"""Phase 1 orchestration: catalog -> storefront (with a sample product URL from the catalog).

Every collector is additionally wrapped in a timeout + try/except here, so one failure only ever
produces a data gap, never a crashed pipeline.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import math
import time
from typing import Any, Awaitable, Callable, TypeVar

from schemas import CatalogSignals, DerivedMetrics, RawSignals, StorefrontSignals

from .catalog import collect_catalog
from .common import normalize_domain, short_error
from .storefront import attribution_hints, collect_storefront

log = logging.getLogger(__name__)

# step, status ("running" | "done" | "failed"), human-readable message
ProgressFn = Callable[[str, str, str], Any]

STEP_TIMEOUTS_S = {"catalog": 200.0, "storefront": 150.0}

M = TypeVar("M")


async def collect_raw_signals(
    brand_name: str,
    domain: str,
    *,
    collection_mode: str = "local_full",
    progress: ProgressFn | None = None,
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

    raw = RawSignals(
        brand_name=brand,
        input_domain=host,
        resolved_domain=catalog.resolved_domain or storefront.final_domain or host,
        collection_mode=collection_mode,
        catalog=catalog,
        storefront=storefront,
        derived=compute_derived(catalog, storefront),
    )
    raw.data_gaps = [*catalog.data_gaps, *storefront.data_gaps]
    raw.durations_s = {
        "catalog": catalog.duration_s or 0.0,
        "storefront": storefront.duration_s or 0.0,
        "total": round(time.monotonic() - t0, 2),
    }
    return raw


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
            d.shipping_ratio_interpretation = (
                "Free shipping on all orders: every order, including single low-ticket items, absorbs fulfilment cost."
            )
        else:
            ratio = round(threshold / median, 2)
            d.shipping_threshold_to_median_price_ratio = ratio
            if ratio <= 1:
                d.shipping_ratio_interpretation = (
                    f"${threshold:,.2f} threshold <= ${median:,.2f} median price ({ratio}x): a single median item "
                    "ships free, so most orders carry the shipping subsidy."
                )
            elif ratio <= 2:
                d.shipping_ratio_interpretation = (
                    f"${threshold:,.2f} threshold = {ratio}x the ${median:,.2f} median price: about "
                    f"{math.ceil(ratio)} median-priced items needed; a mild 2-item basket lever."
                )
            else:
                d.shipping_ratio_interpretation = (
                    f"${threshold:,.2f} threshold = {ratio}x the ${median:,.2f} median price: an aggressive AOV "
                    "lever; most single-item orders pay shipping or need bundles to qualify."
                )
        if catalog.price_basis and "low confidence" in catalog.price_basis:
            d.notes.append("Median price comes from page-text regex (low confidence); treat the ratio as rough.")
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
        d.attribution_stack.append("First-party / server-side tracking endpoint")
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

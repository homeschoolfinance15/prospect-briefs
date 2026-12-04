"""Pydantic models for Phase 1 (collection) signals.

Every collector returns one of these models, never raises, and records any
missing or blocked source in its own ``data_gaps`` list. Fields that could not be
observed stay ``None`` / empty. Nothing is filled in with a guess.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel, Field

CollectorStatus = Literal["ok", "partial", "unavailable"]


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


# --------------------------------------------------------------------------- #
# Catalog
# --------------------------------------------------------------------------- #
class CategoryCount(BaseModel):
    name: str
    count: int


class CatalogSignals(BaseModel):
    status: CollectorStatus = "unavailable"
    catalog_method: str | None = Field(
        default=None,
        description="Which waterfall tier produced the data, e.g. 'Tier 1: Shopify products.json'.",
    )
    input_domain: str
    resolved_domain: str | None = None
    redirect_chain: list[str] = Field(default_factory=list)
    currency: str | None = None

    # Counts
    sku_count: int | None = Field(
        default=None, description="Tier 1: exact count of published products returned by products.json."
    )
    sku_count_estimate: int | None = Field(
        default=None, description="Tier 2: product-like URLs found in the sitemap (an estimate)."
    )
    sku_count_capped: bool = Field(
        default=False, description="True if pagination stopped before the end of the catalog."
    )
    variant_count: int | None = None
    shop_published_products_count: int | None = Field(
        default=None, description="From Shopify /meta.json when exposed."
    )

    # Pricing (store currency; $0 variants ignored)
    price_min: float | None = None
    price_median: float | None = None
    price_max: float | None = None
    price_basis: str | None = Field(
        default=None, description="What the price stats were computed over (variants, JSON-LD offers, page text)."
    )
    price_sample_size: int = 0
    pct_variants_on_sale: float | None = Field(
        default=None, description="Share of priced variants with compare_at_price > price (0-100)."
    )
    median_discount_pct: float | None = Field(
        default=None, description="Median markdown depth across on-sale variants (0-100)."
    )

    # Merchandising
    categories: list[CategoryCount] = Field(default_factory=list)
    subscription_signals: list[str] = Field(default_factory=list)
    bundle_or_multipack_count: int | None = None
    sample_product_urls: list[str] = Field(default_factory=list)
    sample_product_titles: list[str] = Field(default_factory=list)

    # SKU launch velocity (Tier 1 only, from product created_at)
    new_skus_last_90d: int | None = None
    new_skus_prev_90d: int | None = None
    newest_product_created_at: str | None = None
    oldest_product_created_at: str | None = None

    # Tier 2 / Tier 3 specifics
    sitemaps_fetched: list[str] = Field(default_factory=list)
    jsonld_products_parsed: int | None = None
    page_text_source_url: str | None = None
    page_text_excerpt: str | None = Field(default=None, description="Tier 3 visible text, <=3,000 chars.")

    notes: list[str] = Field(default_factory=list)
    data_gaps: list[str] = Field(default_factory=list)
    duration_s: float | None = None


# --------------------------------------------------------------------------- #
# Storefront
# --------------------------------------------------------------------------- #
class PixelPing(BaseModel):
    """One facebook.com/tr request, as sent (query string or POST body)."""

    page: str  # home | pdp
    pixel_id: str | None = None
    event: str | None = None
    event_id: str | None = None  # `eid` parameter
    agent: str | None = None  # `a` parameter


class MetaPixelAudit(BaseModel):
    pixel_ids_found: list[str] = Field(default_factory=list, description="Unique ids seen on facebook.com/tr pings.")
    pixel_ids_configured: list[str] = Field(
        default_factory=list, description="Ids seen in connect.facebook.net/signals/config/<id> loads."
    )
    pageview_fires_on_load: int = Field(default=0, description="PageView pings during the homepage visit.")
    pageview_by_pixel: dict[str, int] = Field(default_factory=dict)
    events_seen: dict[str, int] = Field(default_factory=dict, description="All `ev` values across visited pages.")
    total_pixel_pings: int = 0
    fbevents_script_loaded: bool = False
    pings: list[PixelPing] = Field(default_factory=list, description="Each facebook.com/tr request (first 40).")
    duplicate_warning: bool = Field(
        default=False, description="True when more than one pixel ID sent events or PageView fired more than once on load."
    )
    notes: list[str] = Field(default_factory=list)


class FirstPartyTracking(BaseModel):
    detected: bool = False
    subdomains: list[str] = Field(default_factory=list, description="First-party subdomains that look like tracking endpoints.")
    evidence: list[str] = Field(default_factory=list)
    custom_subdomains_seen: list[str] = Field(
        default_factory=list, description="Other non-standard first-party subdomains (not flagged)."
    )


class VendorHit(BaseModel):
    """One external vendor the storefront talked to (unclassified; the LLM names/categorizes it)."""

    domain: str = Field(
        description="Vendor key: registrable domain, a first-party subdomain (CNAME'd vendor), a cloud CDN host, "
        "or shopify-app-extension/<app-handle>."
    )
    kind: Literal["third_party", "first_party_subdomain", "cloud_cdn", "shopify_app_extension"] = "third_party"
    requests: int = 0
    resource_types: list[str] = Field(default_factory=list)
    pages: list[str] = Field(default_factory=list, description="Where it was seen: home, pdp.")
    hosts: list[str] = Field(default_factory=list)
    sample_urls: list[str] = Field(default_factory=list, description="host+path, query stripped.")


class AmazonSignals(BaseModel):
    """Amazon presence on the brand's own pages (amazon.com is not visited)."""

    ad_tags: list[str] = Field(default_factory=list, description="Requests to amazon-adsystem.com during the visit.")
    attribution_links: list[str] = Field(default_factory=list, description="Amazon links carrying Attribution parameters.")
    buy_with_prime: list[str] = Field(default_factory=list)
    store_links: list[str] = Field(default_factory=list)
    asins: list[str] = Field(default_factory=list)
    text_mentions: list[str] = Field(default_factory=list)
    where_to_buy: list[str] = Field(default_factory=list)
    signal_count: int = 0
    signals: list[str] = Field(default_factory=list, description="Names of the signal types found.")


class AdChannel(BaseModel):
    channel: str
    evidence: list[str] = Field(default_factory=list)


class StorefrontSignals(BaseModel):
    status: CollectorStatus = "unavailable"
    input_domain: str
    final_url: str | None = None
    final_domain: str | None = None
    http_status: int | None = None
    page_title: str | None = None

    platform: str = "Custom / Unknown"
    platform_evidence: list[str] = Field(default_factory=list)

    vendors: list[VendorHit] = Field(
        default_factory=list, description="Every external vendor observed, most requests first (unclassified)."
    )
    vendors_total: int = 0
    google_tag_ids: list[str] = Field(default_factory=list)
    first_party_tracking: FirstPartyTracking = Field(default_factory=FirstPartyTracking)
    meta_pixel_audit: MetaPixelAudit = Field(default_factory=MetaPixelAudit)
    observability_notes: list[str] = Field(default_factory=list)

    homepage_text: str | None = Field(default=None, description="Cleaned visible homepage text, <=2,500 chars.")
    free_shipping_threshold: float | None = Field(
        default=None, description="0.0 = free shipping on all orders; None = not observed."
    )
    free_shipping_evidence: str | None = None

    # Computed here, stored once at the top level of RawSignals.
    amazon: AmazonSignals = Field(default_factory=AmazonSignals, exclude=True)
    ad_channels: list[AdChannel] = Field(default_factory=list, exclude=True)

    pages_visited: list[str] = Field(default_factory=list)
    sample_product_url_used: str | None = None
    requests_captured: int = 0
    requests_after_funnel: int = 0

    data_gaps: list[str] = Field(default_factory=list)
    duration_s: float | None = None


# --------------------------------------------------------------------------- #
# Ad activity (public ad libraries; counts only, no spend)
# --------------------------------------------------------------------------- #
class MetaAd(BaseModel):
    library_id: str
    started_on: str | None = None  # ISO date
    days_running: int | None = None
    format: str | None = None  # Ad Library display_format: IMAGE, VIDEO, CAROUSEL, DCO, DPA, ...
    landing_domain: str | None = None
    landing_kind: Literal["brand", "amazon", "other", "none"] = "none"
    platforms: list[str] = Field(default_factory=list)
    versions: int | None = Field(default=None, description="Ad Library collation_count (ads sharing this creative).")
    text: str = ""


class MetaAdActivity(BaseModel):
    status: CollectorStatus = "unavailable"
    # no_ads_found: no page matching the brand was found (unknown, not zero); page_no_active_ads: the matched page
    # was loaded and had 0 active ads (a real zero).
    outcome: Literal[
        "page_found", "advertiser_cards_only", "no_ads_found", "page_no_active_ads", "blocked", "error", "not_run"
    ] = "not_run"
    redirected_from: str | None = Field(default=None, description="Input domain when it redirects to another site.")
    page_id: str | None = None
    page_name: str | None = None
    page_url: str | None = None
    page_match: str | None = Field(default=None, description="How the page was identified.")
    other_matching_pages: list[str] = Field(default_factory=list)
    searches: list[str] = Field(default_factory=list, description="Searches run to find the page, with result counts.")
    library_url: str | None = None
    active_ads_reported: int | None = Field(default=None, description="The Ad Library's own result count for the page.")
    active_ads_reported_text: str | None = None
    cards_parsed: int = 0
    new_last_30d: int | None = None
    median_days_running: float | None = None
    age_buckets: dict[str, int] = Field(default_factory=dict)
    formats: dict[str, int] = Field(default_factory=dict)
    platforms: dict[str, int] = Field(default_factory=dict)
    landing_split: dict[str, int] = Field(default_factory=dict, description="brand / amazon / other / none")
    landing_domains: dict[str, int] = Field(default_factory=dict)
    offers: dict[str, int] = Field(default_factory=dict, description="Ads whose copy contains each offer term.")
    longest_running: list[MetaAd] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
    data_gaps: list[str] = Field(default_factory=list)
    duration_s: float | None = None


class GoogleAdvertiser(BaseModel):
    name: str
    verified: bool | None = None
    ads_in_sample: int = 0


class GoogleAdActivity(BaseModel):
    status: CollectorStatus = "unavailable"
    url: str | None = None
    domain: str | None = None
    ad_count_text: str | None = Field(default=None, description='As shown, e.g. "~200 ads".')
    ad_count_min: int | None = None
    ad_count_max: int | None = None
    formats: dict[str, int | None] = Field(default_factory=dict, description="text / image / video counts.")
    platforms: dict[str, int | None] = Field(default_factory=dict, description="search / youtube / shopping counts.")
    approximate: list[str] = Field(
        default_factory=list, description="Format/platform keys whose count is the upper end of a range (shown as ~N)."
    )
    advertisers: list[GoogleAdvertiser] = Field(default_factory=list)
    sample_size: int = 0
    last_shown: str | None = Field(default=None, description="Most recent last-shown date among listed ads.")
    first_shown_in_sample: str | None = None
    notes: list[str] = Field(default_factory=list)
    data_gaps: list[str] = Field(default_factory=list)
    duration_s: float | None = None


class AdActivity(BaseModel):
    collected_at: str = Field(default_factory=utc_now_iso)
    country: str = "US"
    meta: MetaAdActivity = Field(default_factory=MetaAdActivity)
    google: GoogleAdActivity = Field(default_factory=GoogleAdActivity)
    data_gaps: list[str] = Field(default_factory=list)
    duration_s: float | None = None


# --------------------------------------------------------------------------- #
# Amazon search for the brand's own name (one logged-out search, page 1)
# --------------------------------------------------------------------------- #
class AmazonSlot(BaseModel):
    position: int = Field(description="Order on the page, 1 = first unit or result.")
    kind: Literal["product", "top_banner", "video", "carousel", "brand_unit"] = "product"
    asin: str | None = None
    title: str | None = None
    brand: str | None = Field(default=None, description="Brand as shown (card brand line, banner, title or byline).")
    brand_source: Literal["card", "title", "banner", "product_page", "none"] = "none"
    sponsored: bool = False
    organic_position: int | None = None
    classification: Literal["brand", "competitor", "unknown"] = "unknown"
    note: str | None = Field(default=None, description="Why a slot with a brand name is still unknown.")


class AmazonCompetitor(BaseModel):
    name: str
    slots: int


class AmazonSearch(BaseModel):
    status: CollectorStatus = "unavailable"
    # found: the brand appears in the results (or its Amazon brand was confirmed); not_found: the search loaded and
    # nothing on page 1 is the brand's; blocked: captcha / robot check / error page.
    outcome: Literal["found", "not_found", "blocked", "error", "not_run"] = "not_run"
    query: str | None = None
    search_url: str | None = None
    searched_at: str | None = None
    searched_at_et: str | None = Field(default=None, description='e.g. "Dec 4, 2026, 10:09 AM ET".')
    location: str | None = Field(default=None, description='The "Deliver to" location Amazon showed.')
    logged_out: bool = True

    amazon_brand: str | None = Field(default=None, description="The brand's name on Amazon, from a product page byline.")
    brand_confirmed: bool = False
    brand_match: str | None = Field(default=None, description="How the Amazon brand was identified, or why not.")
    matched_asin: str | None = None
    store_url: str | None = None

    slots: list[AmazonSlot] = Field(default_factory=list, description="Every result and sponsored unit, page order.")
    sponsored_total: int = 0
    sponsored_brand: int = 0
    sponsored_competitor: int = 0
    sponsored_unknown: int = 0
    competitors: list[AmazonCompetitor] = Field(default_factory=list)
    top_banner: Literal["brand", "competitor", "unknown", "none"] | None = None
    top_banner_brand: str | None = None
    organic_top10_brand: int | None = None
    organic_top10_total: int | None = None

    pages_loaded: int = 0
    product_pages_checked: list[str] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
    data_gaps: list[str] = Field(default_factory=list)
    duration_s: float | None = None


# --------------------------------------------------------------------------- #
# Derived + unified
# --------------------------------------------------------------------------- #
class DerivedMetrics(BaseModel):
    free_shipping_threshold: float | None = None
    price_median: float | None = None
    shipping_threshold_to_median_price_ratio: float | None = Field(
        default=None, description="free_shipping_threshold / price_median (units of median-priced items to qualify)."
    )
    shipping_ratio_interpretation: str | None = None
    sku_launch_velocity_ratio: float | None = Field(
        default=None, description="new_skus_last_90d / new_skus_prev_90d."
    )
    attribution_stack: list[str] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)


class RawSignals(BaseModel):
    collector: str = "browser-v1"
    brand_name: str
    input_domain: str
    resolved_domain: str | None = None
    collected_at: str = Field(default_factory=utc_now_iso)
    collection_mode: str = "local_full"

    catalog: CatalogSignals
    storefront: StorefrontSignals
    derived: DerivedMetrics = Field(default_factory=DerivedMetrics)
    amazon: AmazonSignals | None = None
    ad_channels: list[AdChannel] | None = None
    ad_activity: AdActivity | None = None
    amazon_search: AmazonSearch | None = None

    data_gaps: list[str] = Field(default_factory=list)
    durations_s: dict[str, float] = Field(default_factory=dict)

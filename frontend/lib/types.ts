// Mirrors backend/schemas.py (RawSignals) and backend/analyzer.py (FounderBrief).

export type CollectorStatus = "ok" | "partial" | "unavailable";

export interface CatalogSignals {
  status: CollectorStatus;
  catalog_method: string | null;
  input_domain: string;
  resolved_domain: string | null;
  redirect_chain: string[];
  currency: string | null;
  sku_count: number | null;
  sku_count_estimate: number | null;
  sku_count_capped: boolean;
  variant_count: number | null;
  shop_published_products_count: number | null;
  price_min: number | null;
  price_median: number | null;
  price_max: number | null;
  price_basis: string | null;
  price_sample_size: number;
  pct_variants_on_sale: number | null;
  median_discount_pct: number | null;
  categories: { name: string; count: number }[];
  subscription_signals: string[];
  bundle_or_multipack_count: number | null;
  sample_product_urls: string[];
  sample_product_titles: string[];
  new_skus_last_90d: number | null;
  new_skus_prev_90d: number | null;
  newest_product_created_at: string | null;
  oldest_product_created_at: string | null;
  page_text_excerpt: string | null;
  sitemaps_fetched?: string[];
  jsonld_products_parsed?: number | null;
  notes: string[];
  data_gaps: string[];
  duration_s: number | null;
}

export interface PixelPing {
  page: string;
  pixel_id: string | null;
  event: string | null;
  event_id: string | null;
  agent: string | null;
}

export interface MetaPixelAudit {
  pixel_ids_found: string[];
  pixel_ids_configured: string[];
  pageview_fires_on_load: number;
  pageview_by_pixel: Record<string, number>;
  events_seen: Record<string, number>;
  total_pixel_pings: number;
  fbevents_script_loaded: boolean;
  pings?: PixelPing[];
  /** http-v1: where each pixel ID is configured (theme code, Shopify pixel config, GTM GTM-XXXX). */
  config_locations?: Record<string, string[]>;
  duplicate_warning: boolean;
  notes: string[];
}

export interface VendorHit {
  domain: string;
  kind: "third_party" | "first_party_subdomain" | "cloud_cdn" | "shopify_app_extension";
  requests: number;
  resource_types: string[];
  pages: string[];
  hosts: string[];
  sample_urls: string[];
  /** http-v1: where the vendor was found: html, shopify_pixel_config, gtm. */
  sources?: string[];
}

export interface StorefrontSignals {
  status: CollectorStatus;
  input_domain: string;
  final_url: string | null;
  final_domain: string | null;
  http_status: number | null;
  page_title: string | null;
  platform: string;
  platform_evidence: string[];
  vendors?: VendorHit[];
  vendors_total?: number;
  /** Legacy (pre-vendor-list) records only. */
  known_martech?: string[];
  other_third_party_systems?: string[];
  google_tag_ids: string[];
  first_party_tracking: {
    detected: boolean;
    subdomains: string[];
    evidence: string[];
    custom_subdomains_seen: string[];
  };
  meta_pixel_audit: MetaPixelAudit;
  observability_notes: string[];
  homepage_text: string | null;
  free_shipping_threshold: number | null;
  free_shipping_evidence: string | null;
  pages_visited: string[];
  requests_captured: number;
  requests_after_funnel: number;
  data_gaps: string[];
  duration_s: number | null;
}

export interface DerivedMetrics {
  free_shipping_threshold: number | null;
  price_median: number | null;
  shipping_threshold_to_median_price_ratio: number | null;
  shipping_ratio_interpretation: string | null;
  sku_launch_velocity_ratio: number | null;
  attribution_stack: string[];
  notes: string[];
}

export interface TagSighting {
  platform: string; // meta, tiktok, snap, pinterest, reddit, x, linkedin, microsoft, google_ads, ga4, gtm, google_tag, amazon
  id: string;
  where: string[]; // "theme code", "Shopify pixel config", "GTM GTM-XXXX"
}

export interface ShopifyPixel {
  type: "APP" | "CUSTOM";
  id: string;
  api_client_id: string | null;
  name: string | null;
  config: Record<string, string>;
  ids: string[];
  urls: string[];
}

export interface ShopifyPixelsSignals {
  found: boolean;
  app_count: number;
  custom_count: number;
  custom_names: string[];
  pixels: ShopifyPixel[];
}

export interface GtmContainer {
  id: string;
  ok: boolean;
  error: string | null;
  tag_count: number;
  paused: number;
  listeners: number;
  tag_types: { fn: string; label: string; count: number }[];
  ids: { platform: string; id: string }[];
  vendor_hosts: string[];
}

export interface AmazonSignals {
  ad_tags: string[];
  attribution_links: string[];
  buy_with_prime: string[];
  store_links: string[];
  asins: string[];
  text_mentions: string[];
  where_to_buy: string[];
  signal_count: number;
  signals: string[]; // names of categories with findings
}

export interface AdChannel {
  channel: string;
  evidence: string[];
}

export interface RawSignals {
  /** "http-v1" for the Vercel HTTP scanner; absent for older headless-browser records. */
  collector?: string;
  tags?: TagSighting[];
  shopify_pixels?: ShopifyPixelsSignals;
  gtm?: { containers: GtmContainer[] };
  amazon?: AmazonSignals;
  ad_channels?: AdChannel[];
  brand_name: string;
  input_domain: string;
  resolved_domain: string | null;
  collected_at: string;
  collection_mode: string;
  catalog: CatalogSignals;
  storefront: StorefrontSignals;
  derived: DerivedMetrics;
  data_gaps: string[];
  durations_s: Record<string, number>;
}

export interface FounderBrief {
  executive_summary: string;
  laurence_fit_score: number;
  laurence_fit_rationale: string;
  martech_maturity_stage: string;
  discovered_tools_breakdown: { tool_or_domain: string; vendor?: string; category: string; significance: string }[];
  unit_economics_and_margin_signals: string[];
  back_of_envelope_pitch_math: { assumptions: string[]; estimated_opportunity_note: string };
  discovery_questions_for_founders: string[];
  likely_sales_objections: string[];
  where_this_brief_might_be_wrong: string[];
  _meta?: { model: string; provider_host: string; prompt_version: string; generated_at: string };
}

export interface BriefRecord {
  slug: string;
  brand_name: string;
  domain: string;
  raw_signals: RawSignals;
  brief_data: FounderBrief | Record<string, never>;
  collection_mode: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface BriefSummary {
  slug: string;
  brand_name: string;
  domain: string;
  collection_mode: string | null;
  created_at: string | null;
  updated_at: string | null;
  fit_score: number | null;
  maturity_stage: string | null;
  platform: string | null;
  sku_count: number | null;
  sku_count_estimate: number | null;
  catalog_method: string | null;
  vendor_count: number | null;
  attribution_stack: string[];
  ad_channels: string[];
  amazon_signal_count: number | null;
  collector: string | null;
  has_brief: boolean;
}

/** Vendor list with a fallback for records saved before the full vendor capture existed. */
export function vendorsOf(s: StorefrontSignals): VendorHit[] {
  if (Array.isArray(s.vendors)) return s.vendors;
  const legacy = [...(s.known_martech ?? []), ...(s.other_third_party_systems ?? [])];
  return legacy.map((d) => ({ domain: d, kind: "third_party", requests: 0, resource_types: [], pages: [], hosts: [], sample_urls: [] }));
}

export function hasBrief(b: BriefRecord["brief_data"]): b is FounderBrief {
  return !!b && typeof (b as FounderBrief).laurence_fit_score === "number";
}

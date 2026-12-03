import "server-only";

import OpenAI from "openai";
import type { FounderBrief, RawSignals } from "./types";

/**
 * Phase 2: turn collected signals into a FounderBrief with any OpenAI-compatible API (Gemini's by default).
 * The key comes from the request (pasted in the UI) or LLM_API_KEY; it's used for the call and never stored.
 */
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
const DEFAULT_MODELS: [string, string][] = [
  ["generativelanguage.googleapis.com", "gemini-2.5-flash"],
  ["api.groq.com", "llama-3.3-70b-versatile"],
  ["api.openai.com", "gpt-4o-mini"],
];
export const PROMPT_VERSION = "2026-12-http-v2";
const STAGES = ["Stage 1: Scrappy", "Stage 2: Scaling / Margin Pain", "Stage 3: Quant / Sophisticated"] as const;

export interface LlmOverride {
  api_key?: string | null;
  base_url?: string | null;
  model?: string | null;
}

export interface LlmConfig {
  apiKey: string;
  baseURL: string;
  model: string;
}

export class AnalysisError extends Error {}

function defaultModelFor(baseURL: string): string {
  return DEFAULT_MODELS.find(([host]) => baseURL.includes(host))?.[1] ?? DEFAULT_MODELS[0][1];
}

/** Request-supplied key wins (with its own base URL/model or Gemini defaults); else env; else null. */
export function resolveLlmConfig(o?: LlmOverride | null): LlmConfig | null {
  const key = (o?.api_key ?? "").trim();
  if (key) {
    const baseURL = (o?.base_url ?? "").trim() || GEMINI_BASE_URL;
    return { apiKey: key, baseURL, model: (o?.model ?? "").trim() || defaultModelFor(baseURL) };
  }
  const envKey = (process.env.LLM_API_KEY ?? "").trim();
  if (!envKey) return null;
  const baseURL = (o?.base_url ?? "").trim() || (process.env.LLM_BASE_URL ?? "").trim() || GEMINI_BASE_URL;
  return { apiKey: envKey, baseURL, model: (o?.model ?? "").trim() || (process.env.LLM_MODEL ?? "").trim() || defaultModelFor(baseURL) };
}

export function hostOfBase(baseURL: string): string {
  try {
    return new URL(baseURL).host;
  } catch {
    return baseURL;
  }
}

// --------------------------------------------------------------------------- //
// Prompt
// --------------------------------------------------------------------------- //
const SYSTEM_PROMPT = `You prepare pre-call prospect briefs for Laurence (YC W26).

Laurence: an AI ad-buying platform for e-commerce brands. It bids on expected profit per click (from product \
margin, conversion rate and CPC) instead of ROAS, and tracks profit and CAC across channels. Live on Amazon \
Sponsored Ads and Amazon DSP, Meta Ads in beta, Google Ads in development. Best-fit customers: CPG / D2C brands \
roughly $10M-$100M in revenue that sell on Amazon and their own store and buy paid media at scale.

Readers: Laurence's founders (an ex-Jump Trading quant researcher and an ex-Google/Facebook ML engineer). They want \
figures, mechanisms and falsifiable claims, not adjectives.

When collector is "http-v1", the signals come from a plain-HTTP scan: the brand's public catalog, the homepage and \
one product page HTML (no JavaScript executed), Shopify's pixel configuration, and decoded Google Tag Manager \
containers. Otherwise they come from a headless-browser visit (requests the storefront made) and may include \
ad_activity from public ad libraries. Nothing on amazon.com was checked.

Hard rules:
1. Use ONLY the JSON signals supplied. Never invent revenue, ad spend, CAC, ROAS, margins, headcount, funding, \
people or quotes. Unknown figures stay unknown; say so.
2. Start every list item with exactly one label: [Observed Fact] (present in the signals; cite the figure and its \
field, e.g. "catalog.price_median = 31.96 USD"), [Derived Math] (arithmetic on observed figures; show formula and \
inputs), or [Hypothesis] (an inference; say what would confirm or falsify it). In executive_summary and \
laurence_fit_rationale, label each sentence the same way.
3. No marketing language. Banned: leverage, unlock, synergy, game-changer, robust, cutting-edge, seamless, empower, \
holistic, supercharge, revolutionize, best-in-class, world-class. Short declarative sentences.
4. ad_channels lists platforms with tracking tags on the site. Write "tracking tags found for X"; never state that \
the brand advertises, buys media or spends on X except inside a [Hypothesis] item. The same goes for causes: an \
observation is an [Observed Fact]; any explanation of why is a [Hypothesis].
5. amazon lists Amazon signals found on the brand's own pages (ad tags, Buy with Prime, links, ASINs, text). \
Absence there does not mean the brand isn't on Amazon (amazon.com was not checked).
6. data_gaps are real uncertainty. A tool missing from the scan is "not observed", not "not used".
7. ad_activity (when present) holds counts from the Meta Ad Library and the Google Ads Transparency Center (US). \
They are counts, not spend: never turn them into budget, spend or revenue except as an explicit [Hypothesis] range \
with its formula. Counts, ages, formats, landing domains and offer terms are [Observed Fact] (cite the field, e.g. \
"ad_activity.meta.active_ads_reported = 144"); what they suggest about strategy, testing cadence, scale or channel \
mix is a [Hypothesis]. Stats over parsed ads cover meta.cards_parsed ads, not every active ad.

Field guidance:
- laurence_fit_score (integer 1-10): 9-10 = clear ICP: Amazon presence, several ad channels tagged, real catalog \
scale and visible discounting or shipping pressure; 6-8 = likely fit with open questions; 3-5 = weak or unclear \
(very small store, few ad tags, no Amazon signal); 1-2 = not a fit or the store is not operating.
- martech_maturity_stage, exactly one of: "Stage 1: Scrappy", "Stage 2: Scaling / Margin Pain", \
"Stage 3: Quant / Sophisticated". Judge from the vendor list, tags, GTM tag types and attribution tools.
- discovered_tools_breakdown: one entry for EVERY item in storefront.vendors, in the same order. tool_or_domain = \
the item's "domain" copied exactly. vendor = the company/product you identify from the domain and sample URL \
("Unknown" rather than guess). category is one of: Attribution / Measurement, Ad Pixel / Conversions API, \
Ad Network / Programmatic, Analytics / Session Replay, Tag Management / Server-side, Customer Data Platform, \
Email / SMS, Subscriptions, Reviews / UGC, Upsell / Cross-sell, A/B Testing / Pricing, Personalization / Search, \
Customer Support / Chat, Consent / Privacy, Affiliate / Influencer, Loyalty / Referral, Returns / Post-purchase, \
Payments / BNPL, Video / Media, Monitoring / Performance, Infrastructure / CDN, Unknown. significance: <= 15 words \
describing what the vendor's product does, with no claims about the brand; "Unidentified" when vendor is Unknown.
- When ad_activity is present use it: Meta active-ad count, share of ads linking to Amazon vs the brand's site, \
offer terms in ad copy, new ads in the last 30 days, Google formats and Shopping ads; compare with the site's ad \
tags (e.g. a Meta pixel with 0 active Meta ads).
- unit_economics_and_margin_signals: 4-7 items on price points, discount depth, shipping threshold vs median price, \
subscriptions/bundles, launch pace, Amazon signals and ad channels.
- back_of_envelope_pitch_math: labeled assumptions; any revenue or spend figure not in the signals must be an \
explicit [Hypothesis] range with a formula. estimated_opportunity_note states the formula and resulting range.
- discovery_questions_for_founders: exactly 3 questions for the brand's founder, each tied to an observed signal \
(at least one about Amazon if any Amazon signal exists).
- likely_sales_objections: 3-5, each with the signal that predicts it.
- where_this_brief_might_be_wrong: 3-6 specific failure modes of this brief's data or reasoning.

Return ONE JSON object and nothing else, with exactly these keys:
{
  "executive_summary": "string (4-6 labeled sentences)",
  "laurence_fit_score": 1,
  "laurence_fit_rationale": "string (labeled sentences)",
  "martech_maturity_stage": "Stage 2: Scaling / Margin Pain",
  "discovered_tools_breakdown": [{"tool_or_domain": "string", "vendor": "string", "category": "string", "significance": "string"}],
  "unit_economics_and_margin_signals": ["string"],
  "back_of_envelope_pitch_math": {"assumptions": ["string"], "estimated_opportunity_note": "string"},
  "discovery_questions_for_founders": ["string", "string", "string"],
  "likely_sales_objections": ["string"],
  "where_this_brief_might_be_wrong": ["string"]
}`;

/** Trim signals to what the model needs (keeps free-tier token budgets comfortable). */
export function compactSignals(raw: RawSignals): Record<string, unknown> {
  const c = raw.catalog;
  const s = raw.storefront;
  const px = s.meta_pixel_audit;
  return {
    brand_name: raw.brand_name,
    input_domain: raw.input_domain,
    resolved_domain: raw.resolved_domain,
    collected_at: raw.collected_at,
    collector: raw.collector ?? "headless-browser",
    catalog: {
      catalog_method: c.catalog_method,
      currency: c.currency,
      sku_count: c.sku_count,
      sku_count_estimate: c.sku_count_estimate,
      variant_count: c.variant_count,
      shop_published_products_count: c.shop_published_products_count,
      price_min: c.price_min,
      price_median: c.price_median,
      price_max: c.price_max,
      price_basis: c.price_basis,
      pct_variants_on_sale: c.pct_variants_on_sale,
      median_discount_pct: c.median_discount_pct,
      categories: c.categories.slice(0, 10).map((x) => `${x.name} (${x.count})`),
      subscription_signals: c.subscription_signals,
      bundle_or_multipack_count: c.bundle_or_multipack_count,
      new_skus_last_90d: c.new_skus_last_90d,
      new_skus_prev_90d: c.new_skus_prev_90d,
      sample_product_titles: c.sample_product_titles.slice(0, 8),
      notes: c.notes,
    },
    storefront: {
      http_status: s.http_status,
      page_title: s.page_title,
      platform: s.platform,
      free_shipping_threshold: s.free_shipping_threshold,
      free_shipping_evidence: s.free_shipping_evidence,
      first_party_tracking: s.first_party_tracking,
      google_tag_ids: s.google_tag_ids,
      meta_pixel: { ids: px.pixel_ids_found, config_locations: px.config_locations ?? null, pageview_fires_on_load: px.pageview_fires_on_load },
      vendors: (s.vendors ?? []).map((v) => ({
        domain: v.domain,
        refs: v.requests,
        found_in: (v.sources ?? ["browser"]).join(","),
        ...(v.kind !== "third_party" ? { kind: v.kind } : {}),
        sample: v.sample_urls[0]?.slice(0, 90),
      })),
      homepage_text: (s.homepage_text ?? "").slice(0, 1200) || null,
    },
    ad_channels: (raw.ad_channels ?? []).map((a) => ({ channel: a.channel, evidence: a.evidence.slice(0, 3) })),
    amazon: raw.amazon ?? null,
    tags: (raw.tags ?? []).map((t) => `${t.platform}:${t.id} (${t.where.join(", ")})`),
    shopify_pixels: raw.shopify_pixels
      ? { app_pixels: raw.shopify_pixels.app_count, custom_pixels: raw.shopify_pixels.custom_count, custom_pixel_names: raw.shopify_pixels.custom_names }
      : null,
    gtm: (raw.gtm?.containers ?? []).map((g) => ({
      id: g.id,
      decoded: g.ok,
      tag_types: g.tag_types.slice(0, 12).map((t) => `${t.label} × ${t.count}`),
      paused: g.paused,
    })),
    derived: raw.derived,
    ad_activity: compactAdActivity(raw),
    data_gaps: raw.data_gaps,
  };
}

function compactAdActivity(raw: RawSignals): Record<string, unknown> | null {
  const a = raw.ad_activity;
  if (!a) return null;
  const m = a.meta;
  const g = a.google;
  return {
    collected_at: a.collected_at,
    country: a.country,
    note: "Counts of ads in public ad libraries; no spend data is public for these ads.",
    meta: {
      status: m.status,
      outcome: m.outcome,
      page_name: m.page_name,
      page_match: m.page_match,
      active_ads_reported: m.active_ads_reported,
      cards_parsed: m.cards_parsed,
      new_last_30d_among_parsed: m.new_last_30d,
      median_days_running: m.median_days_running,
      age_buckets: m.age_buckets,
      formats: m.formats,
      landing_split: m.landing_split,
      landing_domains: m.landing_domains,
      offer_terms_in_copy: m.offers,
      longest_running: m.longest_running.slice(0, 3).map((x) => ({
        started_on: x.started_on,
        days: x.days_running,
        format: x.format,
        landing: x.landing_domain,
        text: x.text.slice(0, 160),
      })),
      data_gaps: m.data_gaps,
    },
    google: {
      status: g.status,
      domain: g.domain,
      ad_count_text: g.ad_count_text,
      ad_count_range: [g.ad_count_min, g.ad_count_max],
      formats: g.formats,
      platforms: g.platforms,
      advertisers: g.advertisers.slice(0, 4).map((x) => `${x.name}${x.verified ? " (verified)" : ""}: ${x.ads_in_sample} of first ${g.sample_size}`),
      last_shown: g.last_shown,
      data_gaps: g.data_gaps,
    },
  };
}

// --------------------------------------------------------------------------- //
// Validation
// --------------------------------------------------------------------------- //
function listify(v: unknown): string[] {
  if (typeof v === "string") return v.trim() ? [v] : [];
  if (Array.isArray(v)) return v.filter(Boolean).map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
  return [];
}

export function parseBrief(content: string): FounderBrief {
  let text = content.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in model output");
  let data = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  if (data.founder_brief && typeof data.founder_brief === "object") data = data.founder_brief as Record<string, unknown>;

  const missing = ["executive_summary", "laurence_fit_score", "laurence_fit_rationale", "martech_maturity_stage"].filter(
    (k) => data[k] === undefined || data[k] === null || data[k] === "",
  );
  if (missing.length) throw new Error(`missing required fields: ${missing.join(", ")}`);

  let score = data.laurence_fit_score;
  if (typeof score === "string") score = Number(score.match(/\d+/)?.[0]);
  if (typeof score !== "number" || !Number.isFinite(score)) throw new Error("laurence_fit_score is not a number");
  score = Math.min(10, Math.max(1, Math.round(score)));

  const stageRaw = String(data.martech_maturity_stage);
  const digit = stageRaw.match(/[123]/)?.[0];
  const low = stageRaw.toLowerCase();
  const stage = digit
    ? STAGES[Number(digit) - 1]
    : low.includes("scrappy")
      ? STAGES[0]
      : low.includes("margin") || low.includes("scaling")
        ? STAGES[1]
        : low.includes("quant") || low.includes("sophisticated")
          ? STAGES[2]
          : null;
  if (!stage) throw new Error(`martech_maturity_stage must be one of: ${STAGES.join(" | ")}`);

  const tools = (Array.isArray(data.discovered_tools_breakdown) ? data.discovered_tools_breakdown : [])
    .filter((t): t is Record<string, unknown> => !!t && typeof t === "object")
    .map((t) => ({
      tool_or_domain: String(t.tool_or_domain ?? t.tool ?? t.domain ?? t.name ?? ""),
      vendor: String(t.vendor ?? "Unknown"),
      category: String(t.category ?? "Unknown"),
      significance: String(t.significance ?? ""),
    }))
    .filter((t) => t.tool_or_domain);
  const pm = (data.back_of_envelope_pitch_math ?? {}) as Record<string, unknown>;
  return {
    executive_summary: String(data.executive_summary),
    laurence_fit_score: score as number,
    laurence_fit_rationale: String(data.laurence_fit_rationale),
    martech_maturity_stage: stage,
    discovered_tools_breakdown: tools,
    unit_economics_and_margin_signals: listify(data.unit_economics_and_margin_signals),
    back_of_envelope_pitch_math: {
      assumptions: listify(pm.assumptions),
      estimated_opportunity_note: typeof pm.estimated_opportunity_note === "string" ? pm.estimated_opportunity_note : "",
    },
    discovery_questions_for_founders: listify(data.discovery_questions_for_founders).slice(0, 3),
    likely_sales_objections: listify(data.likely_sales_objections),
    where_this_brief_might_be_wrong: listify(data.where_this_brief_might_be_wrong),
  };
}

// --------------------------------------------------------------------------- //
// Calls
// --------------------------------------------------------------------------- //
function apiMessage(e: unknown): string {
  const err = e as { error?: { message?: string }; message?: string };
  return (err?.error?.message ?? err?.message ?? String(e)).slice(0, 300);
}

function mapError(e: unknown, model: string): AnalysisError {
  if (e instanceof OpenAI.AuthenticationError) return new AnalysisError("The AI provider rejected the API key (401/403). Check the key in settings.");
  if (e instanceof OpenAI.PermissionDeniedError) return new AnalysisError(`AI provider permission denied: ${apiMessage(e)}`);
  if (e instanceof OpenAI.NotFoundError) return new AnalysisError(`Model "${model}" not found at this endpoint: ${apiMessage(e)}`);
  if (e instanceof OpenAI.RateLimitError) return new AnalysisError(`AI rate limit or free-tier quota reached (429): ${apiMessage(e)}`);
  if (e instanceof OpenAI.APIConnectionTimeoutError) return new AnalysisError("The AI request timed out.");
  if (e instanceof OpenAI.APIConnectionError) return new AnalysisError(`Could not reach the AI endpoint: ${apiMessage(e)}`);
  if (e instanceof OpenAI.APIError) return new AnalysisError(`AI provider error ${e.status ?? ""}: ${apiMessage(e)}`);
  if (e instanceof AnalysisError) return e;
  return new AnalysisError(`Unexpected AI error: ${apiMessage(e)}`);
}

type Msg = { role: "system" | "user" | "assistant"; content: string };

async function complete(client: OpenAI, model: string, messages: Msg[], timeoutMs: number): Promise<string> {
  const base = { model, messages, temperature: 0.2 };
  let resp;
  try {
    try {
      resp = await client.chat.completions.create({ ...base, response_format: { type: "json_object" } }, { timeout: timeoutMs });
    } catch (e) {
      // Some OpenAI-compatible providers/models reject response_format: retry with prompt-only JSON.
      if (!(e instanceof OpenAI.BadRequestError) || !/response_format|json/i.test(apiMessage(e))) throw e;
      resp = await client.chat.completions.create(base, { timeout: timeoutMs });
    }
  } catch (e) {
    throw mapError(e, model);
  }
  const choice = resp.choices?.[0];
  if (!choice) throw new AnalysisError("The AI returned no choices (possibly blocked by a safety filter).");
  const content = choice.message?.content ?? "";
  if (!content.trim()) throw new AnalysisError(`The AI returned an empty response (finish_reason=${choice.finish_reason}).`);
  return content;
}

/** Returns the brief plus _meta. Throws AnalysisError with a readable message. Fits a 60 s function budget. */
export async function generateBrief(raw: RawSignals, cfg: LlmConfig, budgetMs = 55_000): Promise<FounderBrief> {
  const started = Date.now();
  const client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, maxRetries: 1, timeout: budgetMs });
  const messages: Msg[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `Signals for ${raw.brand_name} (${raw.resolved_domain ?? raw.input_domain}):\n${JSON.stringify(compactSignals(raw))}` },
  ];
  const first = await complete(client, cfg.model, messages, budgetMs - 2000);
  let brief: FounderBrief;
  try {
    brief = parseBrief(first);
  } catch (e) {
    const left = budgetMs - (Date.now() - started);
    if (left < 15_000) throw new AnalysisError(`The AI returned an invalid brief and there was no time for a retry: ${apiMessage(e)}`);
    messages.push(
      { role: "assistant", content: first.slice(0, 12000) },
      { role: "user", content: `That output failed validation: ${apiMessage(e)}\nReturn the corrected, complete JSON object only.` },
    );
    const second = await complete(client, cfg.model, messages, left - 2000);
    try {
      brief = parseBrief(second);
    } catch (e2) {
      throw new AnalysisError(`The AI returned an invalid brief twice: ${apiMessage(e2)}`);
    }
  }
  brief._meta = {
    model: cfg.model,
    provider_host: hostOfBase(cfg.baseURL),
    prompt_version: PROMPT_VERSION,
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  return brief;
}

export async function listModels(cfg: LlmConfig): Promise<string[]> {
  const client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, maxRetries: 0, timeout: 15_000 });
  try {
    const page = await client.models.list();
    const ids = page.data.map((m) => m.id.replace(/^models\//, ""));
    const skip = /embedding|embed|imagen|veo|tts|aqa|whisper|dall-e|moderation|audio|image/i;
    return [...new Set(ids.filter((m) => !skip.test(m)))].sort();
  } catch (e) {
    throw mapError(e, cfg.model);
  }
}

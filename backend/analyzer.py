"""Phase 2: LLM synthesis of RawSignals into a FounderBrief.

Provider-agnostic: any OpenAI-compatible endpoint through the ``openai`` SDK (Gemini's OpenAI
endpoint by default, Groq, OpenAI...). The key comes from the request (entered in the web UI) or
from ``LLM_API_KEY`` in ``.env``. It is used for that call only and never stored or logged.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

from schemas import RawSignals

GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"
DEFAULT_MODELS = {
    "generativelanguage.googleapis.com": "gemini-2.5-flash",
    "api.groq.com": "llama-3.3-70b-versatile",
    "api.openai.com": "gpt-4o-mini",
}
PROMPT_VERSION = "2026-12-v5"

MaturityStage = Literal["Stage 1: Scrappy", "Stage 2: Scaling / Margin Pain", "Stage 3: Quant / Sophisticated"]
STAGES: tuple[str, ...] = ("Stage 1: Scrappy", "Stage 2: Scaling / Margin Pain", "Stage 3: Quant / Sophisticated")


# --------------------------------------------------------------------------- #
# Output model
# --------------------------------------------------------------------------- #
class DiscoveredTool(BaseModel):
    tool_or_domain: str  # the vendor's `domain` key, copied exactly (used to join back to the vendor list)
    vendor: str = "Unknown"
    category: str
    significance: str

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, v: Any) -> Any:
        if isinstance(v, dict) and "tool_or_domain" not in v:
            for alt in ("tool", "domain", "name", "vendor"):
                if alt in v:
                    v = {**v, "tool_or_domain": v[alt]}
                    break
        return v


class PitchMath(BaseModel):
    assumptions: list[str] = Field(default_factory=list)
    estimated_opportunity_note: str = ""


class FounderBrief(BaseModel):
    executive_summary: str
    martech_maturity_stage: MaturityStage
    discovered_tools_breakdown: list[DiscoveredTool] = Field(default_factory=list)
    unit_economics_and_margin_signals: list[str] = Field(default_factory=list)
    back_of_envelope_pitch_math: PitchMath = Field(default_factory=PitchMath)
    discovery_questions_for_founders: list[str] = Field(default_factory=list)
    likely_sales_objections: list[str] = Field(default_factory=list)
    where_this_brief_might_be_wrong: list[str] = Field(default_factory=list)

    @field_validator("martech_maturity_stage", mode="before")
    @classmethod
    def _stage(cls, v: Any) -> Any:
        if isinstance(v, str):
            m = re.search(r"[123]", v)
            if m:
                return STAGES[int(m.group()) - 1]
            low = v.lower()
            if "scrappy" in low:
                return STAGES[0]
            if "margin" in low or "scaling" in low:
                return STAGES[1]
            if "quant" in low or "sophisticated" in low:
                return STAGES[2]
        return v

    @field_validator(
        "unit_economics_and_margin_signals",
        "likely_sales_objections",
        "where_this_brief_might_be_wrong",
        "discovery_questions_for_founders",
        mode="before",
    )
    @classmethod
    def _listify(cls, v: Any) -> Any:
        if isinstance(v, str):
            return [v]
        if isinstance(v, list):
            return [x if isinstance(x, str) else json.dumps(x) for x in v if x]
        return v

    @field_validator("discovery_questions_for_founders")
    @classmethod
    def _three(cls, v: list[str]) -> list[str]:
        return v[:3]


# --------------------------------------------------------------------------- #
# LLM configuration
# --------------------------------------------------------------------------- #
class LLMConfig(BaseModel):
    api_key: str
    base_url: str = GEMINI_BASE_URL
    model: str = DEFAULT_MODELS["generativelanguage.googleapis.com"]

    @property
    def host(self) -> str:
        m = re.match(r"https?://([^/]+)", self.base_url)
        return m.group(1) if m else self.base_url


class LLMOverride(BaseModel):
    """What the web UI may send. Every field is optional; empty strings are ignored."""

    api_key: str | None = None
    base_url: str | None = None
    model: str | None = None


def default_model_for(base_url: str) -> str:
    for host, model in DEFAULT_MODELS.items():
        if host in base_url:
            return model
    return DEFAULT_MODELS["generativelanguage.googleapis.com"]


def resolve_llm_config(override: LLMOverride | None = None) -> LLMConfig | None:
    """Request-supplied key wins (with its own base URL/model or Gemini defaults); else .env; else None."""
    o = override or LLMOverride()
    key = (o.api_key or "").strip()
    if key:
        base_url = (o.base_url or "").strip() or GEMINI_BASE_URL
        model = (o.model or "").strip() or default_model_for(base_url)
        return LLMConfig(api_key=key, base_url=base_url, model=model)
    env_key = (os.getenv("LLM_API_KEY") or "").strip()
    if not env_key:
        return None
    base_url = (o.base_url or "").strip() or (os.getenv("LLM_BASE_URL") or "").strip() or GEMINI_BASE_URL
    model = (o.model or "").strip() or (os.getenv("LLM_MODEL") or "").strip() or default_model_for(base_url)
    return LLMConfig(api_key=env_key, base_url=base_url, model=model)


class AnalysisError(RuntimeError):
    """Readable failure surfaced to the UI (bad key, quota, unknown model, invalid JSON...)."""


# --------------------------------------------------------------------------- #
# Prompt
# --------------------------------------------------------------------------- #
SYSTEM_PROMPT = """You prepare pre-call prospect briefs on e-commerce brands.

Readers: a team that sells AI ad buying to e-commerce brands, bidding on expected profit per click (from \
product margin, conversion rate and CPC) instead of ROAS, across Amazon, Meta and Google. They want \
figures, mechanisms and falsifiable claims, not adjectives.

Hard rules:
1. Use ONLY the JSON signals supplied (storefront crawl, public catalog, public ad libraries). Never invent \
revenue, ad spend, CAC, ROAS, margins, headcount, funding, people or quotes. Unknown figures stay unknown; say so.
2. Start every list item with exactly one label: [Observed Fact] (present in the signals; cite the exact \
figure and its field, e.g. "catalog.price_median = 31.96 USD"), [Derived Math] (arithmetic on observed \
figures; show formula and inputs), or [Hypothesis] (an inference; say what would confirm or falsify it). \
In executive_summary, label each sentence the same way.
3. No marketing language. Banned: leverage, unlock, synergy, game-changer, robust, cutting-edge, seamless, \
empower, holistic, supercharge, revolutionize, best-in-class, world-class. Short declarative sentences.
4. data_gaps and observability notes are real uncertainty. A tool missing from a storefront crawl is \
"not observed", not "not used" (server-side, checkout and consent-gated tags are invisible).
5. storefront.vendors lists requests observed on the storefront. For ad platforms write "tracking tags \
found for X"; never state that the brand advertises, buys media or spends on X except inside a \
[Hypothesis] item. The same goes for causes: an observation (e.g. two PageView events with different \
event IDs) is an [Observed Fact]; any explanation of why is a [Hypothesis].
6. ad_channels lists ad platforms the storefront sent requests to (tags found). amazon lists Amazon signals on the \
brand's own pages (ad tags that loaded, Buy with Prime, links and ASINs, Amazon text). amazon.com was not visited, so \
no Amazon signal does not mean the brand isn't on Amazon.
7. ad_activity holds counts from the Meta Ad Library and the Google Ads Transparency Center (US, active or \
recently shown ads). They are counts, not spend: never convert them into budget, spend or revenue except \
as an explicit [Hypothesis] range with its formula. Counts, ages, formats, landing domains and offer terms \
are [Observed Fact] (cite the field, e.g. "ad_activity.meta.active_ads_reported = 144"). What they suggest \
about strategy, testing cadence, scale or channel mix is a [Hypothesis]. Stats over parsed ads cover \
meta.cards_parsed ads, not every active ad; say so when citing them.
8. amazon_search is one logged-out amazon.com search for the brand's own name (page 1, one moment, one \
location). Slot counts, competitor names, the top banner and organic positions are [Observed Fact] (cite the \
field, e.g. "amazon_search.sponsored_brand = 10 of sponsored_total = 24"). Slots classified "unknown" have \
no identifiable brand; never assign them. Sponsored slots rotate and no bids or spend are visible: why \
competitors bid on the name, or what it costs the brand, is a [Hypothesis]. outcome "blocked" or "not_found" \
is not a zero.

Field guidance:
- martech_maturity_stage, exactly one of: "Stage 1: Scrappy" (pixel-only, few tools, low ad volume); \
"Stage 2: Scaling / Margin Pain" (several ad platforms, subscriptions/bundles/discounting, shipping \
subsidy, pixel hygiene issues, at most one attribution tool); "Stage 3: Quant / Sophisticated" \
(server-side tracking, MTA/MMM such as Northbeam or Rockerbox, experimentation such as Intelligems, \
clean pixel). Judge the stack from storefront.vendors.
- discovered_tools_breakdown: one entry for EVERY item in storefront.vendors, in the same order (this \
is the only place vendors get identified, so do not skip any). tool_or_domain = the item's "domain" copied \
exactly. vendor = the company/product you identify from the domain, hosts and sample URLs (e.g. \
"Klaviyo", "Google Ads", "mParticle"); write "Unknown" rather than guess. kind "first_party_subdomain" \
means a vendor served from the brand's own subdomain (CNAME), so identify it from the sample path; \
"shopify_app_extension" items name the Shopify app in the domain. category is one of: Attribution / \
Measurement, Ad Pixel / Conversions API, Ad Network / Programmatic, Analytics / Session Replay, Tag \
Management / Server-side, Customer Data Platform, Email / SMS, Subscriptions, Reviews / UGC, Upsell / \
Cross-sell, A/B Testing / Pricing, Personalization / Search, Customer Support / Chat, Consent / Privacy, \
Affiliate / Influencer, Loyalty / Referral, Returns / Post-purchase, Payments / BNPL, Video / Media, \
Monitoring / Performance, Infrastructure / CDN, Unknown. significance: <= 15 words describing what the \
vendor's product does (e.g. "Email and SMS marketing platform"), with no claims about the brand; \
"Unidentified" when vendor is Unknown.
- back_of_envelope_pitch_math: assumptions are labeled; any revenue or spend figure not in the \
signals must be an explicit [Hypothesis] range with a formula. \
estimated_opportunity_note states the formula and the resulting range.
- Use ad_activity where it is present: Meta active-ad count, share of ads linking to Amazon vs the brand's \
site, offer terms in ad copy (discounting in ads is a margin signal), new ads in the last 30 days, Google \
ad formats and Shopping ads. Compare with the site's ad tags (e.g. a Meta pixel with 0 active Meta ads).
- Use amazon_search where it is present: how many sponsored slots on the brand's own name are its own vs \
competitors', who the competitors are, the top banner and organic share. Discovery questions may reference it.
- unit_economics_and_margin_signals: 4-7 items on price points, discount depth, shipping threshold vs \
median price, subscriptions/bundles, launch velocity, and what each implies for profit-per-order bidding.
- discovery_questions_for_founders: exactly 3 questions for the brand's founder, each tied to a specific \
observed signal.
- likely_sales_objections: 3-5, each with the signal that predicts it.
- where_this_brief_might_be_wrong: 3-6 specific failure modes of this brief's data or reasoning.

Return ONE JSON object and nothing else, with exactly these keys:
{
  "executive_summary": "string (4-6 labeled sentences)",
  "martech_maturity_stage": "Stage 2: Scaling / Margin Pain",
  "discovered_tools_breakdown": [{"tool_or_domain": "string", "vendor": "string", "category": "string", "significance": "string"}],
  "unit_economics_and_margin_signals": ["string"],
  "back_of_envelope_pitch_math": {"assumptions": ["string"], "estimated_opportunity_note": "string"},
  "discovery_questions_for_founders": ["string", "string", "string"],
  "likely_sales_objections": ["string"],
  "where_this_brief_might_be_wrong": ["string"]
}"""


def compact_signals(raw: RawSignals) -> dict[str, Any]:
    """Trim RawSignals to what the model needs (keeps free-tier token budgets comfortable)."""
    c, s = raw.catalog, raw.storefront
    px = s.meta_pixel_audit
    return {
        "brand_name": raw.brand_name,
        "input_domain": raw.input_domain,
        "resolved_domain": raw.resolved_domain,
        "collected_at": raw.collected_at,
        "catalog": {
            "status": c.status,
            "catalog_method": c.catalog_method,
            "redirect_chain": c.redirect_chain,
            "currency": c.currency,
            "sku_count": c.sku_count,
            "sku_count_estimate": c.sku_count_estimate,
            "sku_count_capped": c.sku_count_capped,
            "variant_count": c.variant_count,
            "shop_published_products_count": c.shop_published_products_count,
            "price_min": c.price_min,
            "price_median": c.price_median,
            "price_max": c.price_max,
            "price_basis": c.price_basis,
            "price_sample_size": c.price_sample_size,
            "pct_variants_on_sale": c.pct_variants_on_sale,
            "median_discount_pct": c.median_discount_pct,
            "categories": [f"{x.name} ({x.count})" for x in c.categories[:10]],
            "subscription_signals": c.subscription_signals,
            "bundle_or_multipack_count": c.bundle_or_multipack_count,
            "new_skus_last_90d": c.new_skus_last_90d,
            "new_skus_prev_90d": c.new_skus_prev_90d,
            "newest_product_created_at": c.newest_product_created_at,
            "oldest_product_created_at": c.oldest_product_created_at,
            "sample_product_titles": c.sample_product_titles[:8],
            "page_text_excerpt": (c.page_text_excerpt or "")[:1500] or None,
            "notes": c.notes,
        },
        "storefront": {
            "status": s.status,
            "http_status": s.http_status,
            "page_title": s.page_title,
            "platform": s.platform,
            "platform_evidence": s.platform_evidence[:5],
            "vendors_total": s.vendors_total,
            "vendors": [_compact_vendor(v) for v in s.vendors],
            "attribution_tools_recognized": raw.derived.attribution_stack,
            "google_tag_ids": s.google_tag_ids,
            "first_party_tracking": s.first_party_tracking.model_dump(),
            "meta_pixel_audit": {
                "pixel_ids_found": px.pixel_ids_found,
                "pixel_ids_configured": px.pixel_ids_configured,
                "pageview_fires_on_load": px.pageview_fires_on_load,
                "pings": [p.model_dump() for p in px.pings[:12]],
                "events_seen": px.events_seen,
                "duplicate_warning": px.duplicate_warning,
                "notes": px.notes,
            },
            "observability_notes": s.observability_notes,
            "free_shipping_threshold": s.free_shipping_threshold,
            "free_shipping_evidence": s.free_shipping_evidence,
            "homepage_text": (s.homepage_text or "")[:1500] or None,
        },
        "derived": raw.derived.model_dump(),
        "ad_channels": [{"channel": c.channel, "evidence": c.evidence[:3]} for c in raw.ad_channels or []],
        "amazon": raw.amazon.model_dump() if raw.amazon else None,
        "ad_activity": compact_ad_activity(raw),
        "amazon_search": compact_amazon_search(raw),
        "data_gaps": raw.data_gaps,
    }


def compact_amazon_search(raw: RawSignals) -> dict[str, Any] | None:
    z = raw.amazon_search
    if z is None:
        return None
    out: dict[str, Any] = {"outcome": z.outcome, "query": z.query, "searched_at": z.searched_at, "logged_out": z.logged_out}
    if z.outcome not in ("found", "not_found"):
        out["data_gaps"] = z.data_gaps
        return out
    out.update(
        amazon_brand=z.amazon_brand,
        brand_confirmed=z.brand_confirmed,
        brand_match=z.brand_match,
        sponsored_total=z.sponsored_total,
        sponsored_brand=z.sponsored_brand,
        sponsored_competitor=z.sponsored_competitor,
        sponsored_unknown=z.sponsored_unknown,
        competitors=[c.model_dump() for c in z.competitors],
        top_banner=z.top_banner,
        top_banner_brand=z.top_banner_brand,
        organic_top10_brand=z.organic_top10_brand,
        organic_top10_total=z.organic_top10_total,
        sponsored_slots=[
            {"position": s.position, "kind": s.kind, "brand": s.brand, "classification": s.classification, "title": (s.title or "")[:80]}
            for s in z.slots if s.sponsored
        ][:30],
        notes=z.notes,
    )
    return out


def compact_ad_activity(raw: RawSignals) -> dict[str, Any] | None:
    a = raw.ad_activity
    if a is None:
        return None
    m, g = a.meta, a.google
    return {
        "collected_at": a.collected_at,
        "country": a.country,
        "note": "Counts of ads in public ad libraries; no spend data is public for these ads.",
        "meta": {
            "status": m.status,
            "outcome": m.outcome,
            "page_name": m.page_name,
            "page_match": m.page_match,
            "active_ads_reported": m.active_ads_reported,
            "cards_parsed": m.cards_parsed,
            "new_last_30d_among_parsed": m.new_last_30d,
            "median_days_running": m.median_days_running,
            "age_buckets": m.age_buckets,
            "formats": m.formats,
            "landing_split": m.landing_split,
            "landing_domains": m.landing_domains,
            "offer_terms_in_copy": m.offers,
            "longest_running": [
                {"started_on": x.started_on, "days": x.days_running, "format": x.format, "landing": x.landing_domain, "text": x.text[:160]}
                for x in m.longest_running[:3]
            ],
            "data_gaps": m.data_gaps,
        },
        "google": {
            "status": g.status,
            "domain": g.domain,
            "ad_count_text": g.ad_count_text,
            "ad_count_range": [g.ad_count_min, g.ad_count_max],
            "formats": g.formats,
            "platforms": g.platforms,
            "advertisers": [f"{x.name}{' (verified)' if x.verified else ''}: {x.ads_in_sample} of first {g.sample_size}" for x in g.advertisers[:4]],
            "last_shown": g.last_shown,
            "data_gaps": g.data_gaps,
        },
    }


def _compact_vendor(v) -> dict[str, Any]:
    """Keep the prompt small for free-tier token limits: kind only when not third_party, one sample URL."""
    out: dict[str, Any] = {"domain": v.domain, "requests": v.requests, "types": ",".join(v.resource_types)}
    if v.kind != "third_party":
        out["kind"] = v.kind
    if v.sample_urls:
        out["sample"] = v.sample_urls[0][:90]
    return out


# --------------------------------------------------------------------------- #
# Generation
# --------------------------------------------------------------------------- #
async def generate_brief(raw: RawSignals, cfg: LLMConfig) -> dict[str, Any]:
    """Return ``FounderBrief`` fields plus ``_meta``. Raises ``AnalysisError`` with a readable message."""
    from openai import AsyncOpenAI

    client = AsyncOpenAI(api_key=cfg.api_key, base_url=cfg.base_url, timeout=180.0, max_retries=2)
    signals = json.dumps(compact_signals(raw), ensure_ascii=False, default=str)
    messages: list[dict[str, str]] = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {
            "role": "user",
            "content": f"RawSignals for {raw.brand_name} ({raw.resolved_domain or raw.input_domain}):\n{signals}",
        },
    ]
    try:
        content = await _complete(client, cfg.model, messages)
        try:
            brief = parse_brief(content)
        except (ValueError, ValidationError) as exc:
            # One repair round: show the model its own output and the validation error.
            messages += [
                {"role": "assistant", "content": content[:12000]},
                {
                    "role": "user",
                    "content": f"That output failed validation: {str(exc)[:1500]}\n"
                    "Return the corrected, complete JSON object only.",
                },
            ]
            content = await _complete(client, cfg.model, messages)
            try:
                brief = parse_brief(content)
            except (ValueError, ValidationError) as exc2:
                raise AnalysisError(f"Model returned invalid brief JSON twice: {str(exc2)[:300]}") from exc2
    finally:
        await client.close()

    data = brief.model_dump()
    data["_meta"] = {
        "model": cfg.model,
        "provider_host": cfg.host,
        "prompt_version": PROMPT_VERSION,
        "generated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
    }
    return data


async def _complete(client, model: str, messages: list[dict[str, str]]) -> str:
    import openai

    kwargs: dict[str, Any] = {"model": model, "messages": messages, "temperature": 0.2}
    try:
        try:
            resp = await client.chat.completions.create(**kwargs, response_format={"type": "json_object"})
        except openai.BadRequestError as exc:
            # Some OpenAI-compatible providers/models reject response_format: retry with prompt-only JSON.
            if "response_format" not in str(exc) and "json" not in str(exc).lower():
                raise
            resp = await client.chat.completions.create(**kwargs)
    except openai.AuthenticationError as exc:
        raise AnalysisError("LLM rejected the API key (401/403). Check the key in Settings.") from exc
    except openai.PermissionDeniedError as exc:
        raise AnalysisError(f"LLM permission denied: {_api_msg(exc)}") from exc
    except openai.NotFoundError as exc:
        raise AnalysisError(f"Model '{model}' not found at this endpoint: {_api_msg(exc)}") from exc
    except openai.RateLimitError as exc:
        raise AnalysisError(f"LLM rate limit or free-tier quota hit (429): {_api_msg(exc)}") from exc
    except openai.APITimeoutError as exc:
        raise AnalysisError("LLM request timed out.") from exc
    except openai.APIConnectionError as exc:
        raise AnalysisError(f"Could not reach the LLM endpoint: {exc}") from exc
    except openai.APIStatusError as exc:
        raise AnalysisError(f"LLM error {exc.status_code}: {_api_msg(exc)}") from exc

    if not resp.choices:
        raise AnalysisError("LLM returned no choices (possibly blocked by a safety filter).")
    content = resp.choices[0].message.content or ""
    if not content.strip():
        reason = resp.choices[0].finish_reason
        raise AnalysisError(f"LLM returned an empty response (finish_reason={reason}).")
    return content


def _api_msg(exc: Exception) -> str:
    body = getattr(exc, "body", None)
    if isinstance(body, dict):
        err = body.get("error", body)
        if isinstance(err, dict) and err.get("message"):
            return str(err["message"])[:300]
    if isinstance(body, list) and body and isinstance(body[0], dict):
        err = body[0].get("error", {})
        if isinstance(err, dict) and err.get("message"):
            return str(err["message"])[:300]
    return str(exc)[:300]


def parse_brief(content: str) -> FounderBrief:
    text = content.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
    if fence:
        text = fence.group(1).strip()
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end <= start:
        raise ValueError("no JSON object in model output")
    data = json.loads(text[start : end + 1])
    if isinstance(data, dict) and "founder_brief" in data and isinstance(data["founder_brief"], dict):
        data = data["founder_brief"]
    return FounderBrief.model_validate(data)


async def list_models(cfg: LLMConfig) -> list[str]:
    """Validate a key and list chat-capable model ids for the settings panel."""
    import openai
    from openai import AsyncOpenAI

    client = AsyncOpenAI(api_key=cfg.api_key, base_url=cfg.base_url, timeout=20.0, max_retries=0)
    try:
        page = await client.models.list()
        ids = [m.id.removeprefix("models/") for m in page.data]
    except openai.AuthenticationError as exc:
        raise AnalysisError("API key rejected (401/403).") from exc
    except openai.APIConnectionError as exc:
        raise AnalysisError(f"Could not reach {cfg.base_url}: {exc}") from exc
    except openai.APIStatusError as exc:
        raise AnalysisError(f"Endpoint error {exc.status_code}: {_api_msg(exc)}") from exc
    finally:
        await client.close()
    skip = ("embedding", "embed", "imagen", "veo", "tts", "aqa", "whisper", "dall-e", "moderation", "audio", "image")
    return sorted({m for m in ids if not any(k in m.lower() for k in skip)})

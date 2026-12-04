"""Shared orchestration used by the API (main.py) and the CLI (run_local.py):
Phase 1 collection -> optional Phase 2 LLM brief -> save to MySQL / local JSON store."""

from __future__ import annotations

import asyncio
import inspect
import logging
import os
from typing import Any

from analyzer import AnalysisError, LLMOverride, generate_brief, resolve_llm_config
from collector import collect_raw_signals
from collector.common import normalize_domain, registrable_domain
from db import get_store, slugify
from schemas import RawSignals

log = logging.getLogger(__name__)

_generation_slots = asyncio.Semaphore(max(1, int(os.getenv("MAX_CONCURRENT_GENERATIONS", "1"))))


async def _emit(progress, step: str, status: str, message: str) -> None:
    if progress is None:
        return
    try:
        r = progress(step, status, message)
        if inspect.isawaitable(r):
            await r
    except Exception:
        pass


def choose_slug(brand_name: str, host: str) -> str:
    """Brand-based slug; regenerating the same brand+domain overwrites (upsert), a different domain
    with the same brand name gets its own slug."""
    base = slugify(brand_name) or slugify(registrable_domain(host))
    existing = get_store().get_brief(base)
    if existing and registrable_domain(existing.get("domain", "")) != registrable_domain(host):
        return slugify(f"{base}-{registrable_domain(host)}")
    return base


async def generate_and_save(
    brand_name: str,
    domain: str,
    *,
    collection_mode: str,
    llm: LLMOverride | None = None,
    run_analysis: bool = True,
    progress=None,
    ad_activity: bool | None = None,
    amazon_search: bool | None = None,
) -> dict[str, Any]:
    host = normalize_domain(domain)
    brand = brand_name.strip()
    store = get_store()

    if _generation_slots.locked():
        await _emit(progress, "queue", "running", "Waiting for a free collection slot…")
    async with _generation_slots:
        raw = await collect_raw_signals(
            brand, host, collection_mode=collection_mode, progress=progress, ad_activity=ad_activity,
            amazon_search=amazon_search,
        )
    brand = raw.brand_name

    brief_data: dict[str, Any] = {}
    analysis = await _maybe_analyze(raw, llm, run_analysis, progress)
    if analysis["status"] == "done":
        brief_data = analysis.pop("brief")

    await _emit(progress, "save", "running", f"Saving to {store.kind}")
    slug = await asyncio.to_thread(choose_slug, brand, host)
    record = await asyncio.to_thread(
        store.upsert_brief,
        {
            "slug": slug,
            "brand_name": brand,
            "domain": host,
            "raw_signals": raw.model_dump(mode="json"),
            "brief_data": brief_data,
            "collection_mode": collection_mode,
        },
    )
    await _emit(progress, "save", "done", f"Saved as /brief/{slug} ({store.kind})")
    return {"record": record, "analysis": analysis, "storage": store.kind}


async def analyze_existing(slug: str, llm: LLMOverride | None, progress=None) -> dict[str, Any]:
    store = get_store()
    record = await asyncio.to_thread(store.get_brief, slug)
    if not record:
        raise KeyError(slug)
    raw = RawSignals.model_validate(record["raw_signals"])
    analysis = await _maybe_analyze(raw, llm, True, progress)
    if analysis["status"] == "done":
        record = await asyncio.to_thread(store.update_brief_data, slug, analysis.pop("brief")) or record
    return {"record": record, "analysis": analysis, "storage": store.kind}


async def _maybe_analyze(raw: RawSignals, llm: LLMOverride | None, run_analysis: bool, progress) -> dict[str, Any]:
    if not run_analysis:
        await _emit(progress, "analysis", "skipped", "AI brief skipped; signals only")
        return {"status": "skipped", "error": None}
    cfg = resolve_llm_config(llm)
    if cfg is None:
        await _emit(progress, "analysis", "skipped", "No LLM key; saved raw signals. Add a key to generate the AI brief.")
        return {"status": "skipped_no_key", "error": None}
    await _emit(progress, "analysis", "running", f"Writing the founder brief with {cfg.model}")
    try:
        brief = await generate_brief(raw, cfg)
    except AnalysisError as exc:
        await _emit(progress, "analysis", "failed", str(exc))
        return {"status": "failed", "error": str(exc), "model": cfg.model}
    except Exception as exc:  # never lose collected signals because the LLM step broke
        log.exception("analysis crashed")
        msg = f"Unexpected analysis error: {type(exc).__name__}: {str(exc)[:200]}"
        await _emit(progress, "analysis", "failed", msg)
        return {"status": "failed", "error": msg, "model": cfg.model}
    await _emit(progress, "analysis", "done", f"Brief written ({brief.get('martech_maturity_stage')})")
    return {"status": "done", "error": None, "model": cfg.model, "brief": brief}

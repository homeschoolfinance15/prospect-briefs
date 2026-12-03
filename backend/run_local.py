"""Run the full pipeline locally and save the result to MySQL (MYSQL_URL) or the local JSON store.

    python run_local.py --brand "SPYLT" --domain "drinkspylt.com"
    python run_local.py --brand "Magic Spoon" --domain magicspoon.com --no-llm
    python run_local.py --analyze magic-spoon            # (re)write the AI brief for a saved record

The AI brief (Phase 2) runs only if an LLM key is available: --llm-key, or LLM_API_KEY in .env.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
from pathlib import Path

from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
load_dotenv(HERE / ".env")

from analyzer import LLMOverride  # noqa: E402
from db import get_store  # noqa: E402
from service import analyze_existing, generate_and_save  # noqa: E402


def progress(step: str, status: str, message: str) -> None:
    mark = {"running": "…", "done": "✓", "failed": "✗", "skipped": "–"}.get(status, "·")
    print(f"  {mark} {step:<10} {message}", flush=True)


async def main() -> int:
    ap = argparse.ArgumentParser(description="Laurence D2C Founder Briefing Agent: local run")
    ap.add_argument("--brand", help="Brand name, e.g. 'SPYLT'")
    ap.add_argument("--domain", help="Storefront domain, e.g. drinkspylt.com")
    ap.add_argument("--analyze", metavar="SLUG", help="Only (re)run the LLM brief for an existing record")
    ap.add_argument("--no-llm", action="store_true", help="Collect + save signals only")
    ap.add_argument("--llm-key", help="LLM API key for this run (default: LLM_API_KEY from .env)")
    ap.add_argument("--llm-base-url", help="OpenAI-compatible base URL (default: Gemini)")
    ap.add_argument("--llm-model", help="Model id (default: provider default)")
    ap.add_argument("--print-json", action="store_true", help="Print the saved record as JSON")
    args = ap.parse_args()

    llm = LLMOverride(api_key=args.llm_key, base_url=args.llm_base_url, model=args.llm_model)
    store = get_store()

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
        )

    record, analysis = result["record"], result["analysis"]
    raw = record.get("raw_signals") or {}
    brief = record.get("brief_data") or {}
    print()
    print(f"slug:      {record['slug']}  ({result['storage']})")
    print(f"domain:    {record['domain']} -> {raw.get('resolved_domain')}")
    print(f"timings:   {raw.get('durations_s')}")
    print(f"data gaps: {len(raw.get('data_gaps') or [])}")
    print(f"analysis:  {analysis['status']}" + (f" ({analysis['error']})" if analysis.get("error") else ""))
    if brief:
        print(f"fit:       {brief.get('laurence_fit_score')}/10, {brief.get('martech_maturity_stage')}")
        print(f"summary:   {brief.get('executive_summary', '')[:400]}")
    if args.print_json:
        print(json.dumps(record, indent=2, default=str))
    return 0 if analysis["status"] != "failed" else 2


if __name__ == "__main__":
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "WARNING"))
    sys.exit(asyncio.run(main()))

"""FastAPI backend for the Laurence D2C Founder Briefing Agent.

Run:  uvicorn main:app --host 0.0.0.0 --port 8000 --loop asyncio

Endpoints
  GET  /health
  GET  /api/briefs                    saved brief summaries
  GET  /api/briefs/{slug}             full record (raw_signals + brief_data)
  POST /api/briefs/generate           Phase 1 (+ Phase 2 if an LLM key is available), save, return
  POST /api/briefs/generate/stream    same, streamed as NDJSON progress events
  POST /api/briefs/{slug}/analyze     (re)run Phase 2 on stored signals with a supplied key
  DELETE /api/briefs/{slug}
  POST /api/llm/check                 validate a key and list models

LLM keys arrive per request (entered in the web UI) or from LLM_API_KEY; they are never stored.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent / ".env")

from fastapi import FastAPI, HTTPException  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import StreamingResponse  # noqa: E402
from pydantic import BaseModel, Field, field_validator  # noqa: E402

from analyzer import AnalysisError, LLMOverride, list_models, resolve_llm_config  # noqa: E402
from collector.common import normalize_domain  # noqa: E402
from db import get_store  # noqa: E402
from service import analyze_existing, generate_and_save  # noqa: E402

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("api")

COLLECTION_MODE = os.getenv("COLLECTION_MODE", "api_live")

app = FastAPI(title="Laurence D2C Founder Briefing Agent", version="1.0.0")

_origins = [o.strip() for o in os.getenv("CORS_ORIGINS", "*").split(",") if o.strip()]
# Private Network Access lets an HTTPS page (e.g. the Vercel frontend) call this backend on localhost/LAN.
_native_pna = "allow_private_network" in inspect.signature(CORSMiddleware.__init__).parameters
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins or ["*"],
    allow_origin_regex=os.getenv("CORS_ORIGIN_REGEX") or None,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    **({"allow_private_network": True} if _native_pna else {}),
)


_TOKEN = os.getenv("BACKEND_TOKEN", "").strip()


@app.middleware("http")
async def require_token(request, call_next):
    """When BACKEND_TOKEN is set (any public deployment), every call except /health must carry it in
    X-Backend-Token. The site's server adds it; browsers never see it."""
    if _TOKEN and request.url.path != "/health" and request.method != "OPTIONS":
        import hmac

        from fastapi.responses import JSONResponse

        if not hmac.compare_digest(request.headers.get("x-backend-token", ""), _TOKEN):
            return JSONResponse({"detail": "Missing or wrong X-Backend-Token."}, status_code=401)
    return await call_next(request)


if not _native_pna:  # older Starlette: add the PNA preflight header ourselves

    @app.middleware("http")
    async def allow_private_network(request, call_next):
        response = await call_next(request)
        if request.method == "OPTIONS" and request.headers.get("access-control-request-private-network"):
            response.headers["Access-Control-Allow-Private-Network"] = "true"
        return response


class GenerateRequest(BaseModel):
    brand_name: str = Field(default="", max_length=120)  # empty: taken from the site's title
    domain: str = Field(min_length=3, max_length=255)
    llm: LLMOverride | None = None
    run_analysis: bool = True
    ad_activity: bool | None = None  # default: COLLECT_AD_ACTIVITY (true)

    @field_validator("brand_name")
    @classmethod
    def _brand(cls, v: str) -> str:
        return (v or "").strip()

    @field_validator("domain")
    @classmethod
    def _domain(cls, v: str) -> str:
        return normalize_domain(v)  # ValueError -> 422


class AnalyzeRequest(BaseModel):
    llm: LLMOverride | None = None


class LLMCheckRequest(BaseModel):
    llm: LLMOverride | None = None


# --------------------------------------------------------------------------- #
# Read endpoints
# --------------------------------------------------------------------------- #
@app.get("/health")
async def health() -> dict[str, Any]:
    store = get_store()
    storage_ok = True
    try:
        await asyncio.to_thread(store.list_briefs, 1)
    except Exception as exc:
        storage_ok = False
        log.warning("storage health check failed: %s", exc)
    return {
        "status": "ok",
        "storage": store.kind,
        "storage_ok": storage_ok,
        "server_llm_configured": resolve_llm_config(None) is not None,
        "collection_mode": COLLECTION_MODE,
    }


@app.get("/api/briefs")
async def list_briefs(limit: int = 100) -> dict[str, Any]:
    store = get_store()
    try:
        briefs = await asyncio.to_thread(store.list_briefs, max(1, min(limit, 500)))
    except Exception as exc:
        raise HTTPException(503, f"Storage unavailable: {exc}") from exc
    return {"briefs": briefs, "storage": store.kind}


@app.get("/api/briefs/{slug}")
async def get_brief(slug: str) -> dict[str, Any]:
    record = await asyncio.to_thread(get_store().get_brief, slug)
    if not record:
        raise HTTPException(404, f"No brief named '{slug}'")
    return record


@app.delete("/api/briefs/{slug}")
async def delete_brief(slug: str) -> dict[str, Any]:
    deleted = await asyncio.to_thread(get_store().delete_brief, slug)
    if not deleted:
        raise HTTPException(404, f"No brief named '{slug}'")
    return {"deleted": slug}


# --------------------------------------------------------------------------- #
# Generation
# --------------------------------------------------------------------------- #
@app.post("/api/briefs/generate")
async def generate(req: GenerateRequest) -> dict[str, Any]:
    return await generate_and_save(
        req.brand_name,
        req.domain,
        collection_mode=COLLECTION_MODE,
        llm=req.llm,
        run_analysis=req.run_analysis,
        ad_activity=req.ad_activity,
    )


@app.post("/api/briefs/generate/stream")
async def generate_stream(req: GenerateRequest) -> StreamingResponse:
    """NDJSON: {"type":"step",...}* then {"type":"result",...} or {"type":"error",...}.
    The job keeps running (and saves) even if the client disconnects."""
    queue: asyncio.Queue = asyncio.Queue()

    async def progress(step: str, status: str, message: str) -> None:
        await queue.put({"type": "step", "step": step, "status": status, "message": message})

    async def worker() -> None:
        try:
            result = await generate_and_save(
                req.brand_name,
                req.domain,
                collection_mode=COLLECTION_MODE,
                llm=req.llm,
                run_analysis=req.run_analysis,
                progress=progress,
                ad_activity=req.ad_activity,
            )
            await queue.put({"type": "result", **result})
        except Exception as exc:
            log.exception("generation failed")
            await queue.put({"type": "error", "message": f"{type(exc).__name__}: {str(exc)[:300]}"})
        finally:
            await queue.put(None)

    task = asyncio.create_task(worker())
    app.state.background = getattr(app.state, "background", set())
    app.state.background.add(task)
    task.add_done_callback(app.state.background.discard)

    async def events():
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), timeout=15)
            except TimeoutError:
                yield json.dumps({"type": "ping"}) + "\n"  # keep proxies from closing an idle stream
                continue
            if item is None:
                break
            yield json.dumps(item, default=str) + "\n"

    return StreamingResponse(
        events(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/briefs/{slug}/analyze")
async def analyze(slug: str, req: AnalyzeRequest) -> dict[str, Any]:
    if resolve_llm_config(req.llm) is None:
        raise HTTPException(400, "No LLM API key supplied (add one in Settings) and none configured on the server.")
    try:
        result = await analyze_existing(slug, req.llm)
    except KeyError:
        raise HTTPException(404, f"No brief named '{slug}'") from None
    if result["analysis"]["status"] == "failed":
        raise HTTPException(502, result["analysis"]["error"])
    return result


@app.post("/api/llm/check")
async def llm_check(req: LLMCheckRequest) -> dict[str, Any]:
    cfg = resolve_llm_config(req.llm)
    if cfg is None:
        raise HTTPException(400, "No API key supplied.")
    try:
        models = await list_models(cfg)
    except AnalysisError as exc:
        return {"ok": False, "error": str(exc), "model": cfg.model, "models": []}
    return {
        "ok": True,
        "model": cfg.model,
        "model_available": cfg.model in models if models else None,
        "models": models[:80],
    }

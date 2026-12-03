"""Shared helpers for collectors: domain handling, HTTP client, headless browser."""

from __future__ import annotations

import asyncio
import base64
import logging
import os
import re
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import AsyncIterator
from urllib.parse import urlparse

import httpx

log = logging.getLogger(__name__)

DESKTOP_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

BROWSER_HEADERS = {
    "User-Agent": DESKTOP_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Upgrade-Insecure-Requests": "1",
}

JSON_HEADERS = {**BROWSER_HEADERS, "Accept": "application/json,text/plain;q=0.9,*/*;q=0.8"}

CHALLENGE_MARKERS = (
    "just a moment",
    "verifying your connection",
    "checking your browser",
    "attention required",
    "verify you are human",
    "pardon our interruption",
    "access denied",
    "cf-chl",
    "px-captcha",
)

# Pages a platform shows instead of a storefront (closed, paused, password-protected).
UNAVAILABLE_MARKERS = (
    "this store is unavailable",
    "store is unavailable",
    "opening soon",
    "this shop is unavailable",
)

_MULTI_PART_SUFFIXES = {
    "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz",
    "com.br", "com.mx", "co.jp", "co.in", "com.sg", "com.hk", "co.za", "com.tr",
    "com.cn", "co.kr", "com.ar", "com.co", "co.il",
}


def env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def normalize_domain(raw: str) -> str:
    """'https://www.Brand.com/shop?x=1' -> 'www.brand.com'."""
    raw = (raw or "").strip()
    if not raw:
        raise ValueError("domain is empty")
    if "://" not in raw:
        raw = "https://" + raw
    host = urlparse(raw).hostname or ""
    host = host.strip(".").lower()
    if not host or "." not in host:
        raise ValueError(f"not a valid domain: {raw!r}")
    return host


def registrable_domain(host: str) -> str:
    """Approximate eTLD+1 without a public-suffix download ('a.b.brand.co.uk' -> 'brand.co.uk')."""
    host = (host or "").lower().strip(".")
    parts = host.split(".")
    if len(parts) <= 2:
        return host
    if ".".join(parts[-2:]) in _MULTI_PART_SUFFIXES:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def strip_www(host: str) -> str:
    return host[4:] if host.startswith("www.") else host


def looks_like_challenge(text: str) -> bool:
    t = (text or "")[:20000].lower()
    return any(m in t for m in CHALLENGE_MARKERS)


def looks_unavailable(text: str) -> bool:
    t = (text or "")[:20000].lower()
    return any(m in t for m in UNAVAILABLE_MARKERS)


def clean_text(text: str) -> str:
    """Collapse whitespace, drop blank lines and repeated lines (marquee/announcement bars)."""
    seen: set[str] = set()
    out: list[str] = []
    for line in (text or "").splitlines():
        line = re.sub(r"\s+", " ", line).strip()
        if not line:
            continue
        key = line.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(line)
    return "\n".join(out)


def short_error(exc: BaseException) -> str:
    msg = str(exc).strip().splitlines()[0] if str(exc).strip() else ""
    name = type(exc).__name__
    return f"{name}: {msg[:160]}" if msg else name


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
def make_http_client(timeout_s: float = 15.0) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        headers=BROWSER_HEADERS,
        timeout=httpx.Timeout(timeout_s, connect=10.0),
        follow_redirects=True,
        http2=True,
    )


async def get_with_retry(
    client: httpx.AsyncClient, url: str, *, headers: dict | None = None, retries: int = 2, max_wait_s: float = 8.0
) -> httpx.Response:
    """GET with polite backoff on 429/503 (honours Retry-After up to ``max_wait_s``)."""
    attempt = 0
    while True:
        r = await client.get(url, headers=headers)
        if r.status_code not in (429, 503) or attempt >= retries:
            return r
        attempt += 1
        try:
            wait = float(r.headers.get("retry-after", ""))
        except ValueError:
            wait = 2.0 * attempt + 1.0
        await asyncio.sleep(min(max(wait, 1.0), max_wait_s))


@dataclass
class ResolvedTarget:
    input_domain: str
    final_domain: str
    final_url: str | None = None
    status_code: int | None = None
    redirect_chain: list[str] = field(default_factory=list)
    challenged: bool = False
    error: str | None = None


async def resolve_domain(client: httpx.AsyncClient, domain: str) -> ResolvedTarget:
    """Follow redirects from the homepage to find the domain that actually serves the store.

    Some redirects drop the path (e.g. old-brand.com/products.json -> new-brand.com/),
    so endpoint probes must target the final host, not the input one.
    """
    try:
        r = await client.get(f"https://{domain}/")
        chain = [str(h.url) for h in r.history] + [str(r.url)]
        return ResolvedTarget(
            input_domain=domain,
            final_domain=r.url.host or domain,
            final_url=str(r.url),
            status_code=r.status_code,
            redirect_chain=chain if len(chain) > 1 else [],
            challenged=r.status_code in (403, 429, 503) and looks_like_challenge(r.text),
        )
    except Exception as exc:  # network error, TLS, timeout
        return ResolvedTarget(input_domain=domain, final_domain=domain, error=short_error(exc))


# --------------------------------------------------------------------------- #
# Headless browser
# --------------------------------------------------------------------------- #
_STEALTH_INIT = "Object.defineProperty(navigator, 'webdriver', {get: () => undefined});"

# Low-memory profile (fits a 512 MB container). Heavy requests never download, but they still emit
# Playwright "request" events, so vendor capture and pixel pings are unaffected. Images are answered
# with a 1x1 GIF rather than aborted: widgets that swap in a fallback image on error (e.g. review
# carousels) would otherwise retry thousands of times.
BLOCKED_RESOURCE_TYPES = {"image", "media", "font"}
_TRANSPARENT_GIF = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
MAX_REQUESTS_PER_PAGE = int(os.getenv("MAX_REQUESTS_PER_PAGE", "2500"))
CHROMIUM_ARGS = [
    "--disable-blink-features=AutomationControlled",
    "--disable-dev-shm-usage",  # containers often ship a 64 MB /dev/shm, which crashes tabs
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-extensions",
    "--disable-background-networking",
    "--mute-audio",
    # Fewer processes: GPU and network service inside the browser process, no zygote (needs no-sandbox,
    # which Playwright already sets for headless Chromium).
    "--in-process-gpu",
    "--no-zygote",
    "--no-sandbox",
    "--enable-features=NetworkServiceInProcess2",
    # Site isolation starts a renderer per cross-site iframe (dozens on marketing-heavy stores) and
    # would override the renderer limit below.
    "--disable-features=IsolateOrigins,site-per-process",
    "--renderer-process-limit=1",
    # Smaller caches / discardable memory, and a leaner V8 (no optimizing JIT, capped heap).
    "--enable-low-end-device-mode",
    "--js-flags=--max-old-space-size=256 --lite-mode --max-semi-space-size=2",
]


class RequestBudget:
    """Per-page request cap so autoplay / ad-auction pages can't balloon memory.

    The route handler spends it; collectors call ``reset()`` before each new page and read ``capped``.
    """

    def __init__(self, cap: int = MAX_REQUESTS_PER_PAGE):
        self.cap = cap
        self.count = 0
        self.capped = False

    def reset(self) -> None:
        self.count = 0
        self.capped = False

    def spend(self) -> bool:
        self.count += 1
        if self.count > self.cap:
            self.capped = True
            return False
        return True


@asynccontextmanager
async def browser_context(budget: RequestBudget | None = None) -> AsyncIterator[tuple[object, object]]:
    """Yield ``(browser, context)`` for one low-memory headless Chromium session; always closed after.

    Configured through PLAYWRIGHT_HEADLESS / PLAYWRIGHT_CHANNEL / PLAYWRIGHT_EXECUTABLE_PATH, and
    BLOCK_HEAVY_RESOURCES (default true) / MAX_REQUESTS_PER_PAGE (default 2500).
    """
    from playwright.async_api import async_playwright

    budget = budget or RequestBudget()
    block_heavy = env_bool("BLOCK_HEAVY_RESOURCES", True)
    pw = await async_playwright().start()
    browser = None
    try:
        launch_kwargs: dict = {"headless": env_bool("PLAYWRIGHT_HEADLESS", True), "args": CHROMIUM_ARGS}
        if os.getenv("PLAYWRIGHT_CHANNEL"):
            launch_kwargs["channel"] = os.environ["PLAYWRIGHT_CHANNEL"]
        if os.getenv("PLAYWRIGHT_EXECUTABLE_PATH"):
            launch_kwargs["executable_path"] = os.environ["PLAYWRIGHT_EXECUTABLE_PATH"]
        browser = await pw.chromium.launch(**launch_kwargs)
        major = (browser.version or "131").split(".")[0]
        context = await browser.new_context(
            user_agent=(
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
                f"Chrome/{major}.0.0.0 Safari/537.36"
            ),
            viewport={"width": 1280, "height": 800},
            device_scale_factor=1,
            locale="en-US",
            timezone_id="America/New_York",
            extra_http_headers={"Accept-Language": "en-US,en;q=0.9"},
            service_workers="block",  # keep every request on the routed (observable, cappable) path
        )
        await context.add_init_script(_STEALTH_INIT)

        async def route_handler(route) -> None:
            try:
                req = route.request
                if not budget.spend() and not req.is_navigation_request():
                    await route.abort()
                elif block_heavy and req.resource_type == "image":
                    await route.fulfill(status=200, content_type="image/gif", body=_TRANSPARENT_GIF)
                elif block_heavy and req.resource_type in BLOCKED_RESOURCE_TYPES:
                    await route.abort()
                else:
                    await route.continue_()
            except Exception:
                pass  # page/context closing mid-request

        await context.route("**/*", route_handler)
        yield browser, context
    finally:
        if browser is not None:
            try:
                await browser.close()
            except Exception:
                pass
        try:
            await pw.stop()
        except Exception:
            pass


async def wait_out_challenge(page, max_wait_s: float = 12.0) -> bool:
    """Give an interstitial bot check time to clear. Returns True if the page is clear."""
    waited = 0.0
    while waited <= max_wait_s:
        try:
            title = await page.title()
        except Exception:
            title = ""
        if not looks_like_challenge(title):
            return True
        await page.wait_for_timeout(1500)
        waited += 1.5
    return False


async def safe_inner_text(page, selector: str = "body", timeout_ms: int = 5000) -> str:
    try:
        return await page.inner_text(selector, timeout=timeout_ms)
    except Exception:
        return ""


async def scroll_to_fraction(page, fraction: float, steps: int = 5, step_ms: int = 120) -> None:
    """Scroll in a few increments so IntersectionObserver-driven lazy loaders fire on the way down."""
    js = """
    ([f, steps]) => {
      const el = document.scrollingElement || document.documentElement || document.body;
      const h = (document.body || el).scrollHeight;
      const target = Math.floor(h * f);
      const start = window.scrollY;
      return {h, target, start, steps};
    }
    """
    try:
        info = await page.evaluate(js, [fraction, steps])
        start, target = info["start"], info["target"]
        for i in range(1, steps + 1):
            y = int(start + (target - start) * i / steps)
            await page.evaluate("(y) => window.scrollTo(0, y)", y)
            await page.wait_for_timeout(step_ms)
    except Exception:
        pass


def url_host(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").lower()
    except Exception:
        return ""

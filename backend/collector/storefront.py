"""Storefront collector: headless scroll simulation and a network request funnel.

Visits the homepage (plus one product page when available), records every network request,
then runs the funnel:

  Rule 1  First-party CNAME / server-side tracking (tracking-looking subdomains, /g/collect, gtm.js)
  Rule 2  Meta Pixel audit (pixel ids, PageView count on load, duplicate warning)
  Rule 3  Drop infrastructure noise (fonts, generic JS CDNs, captchas)
  Rule 4  Group requests into vendors: registrable domain, or the host for generic cloud CDNs, or the
          app handle for Shopify app extensions, or the subdomain for vendors CNAME'd behind the
          brand's own domain. Every request type counts (scripts, XHR, beacons, image pixels, iframes).
  Rule 5  Output the complete, unclassified vendor list. Naming/categorizing is left to the
          optional LLM step, so nothing is hidden behind a fixed dictionary or a cap.

``collect_storefront`` never raises. The funnel runs on whatever was captured even if
navigation failed part-way.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections import Counter
from dataclasses import dataclass
from urllib.parse import parse_qs, urlparse

from schemas import PixelPing, StorefrontSignals, VendorHit

from .signals import ad_channels, amazon_signals
from .common import (
    MAX_REQUESTS_PER_PAGE,
    RequestBudget,
    browser_context,
    clean_text,
    looks_unavailable,
    normalize_domain,
    registrable_domain,
    safe_inner_text,
    scroll_to_fraction,
    short_error,
    url_host,
    wait_out_challenge,
)

log = logging.getLogger(__name__)

HOMEPAGE_TEXT_LIMIT = 2500
VENDOR_CAP = 200  # safety valve only; real storefronts stay far below it

# Rule 1
STANDARD_SUBDOMAINS = {"www", "shop", "checkout", "account", "cdn", "images", "assets"}
TRACKING_SUB_PREFIXES = ("metrics", "sst", "sgtm", "track", "data", "analytics", "pixel", "events", "telemetry")
# Extension: random-label CNAMEs (e.g. `lhlsb.brand.com/sst-ev`) are caught by their path or by beacon POSTs.
TRACKING_PATH_RE = re.compile(r"/(?:sst|g/collect|collect|track|tr|events?|ev|pixel|beacon|hit)(?:[-_/.]|$)", re.I)
GOOGLE_COLLECT_HOSTS = (
    "google-analytics.com", "analytics.google.com", "googletagmanager.com", "doubleclick.net", "google.com",
)

# Rule 3
NOISE_HOSTS = (
    "fonts.googleapis.com", "fonts.gstatic.com", "use.typekit.net", "fontawesome.com", "cdn.jsdelivr.net",
    "unpkg.com", "cdnjs.cloudflare.com", "recaptcha.net", "hcaptcha.com", "w3.org",
)

# Rule 4: shared cloud hosts, where the registrable domain says nothing; group by full host instead.
CLOUD_CDN_HOSTS = (
    "cloudfront.net", "amazonaws.com", "storage.googleapis.com", "azureedge.net", "fastly.net",
    "akamaized.net", "workers.dev", "vercel.app", "netlify.app", "web.app", "firebaseapp.com", "herokuapp.com",
)

# The store platform's own plumbing: used for platform detection, not listed as vendors.
PLATFORM_CORE_HOSTS = (
    "cdn.shopify.com", "shopify.com", "shopifysvc.com", "shopifycloud.com", "shopifycdn.net", "shopifycdn.com",
    "myshopify.com", "shop.app", "bigcommerce.com",
)

# Not a classifier: only powers the derived "attribution stack" badge and the GTM observability note.
ATTRIBUTION_SIGNATURES: dict[str, tuple[str, ...]] = {
    "Triple Whale": ("triplewhale", "triple-whale", "triplepixel", "config-security.com"),
    "Northbeam": ("northbeam",),
    "Rockerbox": ("rockerbox",),
    "Elevar": ("getelevar", "elevar"),
}
ATTRIBUTION_TOOLS = set(ATTRIBUTION_SIGNATURES)


def attribution_hints(vendors) -> list[str]:
    """Attribution tools recognisable in the vendor list (by domain, host or sample URL)."""
    found = []
    for name, tokens in ATTRIBUTION_SIGNATURES.items():
        for v in vendors:
            blob = " ".join([v.domain, *v.hosts, *v.sample_urls]).lower()
            if any(t in blob for t in tokens):
                found.append(name)
                break
    return found


GOOGLE_TAG_ID_RE = re.compile(r"(?:^|[?&])(?:id|tid)=((?:GTM|G|AW|DC)-[A-Z0-9]+|UA-\d+-\d+)", re.I)

# Free shipping extraction
FREE_SHIP_RE = re.compile(r"free\s+(?:[a-z.]+\s+){0,2}?(?:shipping|delivery)|ships?\s+(?:for\s+)?free", re.I)
MONEY_RE = re.compile(r"(?:\$|usd\s?)\s?(\d{1,3}(?:,\d{3})+|\d{1,5})(?:\.(\d{1,2}))?\s?(k\b)?", re.I)
ALL_ORDERS_RE = re.compile(
    r"all\s+(?:u\.?s\.?\s+|domestic\s+)?orders|every\s+order|sitewide|site-wide|no\s+minimum|always\s+free|on\s+everything",
    re.I,
)

DOM_PROBE_JS = r"""
() => {
  const w = window;
  const full = (document.documentElement && document.documentElement.outerHTML) || '';
  const html = full.slice(0, 600000);
  const gen = document.querySelector('meta[name="generator"]');
  return {
    shopify: !!w.Shopify,
    shopify_shop: (w.Shopify && w.Shopify.shop) || null,
    shopify_theme: !!(w.Shopify && w.Shopify.theme),
    next: !!w.__NEXT_DATA__ || !!document.querySelector('script[src*="/_next/"]') || html.includes('self.__next_f'),
    woocommerce: !!w.wc_add_to_cart_params || !!w.woocommerce_params || html.includes('/plugins/woocommerce/'),
    wordpress: html.includes('/wp-content/'),
    bigcommerce: !!w.BCData || html.includes('cdn11.bigcommerce.com'),
    magento: !!document.querySelector('script[type="text/x-magento-init"]') || html.includes('Magento_'),
    generator: gen ? gen.getAttribute('content') : null,
    amazon_links: [...document.querySelectorAll('a[href]')].map(a => a.href)
      .filter(h => /^https?:\/\/([a-z0-9-]+\.)*(amazon\.[a-z.]{2,6}|amzn\.to|a\.co)\//i.test(h)).slice(0, 40),
    amazon_in_html: (full.match(/https?:(?:\\?\/){2}(?:[a-z0-9-]+\.)*(?:amazon\.[a-z.]{2,6}|amzn\.to)\\?\/[^"'\s<>]{0,200}/gi) || [])
      .map(u => u.replace(/\\\//g, '/').replace(/\\+$/, '')).slice(0, 40),
    bwp: /buy[-_ ]?with[-_ ]?prime|BuyWithPrime|bwp-widget/i.test(html),
    where_to_buy_text: /where to buy/i.test((document.body && document.body.innerText) || ''),
  };
}
"""


@dataclass
class CapturedRequest:
    url: str
    resource_type: str
    phase: str
    method: str
    post_data: str | None = None


@dataclass
class DocumentResponse:
    phase: str
    url: str
    status: int
    headers: dict[str, str]
    main_frame: bool


# --------------------------------------------------------------------------- #
# Public entry point
# --------------------------------------------------------------------------- #
async def collect_storefront(
    domain: str, sample_product_url: str | None = None, *, timeout_s: float = 90.0
) -> StorefrontSignals:
    t0 = time.monotonic()
    try:
        host = normalize_domain(domain)
    except ValueError as exc:
        sig = StorefrontSignals(input_domain=str(domain))
        sig.data_gaps.append(f"storefront: {exc}")
        return sig

    sig = StorefrontSignals(input_domain=host)
    captured: list[CapturedRequest] = []
    docs: list[DocumentResponse] = []
    state: dict = {"phase": "home", "home_text": "", "pdp_text": "", "dom": {}, "dom_pages": {}}

    try:
        await asyncio.wait_for(_browse(sig, host, sample_product_url, captured, docs, state), timeout=timeout_s)
    except TimeoutError:
        sig.data_gaps.append(
            f"storefront: browser session exceeded {timeout_s:.0f}s; analyzed the {len(captured)} requests captured so far"
        )
    except Exception as exc:
        log.exception("storefront browse failed")
        sig.data_gaps.append(f"storefront: browser session failed ({short_error(exc)})")

    try:
        _analyze(sig, host, list(captured), list(docs), state)
    except Exception as exc:
        log.exception("storefront analysis failed")
        sig.data_gaps.append(f"storefront: request analysis failed ({short_error(exc)})")

    sig.duration_s = round(time.monotonic() - t0, 2)
    return sig


# --------------------------------------------------------------------------- #
# Browser session
# --------------------------------------------------------------------------- #
async def _browse(
    sig: StorefrontSignals,
    host: str,
    sample_product_url: str | None,
    captured: list[CapturedRequest],
    docs: list[DocumentResponse],
    state: dict,
) -> None:
    budget = RequestBudget()
    async with browser_context(budget) as (_browser, ctx):
        page = await ctx.new_page()

        def on_request(req) -> None:
            try:
                if budget.capped:
                    return  # runaway page: stop recording (the route handler is aborting these anyway)
                post = None
                if req.method == "POST" and "facebook.com/tr" in req.url:
                    try:
                        post = req.post_data
                    except Exception:
                        post = None
                captured.append(CapturedRequest(req.url, req.resource_type, state["phase"], req.method, post))
            except Exception:
                pass

        def on_response(resp) -> None:
            try:
                if resp.request.resource_type != "document":
                    return
                try:
                    main = resp.frame == page.main_frame
                except Exception:
                    main = False
                docs.append(DocumentResponse(state["phase"], resp.url, resp.status, dict(resp.headers), main))
            except Exception:
                pass

        page.on("request", on_request)
        page.on("response", on_response)

        # 1) Homepage: load, settle, scroll to 60% (lazy widgets), then 90%.
        try:
            await page.goto(f"https://{host}/", wait_until="domcontentloaded", timeout=30000)
        except Exception as exc:
            sig.data_gaps.append(f"storefront: homepage navigation error ({short_error(exc)})")
        if not await wait_out_challenge(page):
            sig.data_gaps.append("storefront: bot-challenge page still shown after 12 s")
        await page.wait_for_timeout(2000)
        await scroll_to_fraction(page, 0.6)
        await page.wait_for_timeout(2500)
        await scroll_to_fraction(page, 0.9)
        await page.wait_for_timeout(1000)

        sig.final_url = page.url
        sig.final_domain = url_host(page.url) or None
        try:
            sig.page_title = (await page.title()) or None
        except Exception:
            sig.page_title = None
        sig.pages_visited.append(page.url)
        if budget.capped:
            sig.data_gaps.append(
                f"storefront: homepage passed {MAX_REQUESTS_PER_PAGE:,} requests; later requests were not loaded or recorded"
            )
        state["home_text"] = clean_text(await safe_inner_text(page))
        state["dom"] = await _probe_dom(page)
        state["dom_pages"]["home"] = dict(state["dom"])

        # 2) Product page: catches PDP-only tools (subscriptions, price tests, reviews).
        if not sample_product_url:
            sig.data_gaps.append(
                "storefront: no sample product URL; product page not visited"
            )
            return
        state["phase"] = "pdp"
        budget.reset()
        try:
            resp = await page.goto(sample_product_url, wait_until="domcontentloaded", timeout=30000)
            await wait_out_challenge(page, max_wait_s=6)
            await page.wait_for_timeout(1500)
            await scroll_to_fraction(page, 0.5)
            await page.wait_for_timeout(2500)
            sig.sample_product_url_used = sample_product_url
            sig.pages_visited.append(page.url)
            if resp and resp.status >= 400:
                sig.data_gaps.append(f"storefront: sample product page returned HTTP {resp.status}")
            if budget.capped:
                sig.data_gaps.append(
                    f"storefront: product page passed {MAX_REQUESTS_PER_PAGE:,} requests; later requests were not recorded"
                )
            state["pdp_text"] = clean_text(await safe_inner_text(page))
            pdp_dom = await _probe_dom(page)
            state["dom_pages"]["pdp"] = pdp_dom
            for k, v in pdp_dom.items():
                if v and not state["dom"].get(k):
                    state["dom"][k] = v
        except Exception as exc:
            sig.data_gaps.append(f"storefront: sample product page failed ({short_error(exc)})")


async def _probe_dom(page) -> dict:
    try:
        return await page.evaluate(DOM_PROBE_JS) or {}
    except Exception:
        return {}


# --------------------------------------------------------------------------- #
# Analysis (pure functions over captured data)
# --------------------------------------------------------------------------- #
def _analyze(
    sig: StorefrontSignals,
    host: str,
    captured: list[CapturedRequest],
    docs: list[DocumentResponse],
    state: dict,
) -> None:
    first_party_roots = {registrable_domain(host)}
    if sig.final_domain:
        first_party_roots.add(registrable_domain(sig.final_domain))

    home_docs = [d for d in docs if d.main_frame and d.phase == "home"]
    if home_docs:
        sig.http_status = home_docs[-1].status

    sig.requests_captured = len(captured)
    flags = _apply_funnel(sig, captured, first_party_roots)
    _detect_platform(sig, docs, captured, state.get("dom") or {}, first_party_roots)

    home_text = state.get("home_text") or ""
    sig.homepage_text = home_text[:HOMEPAGE_TEXT_LIMIT] or None
    threshold, evidence = extract_free_shipping(home_text)
    source = "homepage"
    if threshold is None and state.get("pdp_text"):
        pdp_threshold, pdp_evidence = extract_free_shipping(state["pdp_text"])
        if pdp_threshold is not None or (pdp_evidence and not evidence):
            threshold, evidence, source = pdp_threshold, pdp_evidence, "product page"
    sig.free_shipping_threshold = threshold
    sig.free_shipping_evidence = f"[{source}] {evidence}" if evidence else None
    if threshold is None:
        sig.data_gaps.append(
            "storefront: no parseable free-shipping threshold on homepage/PDP"
            + (" (free shipping mentioned without an amount)" if evidence else "")
        )

    unavailable = looks_unavailable(f"{sig.page_title or ''}\n{home_text[:1500]}")
    if unavailable:
        sig.data_gaps.append(
            f"storefront: page title is '{sig.page_title}' (HTTP {sig.http_status})"
        )
    if not home_text:
        sig.data_gaps.append("storefront: homepage text could not be extracted")

    _observability_notes(sig, flags)

    reqs = [(c.url, c.resource_type, c.phase) for c in captured]
    sig.ad_channels = ad_channels(reqs, sig.meta_pixel_audit.pixel_ids_found, sig.google_tag_ids)
    sig.amazon = amazon_signals(reqs, state.get("dom_pages") or {}, {"home": home_text, "pdp": state.get("pdp_text") or ""})

    if not captured:
        sig.status = "unavailable"
    elif unavailable or (sig.http_status and sig.http_status >= 400) or not home_text:
        sig.status = "partial"
    else:
        sig.status = "ok"


def _apply_funnel(sig: StorefrontSignals, captured: list[CapturedRequest], first_party_roots: set[str]) -> dict:
    fp = sig.first_party_tracking
    pixel = sig.meta_pixel_audit
    fp_evidence: dict[str, None] = {}
    flagged_subs: dict[str, None] = {}
    custom_subs: dict[str, None] = {}
    acc: dict[str, dict] = {}
    gtm_container = False
    tag_ids: dict[str, None] = {}
    pixel_ids: dict[str, None] = {}
    configured_ids: dict[str, None] = {}
    events: Counter[str] = Counter()
    pageview_by_pixel: Counter[str] = Counter()
    kept = 0

    for c in captured:
        try:
            u = urlparse(c.url)
        except Exception:
            continue
        if u.scheme not in ("http", "https") or not u.hostname:
            continue
        host = u.hostname.lower()
        path = u.path or "/"
        root = registrable_domain(host)
        first_party = root in first_party_roots

        for m in GOOGLE_TAG_ID_RE.finditer(u.query or ""):
            tag_ids.setdefault(m.group(1).upper(), None)

        # Rule 1: first-party CNAME / server-side tracking (inspects every request type)
        google_tag_path = path.endswith("/g/collect") or path.endswith("/gtm.js") or "/gtag/js" in path
        if first_party:
            sub = host[: -len(root)].rstrip(".")
            label = sub.split(".")[0] if sub else ""
            if sub and label not in STANDARD_SUBDOMAINS:
                tracking_path = bool(TRACKING_PATH_RE.search(path))
                beacon_post = c.resource_type == "ping" and c.method == "POST"
                if label.startswith(TRACKING_SUB_PREFIXES) or google_tag_path or tracking_path or beacon_post:
                    flagged_subs.setdefault(host, None)
                    why = "tracking prefix" if label.startswith(TRACKING_SUB_PREFIXES) else (
                        "Google tag path" if google_tag_path else ("tracking-style path" if tracking_path else "beacon POST")
                    )
                    fp_evidence.setdefault(f"{c.method} {host}{path} ({why})"[:160], None)
                else:
                    custom_subs.setdefault(host, None)
            elif google_tag_path:
                fp_evidence.setdefault(f"same-origin Google tag path: {host}{path}"[:140], None)
        elif path.endswith("/g/collect") and not _host_matches(host, GOOGLE_COLLECT_HOSTS):
            fp_evidence.setdefault(f"GA4 /g/collect routed via non-Google host: {host}", None)

        # Rule 2: Meta Pixel audit
        is_pixel_ping = _host_matches(host, ("facebook.com",)) and (path == "/tr" or path.startswith("/tr/"))
        if is_pixel_ping:
            params = parse_qs(u.query or "")
            if "id" not in params and c.post_data:
                params = {**_form_fields(c.post_data), **params}
            pid = (params.get("id") or [None])[0]
            ev = (params.get("ev") or [None])[0]
            pixel.total_pixel_pings += 1
            if len(pixel.pings) < 40:
                pixel.pings.append(
                    PixelPing(
                        page=c.phase,
                        pixel_id=pid,
                        event=ev,
                        event_id=(params.get("eid") or [None])[0],
                        agent=(params.get("a") or [None])[0],
                    )
                )
            if pid and pid.isdigit():
                pixel_ids.setdefault(pid, None)
            if ev:
                events[ev] += 1
                if ev == "PageView" and c.phase == "home":
                    pixel.pageview_fires_on_load += 1
                    pageview_by_pixel[pid or "unknown"] += 1
        if host == "connect.facebook.net":
            if "fbevents" in path:
                pixel.fbevents_script_loaded = True
            m = re.search(r"/signals/config/(\d+)", path)
            if m:
                configured_ids.setdefault(m.group(1), None)

        if path.endswith("/gtm.js"):
            gtm_container = True

        # Rule 3: drop infra noise
        if _host_matches(host, NOISE_HOSTS) or "/recaptcha/" in path:
            continue

        # Rules 4-5: attribute every remaining external request (any resource type) to a vendor
        key = _vendor_key(host, path, root, first_party)
        if key is None:
            continue
        vendor, kind = key
        kept += 1
        a = acc.setdefault(vendor, {"kind": kind, "requests": 0, "types": set(), "pages": set(), "hosts": {}, "samples": {}})
        a["requests"] += 1
        a["types"].add(c.resource_type)
        a["pages"].add(c.phase)
        a["hosts"].setdefault(host, None)
        sample = _trim(f"{host}{path}", 120)
        if len(a["samples"]) < 3:
            a["samples"].setdefault(sample, None)

    sig.requests_after_funnel = kept
    ranked = sorted(acc.items(), key=lambda kv: (-kv[1]["requests"], kv[0]))
    sig.vendors_total = len(ranked)
    sig.vendors = [
        VendorHit(
            domain=name,
            kind=v["kind"],
            requests=v["requests"],
            resource_types=sorted(v["types"]),
            pages=[p for p in ("home", "pdp") if p in v["pages"]],
            hosts=list(v["hosts"])[:4],
            sample_urls=list(v["samples"]),
        )
        for name, v in ranked[:VENDOR_CAP]
    ]
    sig.google_tag_ids = list(tag_ids)[:20]

    fp.subdomains = list(flagged_subs)
    fp.evidence = list(fp_evidence)[:10]
    fp.custom_subdomains_seen = list(custom_subs)[:10]
    fp.detected = bool(fp.subdomains or fp.evidence)

    pixel.pixel_ids_found = sorted(pixel_ids)
    pixel.pixel_ids_configured = sorted(configured_ids)
    pixel.events_seen = dict(events.most_common())
    pixel.pageview_by_pixel = dict(pageview_by_pixel)
    pixel.duplicate_warning = len(pixel.pixel_ids_found) > 1 or pixel.pageview_fires_on_load > 1
    home_pv = [p for p in pixel.pings if p.event == "PageView" and p.page == "home"]
    if len(pixel.pixel_ids_found) > 1:
        pixel.notes.append(f"{len(pixel.pixel_ids_found)} pixel IDs sent events: {', '.join(pixel.pixel_ids_found)}.")
    if pixel.pageview_fires_on_load > 1:
        ids = ", ".join(sorted({p.pixel_id or "?" for p in home_pv}))
        pixel.notes.append(f"PageView fired {pixel.pageview_fires_on_load} times on one homepage load (pixel {ids}).")
        pixel.notes.append(describe_event_ids(home_pv))
    if pixel.fbevents_script_loaded and pixel.total_pixel_pings == 0:
        pixel.notes.append("fbevents.js loaded; no facebook.com/tr requests observed during the visit.")
    if not pixel.fbevents_script_loaded and pixel.total_pixel_pings == 0:
        pixel.notes.append("No Meta Pixel requests (fbevents.js or facebook.com/tr) observed during the visit.")
    return {"gtm_container": gtm_container}


def describe_event_ids(pings: list[PixelPing]) -> str:
    """Factual statement about the event IDs (`eid`) carried by a set of pixel events."""
    ids = [p.event_id for p in pings]
    present = [i for i in ids if i]
    if not present:
        return f"None of the {len(ids)} events carried an event ID (eid)."
    distinct = len(set(present))
    listed = ", ".join(present)
    if len(present) < len(ids):
        return f"{len(present)} of {len(ids)} events carried an event ID ({listed}); {len(ids) - len(present)} had none."
    if distinct == 1:
        return f"All {len(ids)} events carried the same event ID ({present[0]})."
    if distinct == len(present):
        return f"Each of the {len(ids)} events carried a different event ID ({listed})."
    return f"The {len(ids)} events carried {distinct} distinct event IDs ({listed})."


def _vendor_key(host: str, path: str, root: str, first_party: bool) -> tuple[str, str] | None:
    """Map a request to (vendor key, kind), or None for the store itself / platform plumbing."""
    if first_party:
        sub = host[: -len(root)].rstrip(".")
        label = sub.split(".")[0] if sub else ""
        if sub and label not in STANDARD_SUBDOMAINS:
            return host, "first_party_subdomain"  # a vendor CNAME'd behind the brand's domain
        return None
    if host == "cdn.shopify.com" and path.startswith("/extensions/"):
        parts = path.split("/")  # ['', 'extensions', '<uuid>', '<app-handle>-<version>', 'assets', '<file>']
        handle = re.sub(r"-\d+(?:\.\d+)*$", "", parts[3]) if len(parts) > 3 and parts[3] else "unknown"
        return f"shopify-app-extension/{handle}", "shopify_app_extension"
    if _host_matches(host, PLATFORM_CORE_HOSTS):
        return None
    if _host_matches(host, CLOUD_CDN_HOSTS):
        return host, "cloud_cdn"
    return root, "third_party"


def _detect_platform(
    sig: StorefrontSignals,
    docs: list[DocumentResponse],
    captured: list[CapturedRequest],
    dom: dict,
    first_party_roots: set[str],
) -> None:
    ev: dict[str, None] = {}
    shopify_hdr = hydrogen = nextjs = magento_hdr = False

    for d in docs:
        if registrable_domain(url_host(d.url)) not in first_party_roots:
            continue
        h = {k.lower(): str(v) for k, v in d.headers.items()}
        for key in ("x-shopid", "x-shopify-stage", "x-sorting-hat-shopid", "x-shardid"):
            if key in h:
                shopify_hdr = True
                ev.setdefault(f"header {key}: {h[key][:40]}", None)
        powered = h.get("powered-by", "")
        if "shopify" in powered.lower():
            shopify_hdr = True
            ev.setdefault(f"header powered-by: {powered[:40]}", None)
        if "hydrogen" in powered.lower() or any(k.startswith("oxygen") for k in h):
            hydrogen = True
            ev.setdefault("Shopify Hydrogen/Oxygen response headers", None)
        if "next.js" in h.get("x-powered-by", "").lower() or any(k.startswith("x-nextjs") for k in h):
            nextjs = True
            ev.setdefault("Next.js response headers", None)
        if any(k.startswith("x-magento") for k in h):
            magento_hdr = True
            ev.setdefault("X-Magento-* response headers", None)
        if "x-vercel-id" in h:
            ev.setdefault("served via Vercel (x-vercel-id)", None)

    shopify_net = storefront_api = next_assets = woo_net = bc_net = magento_net = 0
    for c in captured:
        u = urlparse(c.url)
        host, path = (u.hostname or "").lower(), u.path or ""
        first_party = registrable_domain(host) in first_party_roots
        if host == "cdn.shopify.com" or host.endswith("shopifysvc.com") or (first_party and path.startswith("/cdn/shop/")):
            shopify_net += 1
        if path.endswith("graphql.json") and "/api/" in path and (host.endswith("myshopify.com") or first_party):
            storefront_api += 1
        if "/_next/" in path and (first_party or host.endswith("vercel.app")):
            next_assets += 1
        if "woocommerce" in path or "wc-ajax=" in (u.query or ""):
            woo_net += 1
        if host.endswith("bigcommerce.com"):
            bc_net += 1
        if first_party and ("/static/version" in path or "/mage/" in path):
            magento_net += 1

    if shopify_net:
        ev.setdefault(f"{shopify_net} requests to Shopify CDN/services", None)
    if storefront_api:
        ev.setdefault(f"{storefront_api} Shopify Storefront API (graphql.json) calls", None)
    if next_assets:
        nextjs = True
        ev.setdefault(f"{next_assets} Next.js /_next/ asset requests", None)
    if dom.get("shopify"):
        shop = dom.get("shopify_shop")
        ev.setdefault("window.Shopify present" + (f" (shop={shop})" if shop else ""), None)
    if dom.get("next"):
        nextjs = True
        ev.setdefault("Next.js runtime markers in DOM", None)
    if dom.get("generator"):
        ev.setdefault(f"meta generator: {str(dom['generator'])[:60]}", None)

    theme_shopify = bool(dom.get("shopify")) or shopify_hdr
    headless_hint = nextjs or hydrogen
    if theme_shopify and not (headless_hint and not dom.get("shopify")):
        platform = "Shopify"
    elif theme_shopify or ((shopify_net or storefront_api) and headless_hint) or storefront_api:
        platform = "Shopify (Headless / Next.js)"
    elif dom.get("woocommerce") or woo_net:
        platform = "WooCommerce"
        ev.setdefault("WooCommerce scripts/params", None)
    elif dom.get("bigcommerce") or bc_net:
        platform = "BigCommerce"
        ev.setdefault("BigCommerce BCData / CDN", None)
    elif dom.get("magento") or magento_hdr or magento_net:
        platform = "Magento"
        ev.setdefault("Magento init scripts / static paths", None)
    elif shopify_net:
        platform = "Shopify (Headless / Next.js)"
        ev.setdefault("Shopify CDN assets without a Shopify theme runtime", None)
    else:
        platform = "Custom / Unknown"
    sig.platform = platform
    sig.platform_evidence = list(ev)[:10]


def _observability_notes(sig: StorefrontSignals, flags: dict) -> None:
    """Facts about what was and wasn't observed. No causes or interpretations."""
    if not sig.vendors and sig.requests_captured >= 25:
        sig.observability_notes.append(
            f"No third-party vendors contacted in {sig.requests_captured} requests; only {sig.platform} scripts loaded."
        )
    if flags.get("gtm_container") and not attribution_hints(sig.vendors):
        sig.observability_notes.append(
            "Google Tag Manager container (gtm.js) loaded; no Triple Whale, Northbeam, Rockerbox or Elevar requests observed."
        )
    if sig.first_party_tracking.detected:
        sig.observability_notes.append(
            "Tracking requests sent to first-party endpoint(s): "
            + ", ".join((sig.first_party_tracking.subdomains or sig.first_party_tracking.evidence)[:3])
            + "."
        )
    if sig.requests_captured and sig.requests_captured < 25:
        sig.observability_notes.append(f"{sig.requests_captured} network requests captured.")
    sig.observability_notes.append(
        "Observed: homepage and one product page, no clicks, no checkout, no cookie-consent interaction."
    )


# --------------------------------------------------------------------------- #
# Free shipping
# --------------------------------------------------------------------------- #
def extract_free_shipping(text: str) -> tuple[float | None, str | None]:
    """Return (threshold, evidence). 0.0 means free shipping on all orders; None means not found."""
    flat = re.sub(r"\s+", " ", text or "")
    first_mention: str | None = None
    for m in FREE_SHIP_RE.finditer(flat):
        lo, hi = max(0, m.start() - 60), min(len(flat), m.end() + 70)
        window = flat[lo:hi]
        snippet = window.strip()
        first_mention = first_mention or snippet
        best: tuple[int, float] | None = None
        for mm in MONEY_RE.finditer(window):
            after = window[mm.end(): mm.end() + 6].lower().lstrip()
            before = window[max(0, mm.start() - 6): mm.start()].lower()
            if after.startswith("off") or "save" in before:
                continue  # a discount, not a threshold
            amount = float(mm.group(1).replace(",", "") + "." + (mm.group(2) or "0"))
            if mm.group(3):  # "$2K" -> 2000
                amount *= 1000
            a_start, a_end = lo + mm.start(), lo + mm.end()
            dist = a_start - m.end() if a_start >= m.end() else m.start() - a_end
            if best is None or dist < best[0]:
                best = (dist, amount)
        if best is not None and best[0] <= 60:
            return best[1], snippet
        if ALL_ORDERS_RE.search(window):
            return 0.0, snippet
    return None, first_mention


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #
_MULTIPART_FIELD_RE = re.compile(r'name="([^"]+)"\r?\n\r?\n(.*?)\r?\n--', re.S)


def _form_fields(body: str) -> dict[str, list[str]]:
    """Parse a beacon body: urlencoded (`id=..&ev=..`) or multipart/form-data (fbevents >= 2.9)."""
    try:
        if "Content-Disposition" in body:
            out: dict[str, list[str]] = {}
            for m in _MULTIPART_FIELD_RE.finditer(body):
                out.setdefault(m.group(1), []).append(m.group(2).strip())
            return out
        return parse_qs(body)
    except Exception:
        return {}


def _host_matches(host: str, suffixes: tuple[str, ...]) -> bool:
    return any(host == s or host.endswith("." + s) for s in suffixes)


def _trim(s: str, limit: int = 140) -> str:
    return s if len(s) <= limit else s[: limit - 1] + "…"

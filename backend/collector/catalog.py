"""Catalog collector: 3-tier fallback waterfall.

Tier 1  Shopify fast path: ``/products.json`` (+ ``/meta.json`` for currency / total count).
Tier 2  Universal fallback: ``sitemap.xml`` (nested indexes, product sitemaps first) + JSON-LD
        ``Product`` blocks on up to 8 sampled product pages.
Tier 3  Headless browser. First retry ``products.json`` inside a real browser session (clears
        Cloudflare-style interstitials that block plain HTTP), then fall back to the visible text
        of ``/collections/all`` or ``/shop``.

``collect_catalog`` never raises. Anything it could not observe is appended to ``data_gaps``.
"""

from __future__ import annotations

import asyncio
import gzip
import html
import json
import logging
import re
import statistics
import time
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Awaitable, Callable
from urllib.parse import urlparse, urlunparse

import httpx
from bs4 import BeautifulSoup
from lxml import etree

from schemas import CatalogSignals, CategoryCount

from .common import (
    JSON_HEADERS,
    browser_context,
    clean_text,
    get_with_retry,
    looks_like_challenge,
    looks_unavailable,
    make_http_client,
    normalize_domain,
    registrable_domain,
    resolve_domain,
    safe_inner_text,
    short_error,
    strip_www,
    url_host,
    wait_out_challenge,
)

log = logging.getLogger(__name__)

TIER1 = "Tier 1: Shopify products.json"
TIER1_BROWSER = "Tier 1 (via headless browser): Shopify products.json"
TIER2 = "Tier 2: Sitemap + JSON-LD"
TIER2_BROWSER = "Tier 2 (via headless browser): Sitemap + JSON-LD"
TIER3 = "Tier 3: Page text fallback"

PRODUCTS_PAGE_SIZE = 250
MAX_PRODUCT_PAGES = 4  # up to 1,000 products
MAX_SITEMAP_DOCS = 8
MAX_JSONLD_PAGES = 8
TIER3_TEXT_LIMIT = 3000
BROWSER_NAV_PACING_MS = 1500

SUBSCRIPTION_KEYWORDS = ("subscribe", "subscription", "refill", "monthly")
BUNDLE_RE = re.compile(
    r"\b(bundle|variety|sampler|multi-?pack|\d+\s?-?\s?(?:pack|pk|ct|count)|pack of \d+|starter kit|set of \d+)\b",
    re.I,
)
# Items Shopify stores list as "products" that are not merchandise and would distort price stats.
NON_MERCH_RE = re.compile(
    r"gift ?card|e-?gift|shipping protection|package protection|\broute\b|insurance|warranty|donation|"
    r"\bsample\b|free gift|\bgwp\b|\btip\b",
    re.I,
)
PRODUCT_URL_RE = re.compile(r"/products?(?:/|-)|/shop/[^/?#]+|/p/[^/?#]+|/items?/[^/?#]+", re.I)
TEXT_PRICE_RE = re.compile(r"\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\d{1,5}(?:\.\d{2})?)\b")


# --------------------------------------------------------------------------- #
# Public entry point
# --------------------------------------------------------------------------- #
async def collect_catalog(domain: str, *, start_tier: int = 1, timeout_s: float = 150.0) -> CatalogSignals:
    """Collect catalog / pricing signals for ``domain``.

    ``start_tier`` lets tests skip tiers (e.g. ``2`` exercises the sitemap path on a Shopify store).
    """
    t0 = time.monotonic()
    try:
        host = normalize_domain(domain)
    except ValueError as exc:
        sig = CatalogSignals(input_domain=str(domain))
        sig.data_gaps.append(f"catalog: {exc}")
        return sig

    sig = CatalogSignals(input_domain=host)
    try:
        await asyncio.wait_for(_run_waterfall(sig, start_tier), timeout=timeout_s)
    except asyncio.TimeoutError:
        sig.data_gaps.append(f"catalog: exceeded {timeout_s:.0f}s budget; kept partial results")
    except Exception as exc:  # defensive: never propagate
        log.exception("catalog collector crashed")
        sig.data_gaps.append(f"catalog: unexpected error ({short_error(exc)})")

    if sig.catalog_method is None:
        sig.status = "unavailable"
        sig.data_gaps.append("catalog: no tier produced catalog data")
    sig.duration_s = round(time.monotonic() - t0, 2)
    return sig


async def _run_waterfall(sig: CatalogSignals, start_tier: int) -> None:
    async with make_http_client() as client:
        target = await resolve_domain(client, sig.input_domain)
        host = target.final_domain
        sig.resolved_domain = host
        sig.redirect_chain = target.redirect_chain
        if strip_www(host) != strip_www(sig.input_domain):
            sig.notes.append(f"{sig.input_domain} redirects to {host} (observed HTTP redirect chain).")
        if target.error:
            sig.data_gaps.append(f"catalog: homepage HTTP fetch failed ({target.error})")
        if target.challenged:
            sig.data_gaps.append(
                f"catalog: plain HTTP to {host} receives a bot-challenge page (HTTP {target.status_code})"
            )
        if target.final_url and urlparse(target.final_url).path.startswith("/password"):
            sig.data_gaps.append(f"catalog: {host} redirects to /password (store is password-protected)")

        t1 = t2 = "skipped"
        if start_tier <= 1:
            log.info("catalog[%s] tier 1 products.json", host)
            t1 = await _tier1_http(sig, client, host)
            if t1 == "ok":
                return
        if start_tier <= 2:
            log.info("catalog[%s] tier 2 sitemap + JSON-LD", host)
            # If the host is already throttling us, don't spend the budget on backoff retries.
            t2 = await _tier2_sitemap(sig, _http_fetcher(client, retries=0 if t1 == "blocked" else 2), host)
            # If Tier 1 was blocked (not absent), a real browser session may still read products.json,
            # which beats any sitemap sample (exact SKU count, launch velocity). Tier 2 data is kept if not.
            if t2 == "ok" and t1 != "blocked":
                return

    log.info("catalog[%s] browser stage (tier1 http=%s, tier2 http=%s)", host, t1, t2)
    await _tier3_browser(
        sig,
        host,
        try_products_json=t1 == "blocked",
        try_sitemap=t2 == "blocked",
        text_fallback=sig.catalog_method is None,
    )


# --------------------------------------------------------------------------- #
# Tier 1: Shopify products.json
# --------------------------------------------------------------------------- #
async def _tier1_http(sig: CatalogSignals, client: httpx.AsyncClient, host: str) -> str:
    """Returns "ok", "blocked" (403/429/503/challenge/network error: worth a browser retry) or "failed"."""
    products: list[dict] = []
    capped = False
    for page_no in range(1, MAX_PRODUCT_PAGES + 1):
        url = f"https://{host}/products.json?limit={PRODUCTS_PAGE_SIZE}" + (f"&page={page_no}" if page_no > 1 else "")
        try:
            r = await get_with_retry(client, url, headers=JSON_HEADERS)
        except Exception as exc:
            if page_no == 1:
                sig.data_gaps.append(f"catalog: Tier 1 products.json request failed ({short_error(exc)})")
                return "blocked"
            capped = True
            break
        batch, err = _parse_products_payload(r.status_code, r.text)
        if batch is None:
            if page_no == 1:
                sig.data_gaps.append(f"catalog: Tier 1 products.json unavailable ({err})")
                blocked = r.status_code in (403, 429, 503) or "challenge" in (err or "")
                return "blocked" if blocked else "failed"
            capped = True
            break
        products.extend(batch)
        if len(batch) < PRODUCTS_PAGE_SIZE:
            break
    else:
        capped = True

    if not products:
        sig.data_gaps.append("catalog: Tier 1 products.json returned 0 products")
        return "failed"

    meta = None
    try:
        r = await get_with_retry(client, f"https://{host}/meta.json", headers=JSON_HEADERS, retries=1)
        if r.status_code == 200:
            meta = r.json()
    except Exception:
        meta = None
    _apply_shopify_products(sig, products, host, capped, TIER1, meta)
    return "ok"


def _parse_products_payload(status: int | None, body: str) -> tuple[list[dict] | None, str | None]:
    if status != 200:
        return None, f"HTTP {status}"
    try:
        data = json.loads(body)
    except Exception:
        return None, "non-JSON response" + (" (bot challenge)" if looks_like_challenge(body) else "")
    batch = data.get("products") if isinstance(data, dict) else None
    if not isinstance(batch, list):
        return None, "JSON without a 'products' array"
    return batch, None


def _apply_shopify_products(
    sig: CatalogSignals,
    products: list[dict],
    host: str,
    capped: bool,
    method: str,
    meta: dict | None,
) -> None:
    sig.catalog_method = method
    sig.status = "ok"
    sig.sku_count = len(products)
    sig.sku_count_capped = capped
    sig.price_basis = "variant prices from products.json (excluding $0 and non-merch items)"

    merch = [p for p in products if not NON_MERCH_RE.search(f"{p.get('title', '')} {p.get('product_type', '')}")]
    excluded = len(products) - len(merch)
    if excluded:
        sig.notes.append(
            f"Excluded {excluded} non-merchandise listing(s) (gift cards, shipping protection, samples) from price stats."
        )

    prices: list[float] = []
    discounts: list[float] = []
    variant_count = 0
    for p in merch:
        for v in p.get("variants") or []:
            variant_count += 1
            price = _to_float(v.get("price"))
            if not price or price <= 0:
                continue
            prices.append(price)
            compare_at = _to_float(v.get("compare_at_price"))
            if compare_at and compare_at > price:
                discounts.append((compare_at - price) / compare_at * 100)
    sig.variant_count = variant_count
    _set_price_stats(sig, prices)
    if prices:
        sig.pct_variants_on_sale = round(len(discounts) / len(prices) * 100, 1)
        sig.median_discount_pct = round(statistics.median(discounts), 1) if discounts else 0.0

    types = Counter((p.get("product_type") or "").strip() or "(no product_type)" for p in products)
    sig.categories = [CategoryCount(name=n, count=c) for n, c in types.most_common(15)]

    sig.subscription_signals = _subscription_signals(products)
    sig.bundle_or_multipack_count = sum(1 for p in merch if BUNDLE_RE.search(p.get("title") or ""))

    hero = [p for p in merch if _has_priced_available_variant(p)] or merch or products
    sig.sample_product_urls = [f"https://{host}/products/{p['handle']}" for p in hero if p.get("handle")][:3]
    sig.sample_product_titles = [html.unescape(p.get("title", "")) for p in hero[:10]]

    _set_launch_velocity(sig, products)

    if isinstance(meta, dict):
        sig.currency = meta.get("currency") or sig.currency
        count = meta.get("published_products_count")
        if isinstance(count, int):
            sig.shop_published_products_count = count
            if capped and count > len(products):
                sig.notes.append(
                    f"products.json pagination stopped at {len(products)}; /meta.json reports {count} published products."
                )
        if meta.get("myshopify_domain"):
            sig.notes.append(f"Shopify store handle: {meta['myshopify_domain']} (from /meta.json).")
    if not sig.currency:
        sig.data_gaps.append("catalog: store currency not exposed; prices assumed to be in store default currency")


def _has_priced_available_variant(p: dict) -> bool:
    for v in p.get("variants") or []:
        price = _to_float(v.get("price"))
        if price and price > 0 and v.get("available", True):
            return True
    return False


def _subscription_signals(products: list[dict]) -> list[str]:
    title_hits: list[str] = []
    tag_counts: Counter[str] = Counter()
    for p in products:
        title = p.get("title") or ""
        tl = title.lower()
        for kw in SUBSCRIPTION_KEYWORDS:
            if kw in tl:
                title_hits.append(f"title contains '{kw}': {title}")
                break
        tags = p.get("tags") or []
        if isinstance(tags, str):
            tags = [t.strip() for t in tags.split(",")]
        for tag in tags:
            if any(kw in str(tag).lower() for kw in SUBSCRIPTION_KEYWORDS):
                tag_counts[str(tag)] += 1
    tag_hits = [f"tag '{t}' on {n} product(s)" for t, n in tag_counts.most_common(6)]
    return title_hits[:6] + tag_hits


def _set_launch_velocity(sig: CatalogSignals, products: list[dict]) -> None:
    now = datetime.now(timezone.utc)
    created: list[datetime] = []
    for p in products:
        dt = _parse_dt(p.get("created_at"))
        if dt:
            created.append(dt)
    if not created:
        sig.data_gaps.append("catalog: product created_at timestamps not available; launch velocity unknown")
        return
    cut_90, cut_180 = now - timedelta(days=90), now - timedelta(days=180)
    sig.new_skus_last_90d = sum(1 for d in created if d >= cut_90)
    sig.new_skus_prev_90d = sum(1 for d in created if cut_180 <= d < cut_90)
    sig.newest_product_created_at = max(created).date().isoformat()
    sig.oldest_product_created_at = min(created).date().isoformat()


# --------------------------------------------------------------------------- #
# Tier 2: sitemap + JSON-LD
# --------------------------------------------------------------------------- #
# A fetcher returns (status, raw body bytes). Tier 2 runs over plain HTTP first and, if that is
# blocked by a bot wall, again through the headless browser session that cleared it.
Fetcher = Callable[[str, "str | None"], Awaitable[tuple["int | None", bytes]]]
XML_ACCEPT = "application/xml,text/xml;q=0.9,*/*;q=0.8"


def _http_fetcher(client: httpx.AsyncClient, retries: int = 2) -> Fetcher:
    async def fetch(url: str, accept: str | None = None) -> tuple[int | None, bytes]:
        r = await get_with_retry(client, url, headers={"Accept": accept} if accept else None, retries=retries)
        return r.status_code, r.content

    return fetch


def _browser_fetcher(page, wall: dict) -> Fetcher:
    async def fetch(url: str, accept: str | None = None) -> tuple[int | None, bytes]:
        if wall.get("blocked"):
            return 403, b"skipped: bot wall already refused this session"
        await page.wait_for_timeout(BROWSER_NAV_PACING_MS)  # rapid-fire navigation escalates bot walls
        resp = await page.goto(url, wait_until="domcontentloaded", timeout=20000)
        if resp is None:
            return None, b""
        body = await resp.body()
        if resp.status in (403, 503) and looks_like_challenge(body[:5000].decode("utf-8", errors="replace")):
            if not await wait_out_challenge(page, max_wait_s=8):
                wall["blocked"] = True
                return resp.status, body
            resp = await page.goto(url, wait_until="domcontentloaded", timeout=20000)
            if resp is None:
                return None, b""
            body = await resp.body()
        return resp.status, body

    return fetch


async def _tier2_sitemap(
    sig: CatalogSignals,
    fetch: Fetcher,
    host: str,
    *,
    method: str = TIER2,
    concurrency: int = 2,
    use_robots: bool = True,
) -> str:
    """Returns "ok", "blocked" (every sitemap request hit a 403/429/challenge) or "failed"."""
    roots = [f"https://{host}/sitemap.xml"]
    if use_robots:
        try:
            code, body = await fetch(f"https://{host}/robots.txt", None)
            text = body.decode("utf-8", errors="replace")
            if code == 200 and not looks_like_challenge(text):
                for line in text.splitlines():
                    if line.lower().startswith("sitemap:"):
                        roots.append(line.split(":", 1)[1].strip())
        except Exception:
            pass
    roots.append(f"https://{host}/sitemap_index.xml")
    roots = list(dict.fromkeys(roots))

    fetched: list[str] = []
    product_urls: dict[str, None] = {}
    fetch_errors: list[str] = []
    queue: list[str] = []
    for root in roots:
        xml, err = await _get_sitemap(fetch, root)
        if xml is None:
            fetch_errors.append(f"{urlparse(root).path} ({err})")
            continue
        fetched.append(root)
        _ingest_sitemap(xml, root, queue, product_urls)
        break

    while queue and len(fetched) < MAX_SITEMAP_DOCS:
        child = queue.pop(0)
        xml, err = await _get_sitemap(fetch, child)
        if xml is None:
            fetch_errors.append(f"{urlparse(child).path} ({err})")
            continue
        fetched.append(child)
        _ingest_sitemap(xml, child, queue, product_urls)

    label = method.split(":")[0]
    if not fetched:
        sig.data_gaps.append(f"catalog: {label} sitemap unavailable: " + "; ".join(fetch_errors[:3]))
        blocked = fetch_errors and all(any(k in e for k in ("403", "429", "challenge")) for e in fetch_errors)
        return "blocked" if blocked else "failed"

    urls = list(product_urls)
    if not urls:
        sig.data_gaps.append(f"catalog: {label} sitemap had no product-like URLs (/product, /shop/, /p/, /item/)")
        return "failed"

    sig.sitemaps_fetched = fetched
    sig.catalog_method = method
    sig.status = "partial"
    sig.sku_count_estimate = len(urls)
    sig.sku_count_capped = bool(queue)
    if queue:
        sig.notes.append(f"Sitemap crawl stopped after {MAX_SITEMAP_DOCS} documents; {len(queue)} child sitemaps unread.")

    # Fetch an evenly spaced sample of product pages and parse JSON-LD. Gift cards, shipping protection
    # etc. are skipped: their denominations distort price stats and they make a useless sample PDP.
    merch_urls = [u for u in urls if not NON_MERCH_RE.search(urlparse(u).path.replace("-", " "))] or urls
    step = max(1, len(merch_urls) // MAX_JSONLD_PAGES)
    sample = merch_urls[::step][:MAX_JSONLD_PAGES]
    sem = asyncio.Semaphore(concurrency)

    async def fetch_product(url: str) -> tuple[str, list[dict]]:
        async with sem:
            try:
                code, body = await fetch(url, None)
                if code != 200:
                    return url, []
                return url, extract_jsonld_products(body.decode("utf-8", errors="replace"))
            except Exception:
                return url, []

    results = await asyncio.gather(*(fetch_product(u) for u in sample))
    prices: list[float] = []
    titles: list[str] = []
    good_urls: list[str] = []
    parsed = 0
    for url, nodes in results:
        nodes = [n for n in nodes if not NON_MERCH_RE.search(html.unescape(str(n.get("name") or "")))]
        if nodes:
            good_urls.append(url)
        for node in nodes:
            parsed += 1
            name = node.get("name")
            if isinstance(name, str) and name.strip():
                titles.append(html.unescape(name.strip()))
            node_prices, currency = _product_prices(node)
            prices.extend(node_prices)
            sig.currency = sig.currency or currency
    sig.jsonld_products_parsed = parsed
    sig.sample_product_urls = (good_urls or sample)[:3]
    sig.sample_product_titles = list(dict.fromkeys(titles))[:10]
    sig.price_basis = f"JSON-LD offer prices from {len(good_urls)} of {len(sample)} sampled product pages"
    _set_price_stats(sig, prices)
    if prices:
        sig.status = "ok"
    else:
        sig.data_gaps.append(
            f"catalog: no JSON-LD Product prices found on {len(sample)} sampled product pages; price stats unknown"
        )
    sig.data_gaps.append("catalog: launch velocity unavailable outside Shopify products.json (no created_at)")
    return "ok"


async def _get_sitemap(fetch: Fetcher, url: str) -> tuple[str | None, str | None]:
    try:
        code, content = await fetch(url, XML_ACCEPT)
    except Exception as exc:
        return None, short_error(exc)
    if code != 200:
        return None, f"HTTP {code}"
    if content[:2] == b"\x1f\x8b":
        try:
            content = gzip.decompress(content)
        except Exception:
            return None, "corrupt gzip"
    text = content.decode("utf-8", errors="replace")
    head = text[:3000].lower()
    if "<urlset" not in head and "<sitemapindex" not in head:
        return None, "not a sitemap" + (" (bot challenge)" if looks_like_challenge(text) else "")
    return text, None


def _ingest_sitemap(xml: str, source_url: str, queue: list[str], product_urls: dict[str, None]) -> None:
    is_index, locs = _parse_sitemap(xml)
    if is_index:
        children = sorted(locs, key=lambda u: 0 if "product" in u.lower() else 1)
        product_children = [c for c in children if "product" in c.lower()]
        for child in product_children or children:
            if child not in queue:
                queue.append(child)
        return
    is_product_sitemap = "product" in source_url.lower()
    for loc in locs:
        parsed = urlparse(loc)
        path = parsed.path or "/"
        if PRODUCT_URL_RE.search(path) or (is_product_sitemap and path.strip("/")):
            clean = urlunparse((parsed.scheme or "https", parsed.netloc, path, "", "", ""))
            product_urls.setdefault(clean, None)
        if len(product_urls) >= 20000:
            break


def _parse_sitemap(xml: str) -> tuple[bool, list[str]]:
    is_index = "<sitemapindex" in xml[:3000].lower()
    locs: list[str] = []
    try:
        parser = etree.XMLParser(recover=True, huge_tree=True, resolve_entities=False, no_network=True)
        root = etree.fromstring(xml.encode("utf-8"), parser=parser)
        if root is not None:
            # Only <url>/<sitemap> -> <loc>; skip nested <image:loc> / <video:loc> extensions.
            for el in root.iter():
                if not isinstance(el.tag, str) or _local(el.tag) not in ("url", "sitemap"):
                    continue
                for child in el:
                    if isinstance(child.tag, str) and _local(child.tag) == "loc" and child.text:
                        locs.append(child.text.strip())
                        break
    except Exception:
        locs = []
    if not locs:  # regex fallback for malformed XML
        locs = [m.strip() for m in re.findall(r"<loc>\s*(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?\s*</loc>", xml, re.S | re.I)]
    return is_index, [l.replace("&amp;", "&") for l in locs if l.startswith("http")]


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


# ---- JSON-LD -------------------------------------------------------------- #
def extract_jsonld_products(html: str) -> list[dict]:
    """Return JSON-LD nodes typed Product / ProductGroup (handles @graph, lists, mainEntity)."""
    soup = BeautifulSoup(html, "lxml")
    out: list[dict] = []
    for tag in soup.find_all("script", attrs={"type": re.compile(r"ld\+json", re.I)}):
        data = _loads_lenient(tag.string or tag.get_text() or "")
        if data is None:
            continue
        for node in _walk_jsonld(data):
            if _has_type(node, "Product") or _has_type(node, "ProductGroup"):
                out.append(node)
    return out


def _walk_jsonld(data, depth: int = 0):
    if depth > 4:
        return
    if isinstance(data, list):
        for item in data:
            yield from _walk_jsonld(item, depth + 1)
    elif isinstance(data, dict):
        yield data
        if "@graph" in data:
            yield from _walk_jsonld(data["@graph"], depth + 1)
        if isinstance(data.get("mainEntity"), (dict, list)):
            yield from _walk_jsonld(data["mainEntity"], depth + 1)


def _has_type(node: dict, name: str) -> bool:
    t = node.get("@type")
    types = t if isinstance(t, list) else [t]
    return any(isinstance(x, str) and x.split("/")[-1] == name for x in types)


def _loads_lenient(raw: str):
    raw = (raw or "").strip()
    if not raw:
        return None
    for candidate in (
        raw,
        re.sub(r"[\x00-\x1f]+", " ", raw),
        re.sub(r",\s*([}\]])", r"\1", re.sub(r"[\x00-\x1f]+", " ", raw)),
    ):
        try:
            return json.loads(candidate)
        except Exception:
            continue
    return None


def _product_prices(node: dict) -> tuple[list[float], str | None]:
    prices, currency = _offer_prices(node.get("offers"))
    variants = node.get("hasVariant")
    if isinstance(variants, list):
        for v in variants:
            if isinstance(v, dict):
                vp, vc = _offer_prices(v.get("offers"))
                prices.extend(vp)
                currency = currency or vc
    return prices, currency


def _offer_prices(offers, depth: int = 0) -> tuple[list[float], str | None]:
    if depth > 3 or offers is None:
        return [], None
    items = offers if isinstance(offers, list) else [offers]
    prices: list[float] = []
    currency: str | None = None
    for o in items:
        if not isinstance(o, dict):
            continue
        currency = currency or (o.get("priceCurrency") if isinstance(o.get("priceCurrency"), str) else None)
        if _has_type(o, "AggregateOffer") or "lowPrice" in o or "highPrice" in o:
            found = False
            for key in ("lowPrice", "highPrice"):
                v = _parse_price(o.get(key))
                if v and v > 0:
                    prices.append(v)
                    found = True
            if not found:
                v = _parse_price(o.get("price"))
                if v and v > 0:
                    prices.append(v)
            nested, nc = _offer_prices(o.get("offers"), depth + 1)
            if not found:
                prices.extend(nested)
            currency = currency or nc
            continue
        v = _parse_price(o.get("price"))
        if v is None:
            spec = o.get("priceSpecification")
            specs = spec if isinstance(spec, list) else [spec]
            for s in specs:
                if isinstance(s, dict):
                    v = _parse_price(s.get("price"))
                    currency = currency or s.get("priceCurrency")
                    if v:
                        break
        if v and v > 0:
            prices.append(v)
    return prices, currency


# --------------------------------------------------------------------------- #
# Tier 3: headless browser
# --------------------------------------------------------------------------- #
async def _tier3_browser(
    sig: CatalogSignals, host: str, *, try_products_json: bool, try_sitemap: bool, text_fallback: bool
) -> None:
    """Browser stage: products.json and/or sitemap through a real browser session, then visible text."""
    try:
        async with browser_context() as (_browser, ctx):
            page = await ctx.new_page()
            wall: dict = {"blocked": False}
            status = None
            try:
                resp = await page.goto(f"https://{host}/", wait_until="domcontentloaded", timeout=30000)
                status = resp.status if resp else None
            except Exception as exc:
                sig.data_gaps.append(f"catalog: Tier 3 homepage load failed ({short_error(exc)})")
            home_cleared = await wait_out_challenge(page)
            if not home_cleared:
                wall["blocked"] = True
                sig.data_gaps.append("catalog: Tier 3 bot challenge did not clear in headless browser")
            await page.wait_for_timeout(1500)

            # A bot wall can hide the canonical host from plain HTTP (403 before the www redirect).
            browser_host = url_host(page.url)
            if home_cleared and browser_host and browser_host != host and (
                registrable_domain(browser_host) == registrable_domain(host)
            ):
                sig.notes.append(f"Headless browser settled on {browser_host} (canonical host hidden from plain HTTP).")
                host = browser_host
                sig.resolved_domain = browser_host

            title = await _title(page)
            home_text = clean_text(await safe_inner_text(page))
            store_unavailable = looks_unavailable(f"{title}\n{home_text[:2000]}")
            if store_unavailable:
                sig.data_gaps.append(
                    f"catalog: storefront renders '{title}' (HTTP {status}); store appears closed, paused or migrated"
                )
            if urlparse(page.url).path.startswith("/password"):
                sig.data_gaps.append("catalog: storefront redirects to /password (store is password-protected)")

            try:
                shopify_theme = bool(await page.evaluate("() => !!window.Shopify"))
            except Exception:
                shopify_theme = False
            if try_products_json and not shopify_theme and not store_unavailable:
                # Each extra navigation raises bot-wall suspicion; save it for the sitemap.
                sig.notes.append("Skipped browser products.json probe: homepage does not run a Shopify theme.")
            if try_products_json and shopify_theme and not store_unavailable and not wall["blocked"]:
                products, capped, err = await _products_json_in_browser(page, host)
                if products:
                    meta = await _json_in_browser(page, f"https://{host}/meta.json")
                    # Supersedes any price-less Tier 2 result gathered over plain HTTP.
                    sig.data_gaps = [
                        g for g in sig.data_gaps
                        if not g.startswith(("catalog: no JSON-LD Product prices", "catalog: launch velocity unavailable"))
                    ]
                    _apply_shopify_products(sig, products, host, capped, TIER1_BROWSER, meta)
                    sig.notes.append("products.json was blocked for plain HTTP but readable in a real browser session.")
                    return
                sig.data_gaps.append(f"catalog: products.json via headless browser unavailable ({err})")

            if try_sitemap and not store_unavailable and not wall["blocked"]:
                fetch = _browser_fetcher(page, wall)
                outcome = await _tier2_sitemap(
                    sig, fetch, host, method=TIER2_BROWSER, concurrency=1, use_robots=False
                )
                if outcome == "ok":
                    sig.notes.append("Sitemap was blocked for plain HTTP but readable in a real browser session.")
                    return

            if not text_fallback:
                return  # keep the Tier 2 result already collected over plain HTTP

            for path in ("/collections/all", "/shop"):
                if wall["blocked"]:
                    sig.data_gaps.append(f"catalog: Tier 3 {path} skipped (bot wall refused this browser session)")
                    continue
                code, text, page_title = await _visible_text(page, f"https://{host}{path}", wall)
                if code is None and not text:
                    sig.data_gaps.append(f"catalog: Tier 3 {path} failed to load")
                    continue
                if code and code >= 400:
                    sig.data_gaps.append(f"catalog: Tier 3 {path} returned HTTP {code}")
                    continue
                if len(text) < 200 or looks_unavailable(f"{page_title}\n{text[:1500]}") or looks_like_challenge(page_title):
                    sig.data_gaps.append(f"catalog: Tier 3 {path} had no usable catalog text")
                    continue
                _apply_page_text(sig, page.url, text)
                return

            # Last resort: the homepage we already loaded (featured products, prices, bundles).
            if home_cleared and not store_unavailable and len(home_text) >= 200:
                _apply_page_text(sig, f"https://{host}/", home_text)
                sig.notes.append("Tier 3 used homepage text; collection pages were not reachable.")
    except Exception as exc:
        sig.data_gaps.append(f"catalog: Tier 3 browser session failed ({short_error(exc)})")


async def _visible_text(page, url: str, wall: dict) -> tuple[int | None, str, str]:
    try:
        await page.wait_for_timeout(BROWSER_NAV_PACING_MS)
        resp = await page.goto(url, wait_until="domcontentloaded", timeout=25000)
    except Exception:
        return None, "", ""
    code = resp.status if resp else None
    if not await wait_out_challenge(page, max_wait_s=8):
        wall["blocked"] = True
        return code, "", await _title(page)
    await page.wait_for_timeout(1500)
    return code, clean_text(await safe_inner_text(page)), await _title(page)


def _apply_page_text(sig: CatalogSignals, url: str, text: str) -> None:
    sig.catalog_method = TIER3
    sig.status = "partial"
    sig.page_text_source_url = url
    sig.page_text_excerpt = text[:TIER3_TEXT_LIMIT]
    text_prices = [p for p in (_parse_price(m) for m in TEXT_PRICE_RE.findall(text)) if p and 0 < p < 10000]
    if len(text_prices) >= 3:
        _set_price_stats(sig, text_prices)
        sig.price_basis = "dollar amounts regex-matched from visible page text (low confidence)"
    else:
        sig.data_gaps.append("catalog: Tier 3 page text has too few visible prices for price stats")
    sig.data_gaps.append("catalog: Tier 3 has no SKU count or launch velocity (text-only fallback)")


async def _products_json_in_browser(page, host: str) -> tuple[list[dict] | None, bool, str | None]:
    products: list[dict] = []
    for page_no in range(1, MAX_PRODUCT_PAGES + 1):
        url = f"https://{host}/products.json?limit={PRODUCTS_PAGE_SIZE}" + (f"&page={page_no}" if page_no > 1 else "")
        try:
            resp = await page.goto(url, wait_until="domcontentloaded", timeout=20000)
            body = await resp.text() if resp else ""
            batch, err = _parse_products_payload(resp.status if resp else None, body)
        except Exception as exc:
            batch, err = None, short_error(exc)
        if batch is None:
            if page_no == 1:
                return None, False, err
            return products, True, None
        products.extend(batch)
        if len(batch) < PRODUCTS_PAGE_SIZE:
            return products, False, None
    return products, True, None


async def _json_in_browser(page, url: str):
    try:
        resp = await page.goto(url, wait_until="domcontentloaded", timeout=15000)
        if resp and resp.status == 200:
            return json.loads(await resp.text())
    except Exception:
        pass
    return None


async def _title(page) -> str:
    try:
        return (await page.title()) or ""
    except Exception:
        return ""


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #
def _set_price_stats(sig: CatalogSignals, prices: list[float]) -> None:
    prices = [p for p in prices if p and p > 0]
    sig.price_sample_size = len(prices)
    if not prices:
        return
    sig.price_min = round(min(prices), 2)
    sig.price_median = round(statistics.median(prices), 2)
    sig.price_max = round(max(prices), 2)


def _to_float(value) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return _parse_price(value)


def _parse_price(value) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    s = re.sub(r"[^\d.,]", "", str(value))
    if not s:
        return None
    if "," in s and "." in s:
        s = s.replace(",", "")
    elif "," in s:
        head, _, tail = s.rpartition(",")
        s = f"{head.replace(',', '')}.{tail}" if len(tail) == 2 else s.replace(",", "")
    try:
        return float(s)
    except ValueError:
        return None


def _parse_dt(value) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)

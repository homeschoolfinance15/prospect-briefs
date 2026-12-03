"""Ad activity from public ad libraries (free, no API token, no login).

Meta Ad Library
  1. Search active US ads for the brand (exact phrase, then plain keyword, then the domain) and pick
     the Facebook page whose name matches the brand or whose ads link to the brand's domain.
  2. Load that page's own active ads (``view_all_page_id``), scrolling up to ``META_MAX_CARDS``.
  The Ad Library embeds each ad as JSON (start date, display format, landing URL, copy), both in the
  server-rendered HTML and in the GraphQL responses that load more cards on scroll. Those are parsed,
  not the visible text.

Google Ads Transparency Center
  Loads ``?region=US&domain=<domain>`` and reads the SearchCreatives response the page makes (ad count
  range, the first 40 creatives with advertiser, format and first/last shown). Exact counts per format
  and per platform come from the same endpoint with one filter each (page size 1).

Counts only: neither library publishes spend for commercial ads in the US, so counts are a proxy for
activity. ``collect_ad_activity`` never raises; anything missing becomes a data gap.
"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import re
import statistics
import time
from collections import Counter
from datetime import date, datetime, timezone
from urllib.parse import quote, quote_plus, unquote, urlparse

from schemas import AdActivity, GoogleAdActivity, GoogleAdvertiser, MetaAd, MetaAdActivity

from .common import browser_context, make_http_client, registrable_domain, short_error, strip_www

log = logging.getLogger(__name__)

META_SEARCH_URL = (
    "https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US"
    "&q={q}&search_type={mode}&media_type=all"
)
META_PAGE_URL = (
    "https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US"
    "&view_all_page_id={pid}&search_type=page&media_type=all"
)
GOOGLE_URL = "https://adstransparency.google.com/?region=US&domain={domain}"
GOOGLE_REGION_US = 2840
GOOGLE_FORMATS = {1: "text", 2: "image", 3: "video"}
GOOGLE_PLATFORMS = {"search": 3, "youtube": 5, "shopping": 4}

META_MAX_CARDS = 100
META_MAX_SCROLLS = 10
AD_TEXT_CHARS = 350
LONGEST_COUNT = 5

LOGIN_MARKERS = ("log in to facebook", "you must log in", "log into facebook", "create new account")
AMAZON_HOST_RE = re.compile(
    r"(^|\.)(amazon\.(com|ca|co\.uk|de|fr|it|es|com\.au|com\.mx|co\.jp|in|nl|se|pl|com\.br)|amzn\.to|a\.co)$"
)
OFFER_PATTERNS: dict[str, re.Pattern] = {
    "% off": re.compile(r"\b\d{1,2}\s?%\s?off\b", re.I),
    "$ off": re.compile(r"\$\s?\d+(?:\.\d{2})?\s?off\b", re.I),
    "free shipping": re.compile(r"\bfree\s+(?:shipping|delivery)\b", re.I),
    "BOGO / buy X get Y": re.compile(r"\bbogo\b|\bbuy\s+(?:one|two|\d)\s*,?\s*get\s+(?:one|two|\d)", re.I),
    "subscribe & save": re.compile(r"\bsubscribe\s*(?:&|and|\+)\s*save\b", re.I),
    "free gift": re.compile(r"\bfree\s+gift\b", re.I),
    "discount code": re.compile(r"\b(?:use|with|promo|discount|coupon)\s+code\b", re.I),
    "sale": re.compile(r"\bsale\b", re.I),
}
_SCRIPT_JSON_RE = re.compile(r'<script type="application/json"[^>]*>(.*?)</script>', re.S)
_RESULTS_TEXT_RE = re.compile(r"~?[\d,]+\s+results?\b")


# --------------------------------------------------------------------------- #
# Public entry point
# --------------------------------------------------------------------------- #
async def collect_ad_activity(brand_name: str, domain: str, *, timeout_s: float = 150.0) -> AdActivity:
    """Meta Ad Library + Google Ads Transparency Center for one brand, in one low-memory browser."""
    t0 = time.monotonic()
    out = AdActivity()
    brand = (brand_name or "").strip()
    root = registrable_domain(strip_www(domain or ""))
    final = await _resolve_root(root)
    if final and final != root:
        out.meta.redirected_from = root
        out.meta.notes.append(f"{root} redirects to {final}; searched and matched ads by {final}.")
        root = final
    try:
        await asyncio.wait_for(_run(out, brand, root), timeout=timeout_s)
    except TimeoutError:
        out.data_gaps.append(f"ads: ad-library lookups exceeded {timeout_s:.0f}s")
    except Exception as exc:
        log.exception("ad activity failed")
        out.data_gaps.append(f"ads: browser session failed ({short_error(exc)})")
    if out.meta.outcome == "not_run":
        out.meta.data_gaps.append("ads: Meta Ad Library lookup did not run")
    if out.google.status == "unavailable" and not out.google.data_gaps:
        out.google.data_gaps.append("ads: Google Ads Transparency Center lookup did not finish")
    out.data_gaps = [*out.meta.data_gaps, *out.google.data_gaps, *out.data_gaps]
    out.duration_s = round(time.monotonic() - t0, 2)
    return out


async def _resolve_root(root: str) -> str | None:
    """Registrable domain the site ends up on after redirects (tryfi.com -> fitracking.com), or None."""
    if not root:
        return None
    try:
        async with make_http_client(timeout_s=8.0) as client:
            r = await client.get(f"https://{root}/")
            host = r.url.host or ""
        return registrable_domain(strip_www(host)) if host else None
    except Exception:
        return None


async def _run(out: AdActivity, brand: str, root: str) -> None:
    async with browser_context() as (_browser, ctx):
        page = await ctx.new_page()
        t = time.monotonic()
        try:
            await _meta(page, out.meta, brand, root)
        except Exception as exc:
            log.exception("meta ad library failed")
            out.meta.outcome = "error"
            out.meta.data_gaps.append(f"ads: Meta Ad Library failed ({short_error(exc)})")
        out.meta.duration_s = round(time.monotonic() - t, 2)
        _set_meta_status(out.meta)

        await _pause(page)
        t = time.monotonic()
        try:
            await _google(page, out.google, root)
        except Exception as exc:
            log.exception("google transparency failed")
            out.google.data_gaps.append(f"ads: Google Ads Transparency Center failed ({short_error(exc)})")
        out.google.duration_s = round(time.monotonic() - t, 2)


async def _pause(page, lo_ms: int = 1500, hi_ms: int = 2600) -> None:
    """Pacing between page loads on the same site."""
    await page.wait_for_timeout(random.randint(lo_ms, hi_ms))


# --------------------------------------------------------------------------- #
# Meta Ad Library
# --------------------------------------------------------------------------- #
class _Harvest:
    """Collects ad records and result counts from Ad Library JSON (SSR scripts and GraphQL responses)."""

    def __init__(self) -> None:
        self.ads: dict[str, dict] = {}
        self.counts: list[int] = []
        self.captcha = False

    def walk(self, o, depth: int = 0) -> None:
        if depth > 200:
            return
        if isinstance(o, dict):
            if "ad_archive_id" in o and isinstance(o.get("snapshot"), dict):
                self.ads.setdefault(str(o["ad_archive_id"]), o)
            src = o.get("search_results_connection")
            if isinstance(src, dict) and isinstance(src.get("count"), int):
                self.counts.append(src["count"])
            if o.get("xfb_ad_library_is_captcha_required") is True:
                self.captcha = True
            for v in o.values():
                self.walk(v, depth + 1)
        elif isinstance(o, list):
            for v in o:
                self.walk(v, depth + 1)

    def feed_json(self, s: str) -> None:
        try:
            self.walk(json.loads(s))
        except Exception:
            pass

    def feed_html(self, html: str) -> None:
        for m in _SCRIPT_JSON_RE.finditer(html or ""):
            if "ad_archive_id" in m.group(1) or "search_results_connection" in m.group(1):
                self.feed_json(m.group(1))

    def feed_lines(self, text: str) -> None:
        for line in (text or "").splitlines():
            line = line.strip()
            if line.startswith("{"):
                self.feed_json(line)


async def _load_meta(page, url: str, *, max_cards: int = 0) -> tuple[_Harvest, str]:
    """Load an Ad Library URL; with ``max_cards`` scroll until that many ads (or no growth)."""
    h = _Harvest()
    pending: list[asyncio.Task] = []

    async def read(resp) -> None:
        try:
            h.feed_lines(await resp.text())
        except Exception:
            pass

    def on_response(resp) -> None:
        if "/api/graphql" in resp.url:
            pending.append(asyncio.ensure_future(read(resp)))

    page.on("response", on_response)
    try:
        try:
            # The Ad Library sometimes answers the document with HTTP 403 and still renders client-side.
            await page.goto(url, wait_until="domcontentloaded", timeout=30000)
        except Exception as exc:
            log.info("ad library navigation: %s", short_error(exc))
        await page.wait_for_timeout(3500)
        try:
            h.feed_html(await page.content())
        except Exception:
            pass
        if max_cards:
            stalls = 0
            for _ in range(META_MAX_SCROLLS):
                if len(h.ads) >= max_cards or (h.counts and len(h.ads) >= h.counts[0]):
                    break
                before = len(h.ads)
                try:
                    await page.evaluate("() => window.scrollTo(0, (document.body || document.documentElement).scrollHeight)")
                except Exception:
                    pass
                await page.wait_for_timeout(1800)
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)
                stalls = stalls + 1 if len(h.ads) == before else 0
                if stalls >= 2:
                    break
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        try:
            text = await page.inner_text("body", timeout=5000)
        except Exception:
            text = ""
    finally:
        page.remove_listener("response", on_response)
    return h, text


async def _meta(page, sig: MetaAdActivity, brand: str, root: str) -> None:
    if not brand and not root:
        sig.outcome = "error"
        sig.data_gaps.append("ads: no brand name or domain to search the Meta Ad Library")
        return

    # Tried in order until one finds a page. Short or generic names ("Fi") return thousands of unrelated ads,
    # so the domain's first label ("fitracking") is searched too, and early when the name is short.
    label = root.split(".")[0] if root else ""
    short = len(re.sub(r"[^a-z0-9]", "", brand.lower())) < 4
    searches: list[tuple[str, str]] = []
    if brand:
        searches.append(("keyword_exact_phrase", f'"{brand}"'))
    if label and short:
        searches.append(("keyword_unordered", label))
    if brand:
        searches.append(("keyword_unordered", brand))
    if root:
        searches.append(("keyword_exact_phrase", f'"{root}"'))
    if label and not short and _norm(label) != _norm(brand):
        searches.append(("keyword_unordered", label))

    best: dict | None = None
    rejected: dict[str, str] = {}
    fallback_cards: list[dict] = []
    for i, (mode, query) in enumerate(searches):
        if i:
            await _pause(page)
        url = META_SEARCH_URL.format(q=quote_plus(query), mode=mode)
        h, text = await _load_meta(page, url)
        if _blocked(sig, h, text, url):
            return
        total = h.counts[0] if h.counts else None
        sig.searches.append(f"{query} ({mode.replace('keyword_', '').replace('_', ' ')}): {total if total is not None else '?'} results")
        ads = list(h.ads.values())
        pages = group_pages(ads, brand, root)
        for p in pages:
            if p["confidence"] == 0 and p["id"] not in rejected:
                rejected[p["id"]] = (
                    f"{p['name']} ({p['id']}): name matches, but all {p['cards']} of its ads in the search link to "
                    f"{', '.join(p['other_domains'][:3])}, not {root}"
                )
        usable = [p for p in pages if p["confidence"] >= 1]
        if usable:
            best = usable[0]
            sig.other_matching_pages = [f"{p['name']} ({p['id']})" for p in usable[1:5]]
            fallback_cards = [a for a in ads if _page_id(a) == best["id"]]
            break

    for why in list(rejected.values())[:3]:
        sig.notes.append(f"Not counted: {why}.")
    if not best:
        sig.outcome = "no_ads_found"
        sig.data_gaps.append(
            f"ads: no active US Meta ads from a page matching '{brand or root}' "
            f"({'; '.join(sig.searches) or 'no searches ran'})"
            + (f"; not counted: {len(rejected)} page(s) whose name matches but whose ads link elsewhere" if rejected else "")
        )
        return

    sig.page_id, sig.page_name, sig.page_url = best["id"], best["name"], best["uri"]
    sig.page_match = best["why"]

    await _pause(page)
    page_url = META_PAGE_URL.format(pid=best["id"])
    h, text = await _load_meta(page, page_url, max_cards=META_MAX_CARDS)
    if _blocked(sig, h, text, page_url):
        if fallback_cards:  # keep what the search already showed
            sig.outcome = "advertiser_cards_only"
            _summarize(sig, fallback_cards, root)
            sig.data_gaps.append(f"ads: used {len(fallback_cards)} matching cards from the search instead of the page view")
        return
    own = [a for a in h.ads.values() if _page_id(a) == best["id"]][:META_MAX_CARDS]
    if own:
        sig.page_name = page_display_name(own, brand) or sig.page_name
    sig.library_url = page_url
    if h.counts:
        sig.active_ads_reported = h.counts[0]
    m = _RESULTS_TEXT_RE.search(text)
    sig.active_ads_reported_text = m.group(0) if m else None
    if own:
        sig.outcome = "page_found"
        _summarize(sig, own, root)
    elif fallback_cards:
        sig.outcome = "advertiser_cards_only"
        sig.data_gaps.append(
            f"ads: the page view for {best['name']} ({best['id']}) returned no ad cards; "
            f"used {len(fallback_cards)} advertiser-matched cards from the search"
        )
        _summarize(sig, fallback_cards, root)
    elif sig.active_ads_reported == 0:
        sig.outcome = "page_no_active_ads"
        sig.notes.append(f"The Ad Library lists 0 active US ads for {best['name']} ({best['id']}).")
    else:
        sig.outcome = "no_ads_found"
        sig.data_gaps.append(f"ads: the page view for {best['name']} ({best['id']}) returned no active ad cards")


def _blocked(sig: MetaAdActivity, h: _Harvest, text: str, url: str) -> bool:
    low = (text or "").lower()
    if h.captcha:
        sig.outcome = "blocked"
        sig.library_url = url
        sig.data_gaps.append("ads: Meta Ad Library asked for a captcha; ad data unavailable")
        return True
    if not h.ads and not h.counts and any(m in low for m in LOGIN_MARKERS) and "results" not in low:
        sig.outcome = "blocked"
        sig.library_url = url
        sig.data_gaps.append("ads: Meta Ad Library showed a login wall; ad data unavailable")
        return True
    if not text.strip() and not h.ads and not h.counts:
        sig.outcome = "blocked"
        sig.library_url = url
        sig.data_gaps.append("ads: Meta Ad Library page rendered nothing")
        return True
    return False


def _page_id(a: dict) -> str | None:
    pid = a.get("page_id") or (a.get("snapshot") or {}).get("page_id")
    return str(pid) if pid else None


def group_pages(ads: list[dict], brand: str, root: str) -> list[dict]:
    """Pages in a search result that match the brand (by name or by ads linking to the brand's domain), best first.

    confidence 2: some of its ads link to the brand's domain; 1: name match and not every ad links to another
    site; 0: name match but every ad links to another site (likely a different company with a similar name)."""
    groups: dict[str, dict] = {}
    for a in ads:
        pid = _page_id(a)
        if not pid:
            continue
        snap = a.get("snapshot") or {}
        g = groups.setdefault(
            pid,
            {
                "id": pid,
                "uri": None,
                "ads": [],
                "cards": 0,
                "domain_hits": 0,
                "other_hits": 0,
                "other_domains": [],
            },
        )
        g["cards"] += 1
        g["ads"].append(a)
        host = _landing_domain(snap)
        kind = _landing_kind(host, root)
        if root and kind == "brand":
            g["domain_hits"] += 1
        elif kind == "other" and host and not _is_meta_host(host):
            g["other_hits"] += 1
            if registrable_domain(host) not in g["other_domains"]:
                g["other_domains"].append(registrable_domain(host))
    out = []
    for g in groups.values():
        g["name"] = page_display_name(g["ads"], brand) or "?"
        g["uri"] = next((u for u in (_names(a)[2] for a in g["ads"]) if u), None)
        g["name_match"] = any(advertiser_matches(n, brand) for a in g["ads"] for n in _names(a)[:2] if n)
        if not (g["name_match"] or g["domain_hits"]):
            continue
        g["confidence"] = 2 if g["domain_hits"] else (1 if g["other_hits"] < g["cards"] else 0)
        parts = []
        if g["name_match"]:
            parts.append(f"page name '{g['name']}' matches '{brand}'")
        if g["domain_hits"]:
            parts.append(f"{g['domain_hits']} of its {g['cards']} ads in the search link to {root}")
        elif root:
            parts.append(f"none of its {g['cards']} ads in the search link to {root}")
        g["why"] = "; ".join(parts)
        out.append(g)
    return sorted(out, key=lambda g: (-g["confidence"], not g["name_match"], -g["domain_hits"], -g["cards"]))


def _names(a: dict) -> tuple[str | None, str | None, str | None]:
    """(page name on the ad record, page name on the creative, page profile URL). They differ on partnership
    ads, where the creative carries the creator's name."""
    snap = a.get("snapshot") or {}
    top = a.get("page_name") if isinstance(a.get("page_name"), str) else None
    sn = snap.get("page_name") if isinstance(snap.get("page_name"), str) else None
    uri = snap.get("page_profile_uri") if isinstance(snap.get("page_profile_uri"), str) else None
    return top, sn, uri


def page_display_name(ads: list[dict], brand: str) -> str | None:
    """A page's name from its ads: a name matching the brand first, else the most common record-level name,
    else the most common creative-level name (creative names can be a creator's on partnership ads)."""
    tops = Counter(n for a in ads for n in [_names(a)[0]] if n)
    snaps = Counter(n for a in ads for n in [_names(a)[1]] if n)
    for n, _ in (tops + snaps).most_common():
        if advertiser_matches(n, brand):
            return n
    if tops:
        return tops.most_common(1)[0][0]
    return snaps.most_common(1)[0][0] if snaps else None


def advertiser_matches(advertiser: str | None, brand: str) -> bool:
    """Whole-word match: the brand equals a run of consecutive words in the page name, or the reverse.
    "Magic Spoon" matches "Magic Spoon Cereal" and "MagicSpoon"; "Bug Knit" does not match "SnugBug-Knits"."""
    a, b = _words(advertiser or ""), _words(brand)
    if not a or not b:
        return False
    ja, jb = "".join(a), "".join(b)
    return _is_word_run(a, jb) or (len(ja) >= 4 and _is_word_run(b, ja))


def _words(s: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", s.lower())


def _is_word_run(words: list[str], target: str) -> bool:
    for i in range(len(words)):
        acc = ""
        for w in words[i:]:
            acc += w
            if acc == target:
                return True
            if len(acc) >= len(target):
                break
    return False


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def _landing_domain(snap: dict) -> str | None:
    links = [snap.get("link_url")] + [c.get("link_url") for c in snap.get("cards") or [] if isinstance(c, dict)]
    for link in links:
        if isinstance(link, str) and link.strip():
            host = urlparse(link.strip() if "://" in link else f"https://{link.strip()}").hostname
            if host and "." in host:
                return strip_www(host.lower())
    caption = snap.get("caption")
    if isinstance(caption, str):
        c = caption.strip().lower().rstrip(".…")
        host = urlparse(c if "://" in c else f"https://{c}").hostname
        if host and re.fullmatch(r"[a-z0-9.-]+\.[a-z]{2,}", host):
            return strip_www(host)
    return None


META_OWNED = ("facebook.com", "fb.com", "fb.me", "m.me", "instagram.com", "messenger.com", "whatsapp.com", "wa.me")


def _is_meta_host(host: str) -> bool:
    return any(host == d or host.endswith("." + d) for d in META_OWNED)


def _landing_kind(host: str | None, root: str) -> str:
    if not host:
        return "none"
    if root and registrable_domain(host) == root:
        return "brand"
    if AMAZON_HOST_RE.search(host):
        return "amazon"
    return "other"


def _ad_text(snap: dict) -> str:
    parts: list[str] = []
    body = (snap.get("body") or {}).get("text") if isinstance(snap.get("body"), dict) else None
    for v in (body, snap.get("title"), snap.get("link_description")):
        if isinstance(v, str) and v.strip() and "{{" not in v:
            parts.append(v.strip())
    if not parts:
        for c in snap.get("cards") or []:
            if not isinstance(c, dict):
                continue
            for v in (c.get("body"), c.get("title")):
                if isinstance(v, str) and v.strip() and "{{" not in v:
                    parts.append(v.strip())
            if parts:
                break
    return re.sub(r"\s+", " ", " | ".join(parts)).strip()


def _offer_text(snap: dict) -> str:
    """All copy on the ad, including every carousel card, for offer-term matching."""
    bits = [_ad_text(snap)]
    for c in snap.get("cards") or []:
        if isinstance(c, dict):
            bits += [str(c.get(k) or "") for k in ("body", "title", "link_description")]
    return " ".join(bits)


def to_meta_ad(a: dict, root: str, today: date) -> MetaAd:
    snap = a.get("snapshot") or {}
    started = _unix_date(a.get("start_date"))
    host = _landing_domain(snap)
    plats = a.get("publisher_platform") or []
    return MetaAd(
        library_id=str(a.get("ad_archive_id")),
        started_on=started.isoformat() if started else None,
        days_running=(today - started).days if started else None,
        format=snap.get("display_format") or None,
        landing_domain=host,
        landing_kind=_landing_kind(host, root),  # type: ignore[arg-type]
        platforms=[str(p) for p in plats if p] if isinstance(plats, list) else [],
        versions=a.get("collation_count") if isinstance(a.get("collation_count"), int) else None,
        text=_ad_text(snap)[:AD_TEXT_CHARS],
    )


def _unix_date(v) -> date | None:
    try:
        return datetime.fromtimestamp(int(v), tz=timezone.utc).date() if v else None
    except (TypeError, ValueError, OSError):
        return None


def _summarize(sig: MetaAdActivity, ads: list[dict], root: str) -> None:
    today = datetime.now(timezone.utc).date()
    parsed = [to_meta_ad(a, root, today) for a in ads]
    sig.cards_parsed = len(parsed)
    days = [p.days_running for p in parsed if p.days_running is not None]
    if days:
        sig.new_last_30d = sum(1 for d in days if d < 30)
        sig.median_days_running = float(statistics.median(days))
        sig.age_buckets = {
            "<30d": sum(1 for d in days if d < 30),
            "30-89d": sum(1 for d in days if 30 <= d < 90),
            "90-179d": sum(1 for d in days if 90 <= d < 180),
            "180d+": sum(1 for d in days if d >= 180),
        }
    sig.formats = dict(Counter(p.format or "unknown" for p in parsed).most_common())
    sig.platforms = dict(Counter(pl for p in parsed for pl in p.platforms).most_common())
    split = Counter(p.landing_kind for p in parsed)
    sig.landing_split = {k: split.get(k, 0) for k in ("brand", "amazon", "other", "none")}
    sig.landing_domains = dict(Counter(p.landing_domain for p in parsed if p.landing_domain).most_common(8))
    offers: Counter[str] = Counter()
    for a in ads:
        text = _offer_text(a.get("snapshot") or {})
        for name, rx in OFFER_PATTERNS.items():
            if rx.search(text):
                offers[name] += 1
    sig.offers = {k: offers[k] for k in OFFER_PATTERNS if offers[k]}

    picked: list[MetaAd] = []
    seen: set[str] = set()
    for p in sorted((p for p in parsed if p.days_running is not None), key=lambda p: -(p.days_running or 0)):
        key = _norm(p.text)[:60] or p.library_id
        if key in seen:
            continue
        seen.add(key)
        picked.append(p)
        if len(picked) >= LONGEST_COUNT:
            break
    sig.longest_running = picked

    if sig.active_ads_reported is not None and sig.active_ads_reported > len(parsed):
        sig.notes.append(
            f"Ages, formats, landing domains and offers are over the {len(parsed)} ads parsed, "
            f"of {sig.active_ads_reported} the Ad Library reports for the page."
        )
    sig.notes.append(
        "Start dates are the ones the Ad Library shows; relaunched, duplicated and dynamic-creative (DCO) ads count as new."
    )
    sig.notes.append("Active ads in the US Ad Library on the collection date. The Ad Library shows no spend for these ads.")


def _set_meta_status(sig: MetaAdActivity) -> None:
    if (sig.outcome == "page_found" and sig.cards_parsed) or sig.outcome == "page_no_active_ads":
        sig.status = "ok"
    elif sig.outcome == "advertiser_cards_only" and sig.cards_parsed:
        sig.status = "partial"
    else:
        sig.status = "unavailable"


# --------------------------------------------------------------------------- #
# Google Ads Transparency Center
# --------------------------------------------------------------------------- #
_COUNT_JS = """async ([url, body]) => {
  try {
    const r = await fetch(url, {method: 'POST', credentials: 'include', body,
      headers: {'content-type': 'application/x-www-form-urlencoded', 'x-same-domain': '1'}});
    return [r.status, await r.text()];
  } catch (e) { return [0, String(e)]; }
}"""


async def _google(page, sig: GoogleAdActivity, root: str) -> None:
    if not root:
        sig.data_gaps.append("ads: no domain for the Google Ads Transparency Center")
        return
    sig.domain = root
    sig.url = GOOGLE_URL.format(domain=root)
    captured: list[tuple[str, str | None]] = []
    bodies: list[str] = []
    pending: list[asyncio.Task] = []

    async def read(resp) -> None:
        try:
            bodies.append(await resp.text())
        except Exception:
            pass

    def on_response(resp) -> None:
        if "SearchService/SearchCreatives" in resp.url:
            captured.append((resp.url, resp.request.post_data))
            pending.append(asyncio.ensure_future(read(resp)))

    page.on("response", on_response)
    try:
        try:
            await page.goto(sig.url, wait_until="domcontentloaded", timeout=30000)
        except Exception as exc:
            sig.data_gaps.append(f"ads: Google Ads Transparency Center did not load ({short_error(exc)})")
            return
        for _ in range(16):  # up to ~8 s for the first search response
            if bodies:
                break
            await page.wait_for_timeout(500)
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
        await page.wait_for_timeout(800)
        try:
            text = await page.inner_text("body", timeout=5000)
        except Exception:
            text = ""
    finally:
        page.remove_listener("response", on_response)

    m = re.search(r"(~?[\d][\d,.]*\s?[KkMm]?\+?)\s+ads?\b", text[text.find(root):] if root in text else text)
    sig.ad_count_text = m.group(0) if m else None
    if not bodies:
        sig.data_gaps.append(
            "ads: Google Ads Transparency Center made no ad search for the domain"
            + (f" (page showed {sig.ad_count_text})" if sig.ad_count_text else "")
        )
        return

    data = _json_or_empty(bodies[0])
    items = data.get("1") if isinstance(data.get("1"), list) else []
    sig.ad_count_min, sig.ad_count_max = _int(data.get("4")), _int(data.get("5"))
    if not items and sig.ad_count_min is None:
        sig.ad_count_min = sig.ad_count_max = 0
    sig.sample_size = len(items)
    sig.status = "ok"

    names = Counter(str(x.get("12")) for x in items if x.get("12"))
    sig.advertisers = [GoogleAdvertiser(name=n, verified=_verified(text, n), ads_in_sample=c) for n, c in names.most_common(8)]
    last = [_int((x.get("7") or {}).get("1")) for x in items]
    first = [_int((x.get("6") or {}).get("1")) for x in items]
    last = [v for v in last if v]
    first = [v for v in first if v]
    if last:
        sig.last_shown = _unix_date(max(last)).isoformat()  # type: ignore[union-attr]
    if first:
        sig.first_shown_in_sample = _unix_date(min(first)).isoformat()  # type: ignore[union-attr]

    if not items:
        sig.notes.append(f"No ads pointing to {root} in the US.")
        return

    # Exact counts per format and per platform: same request, one filter each, one result per page.
    rpc_url = captured[0][0] if captured else "https://adstransparency.google.com/anji/_/rpc/SearchService/SearchCreatives?authuser="
    base = _base_query(captured[0][1] if captured else None, root)
    for code, name in GOOGLE_FORMATS.items():
        sig.formats[name], approx = await _filtered_count(page, rpc_url, base, {"4": code})
        if approx:
            sig.approximate.append(name)
    for name, code in GOOGLE_PLATFORMS.items():
        sig.platforms[name], approx = await _filtered_count(page, rpc_url, base, {"14": [code]})
        if approx:
            sig.approximate.append(name)
    if sig.approximate:
        sig.notes.append(
            f"The Transparency Center gives a range for {', '.join(sig.approximate)}; the upper end is shown as ~N, as on its site."
        )
    missing = [k for k, v in {**sig.formats, **sig.platforms}.items() if v is None]
    if missing:
        sig.data_gaps.append(f"ads: Google count not returned for {', '.join(missing)}")
    if len(names) > 1:
        sig.notes.append(
            f"{len(names)} advertiser accounts among the first {len(items)} ads; the Transparency Center lists every "
            f"account with ads pointing to {root}."
        )


def _base_query(post_data: str | None, root: str) -> dict:
    """The page's own SearchCreatives request (region, domain), reused for the filtered counts."""
    q = None
    if post_data and post_data.startswith("f.req="):
        try:
            q = json.loads(unquote(post_data[len("f.req="):]))
        except Exception:
            q = None
    if not isinstance(q, dict) or not isinstance(q.get("3"), dict):
        q = {"2": 40, "3": {"8": [GOOGLE_REGION_US], "12": {"1": root, "2": True}}, "7": {"1": 1, "2": 0, "3": GOOGLE_REGION_US}}
    return q


async def _filtered_count(page, url: str, base: dict, filt: dict) -> tuple[int | None, bool]:
    """(count, approximate). The endpoint returns a range; equal ends mean an exact count."""
    q = {**base, "2": 1, "3": {**base["3"], **filt}}
    q.pop("4", None)  # pagination token, if any
    await page.wait_for_timeout(random.randint(300, 600))
    try:
        status, body = await page.evaluate(_COUNT_JS, [url, "f.req=" + quote(json.dumps(q, separators=(",", ":")))])
    except Exception:
        return None, False
    if status != 200:
        return None, False
    data = _json_or_empty(body)
    if not data:
        return (0 if body.strip() == "{}" else None), False
    lo, hi = _int(data.get("4")), _int(data.get("5"))
    if lo is not None and lo == hi:
        return lo, False
    return (hi if hi is not None else lo), True


def _verified(text: str, name: str) -> bool | None:
    i = text.find(name)
    if i < 0:
        return None
    return text[i + len(name): i + len(name) + 20].strip().lower().startswith("verified")


def _json_or_empty(s: str) -> dict:
    try:
        d = json.loads(s)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _int(v) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


# --------------------------------------------------------------------------- #
# Plain-language facts (used by progress messages, the CLI and batch CSV)
# --------------------------------------------------------------------------- #
def amazon_share(sig: MetaAdActivity) -> float | None:
    n = sum(sig.landing_split.values())
    return round(100 * sig.landing_split.get("amazon", 0) / n, 1) if n else None


def summary_line(a: AdActivity) -> str:
    m, g = a.meta, a.google
    if m.outcome in ("page_found", "advertiser_cards_only"):
        reported = m.active_ads_reported if m.active_ads_reported is not None else m.cards_parsed
        meta = f"Meta: {reported} active ads ({m.page_name})"
        if m.new_last_30d is not None:
            meta += f", {m.new_last_30d} of {m.cards_parsed} parsed started in the last 30 days"
        share = amazon_share(m)
        if share is not None:
            meta += f", {share:g}% link to Amazon"
    elif m.outcome == "page_no_active_ads":
        meta = f"Meta: 0 active ads ({m.page_name})"
    elif m.outcome == "no_ads_found":
        meta = "Meta: no page matching the brand or domain found"
    else:
        meta = f"Meta: unavailable ({m.outcome})"
    if g.status == "ok":
        count = g.ad_count_text or (f"{g.ad_count_min}-{g.ad_count_max} ads" if g.ad_count_min != g.ad_count_max else f"{g.ad_count_max or 0} ads")
        goog = f"Google: {count} pointing to {g.domain}"
    else:
        goog = "Google: unavailable"
    return f"{meta}; {goog}"

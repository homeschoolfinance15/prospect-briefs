"""Amazon search for the brand's own name: who holds the sponsored slots when a shopper searches it.

One logged-out search on amazon.com (page 1), in the same low-memory headless browser as the other steps.

  1. Find the brand on Amazon: a product the brand's own site links to (ASIN, amzn.to link), else the first
     search result whose card shows the brand. One product page confirms the Amazon brand name from its byline
     ("Visit the X Store", "Brand: X"). No confirmation -> the brand name stays "unconfirmed".
  2. Read every result on page 1 in page order (sponsored or not), plus the Sponsored Brands banner at the top,
     sponsored video units, sponsored carousels and the "Brands related to your search" unit.
  3. Classify each slot: the brand's own, a competitor's, or unknown. A brand counts as the same only when the
     names are equal as whole words ("Pit Viper" is not "Pit Viper Lights"). Unclear sponsored slots get up to
     ``MAX_BYLINE_CHECKS`` product-page lookups; the rest stay "unknown".

Facts only: one search at one moment, from one location. Sponsored slots rotate and no spend or bids are visible.
Captcha / robot-check / error pages set outcome "blocked" and stop. ``collect_amazon_search`` never raises.
At most ``MAX_PAGE_LOADS`` page loads per brand, 2-4 s apart.
"""

from __future__ import annotations

import asyncio
import logging
import random
import re
import time
from collections import OrderedDict
from datetime import datetime, timezone
from urllib.parse import quote_plus
from zoneinfo import ZoneInfo

from schemas import AmazonCompetitor, AmazonSearch, AmazonSignals, AmazonSlot

from .common import browser_context, short_error

log = logging.getLogger(__name__)

SEARCH_URL = "https://www.amazon.com/s?k={q}"
PRODUCT_URL = "https://www.amazon.com/dp/{asin}"
MAX_PAGE_LOADS = 5
MAX_BYLINE_CHECKS = 3
ET = ZoneInfo("America/New_York")

ASIN_RE = re.compile(r"^[A-Z0-9]{10}$")
BLOCK_MARKERS = (
    "enter the characters you see below",
    "sorry, we just need to make sure you're not a robot",
    "to discuss automated access to amazon data",
    "type the characters you see in this image",
)
ERROR_MARKERS = ("sorry! something went wrong", "sorry, something went wrong")
GENERIC_TAIL = {"store", "official", "shop", "inc", "llc", "co", "company", "brand", "us", "usa"}

# --------------------------------------------------------------------------- #
# Page extraction (runs in the page; returns raw facts, classified in Python)
# --------------------------------------------------------------------------- #
SEARCH_JS = r"""() => {
  const txt = e => (e ? (e.innerText || e.textContent || '') : '').replace(/\s+/g, ' ').trim();
  const isAsin = a => /^[A-Z0-9]{10}$/.test(a || '');
  const asinsIn = el => {
    const s = new Set();
    el.querySelectorAll('[data-asin], [data-csa-c-item-id]').forEach(x => {
      const a = x.getAttribute('data-asin') || (x.getAttribute('data-csa-c-item-id') || '').replace(/^amzn1\.asin\.(1:)?/, '');
      if (isAsin(a)) s.add(a);
    });
    (el.innerHTML.match(/\/dp\/([A-Z0-9]{10})/g) || []).forEach(m => s.add(m.slice(4)));
    return Array.from(s);
  };
  const shortAlts = el => {
    const seen = new Set(), out = [];
    el.querySelectorAll('img[alt]').forEach(i => {
      const a = (i.getAttribute('alt') || '').trim();
      if (!a || a.split(/\s+/).length > 5 || seen.has(a.toLowerCase())) return;
      seen.add(a.toLowerCase()); out.push(a);
    });
    return out;
  };
  const longAlts = el => Array.from(el.querySelectorAll('img[alt]')).map(i => (i.getAttribute('alt') || '').trim()).filter(a => a.split(/\s+/).length > 5);
  const card = el => {
    const recipe = el.querySelector('[data-cy="title-recipe"]') || el;
    const b = recipe.querySelector('.a-row.a-color-secondary h2, h2.a-size-mini');
    const t = recipe.querySelector('a h2[aria-label], h2[aria-label]') || recipe.querySelector('a h2, h2');
    let title = t ? (t.getAttribute('aria-label') || txt(t)) : null;
    if (title) title = title.replace(/^Sponsored Ad\s*[-–—:]\s*/i, '');
    let brand = b ? txt(b) : null;
    if (b && t === b) title = null;
    if (!title) { const al = longAlts(el); title = al.length ? al[0] : null; }
    return {
      asin: el.getAttribute('data-asin') || null,
      brand, title,
      sponsored: /(^|\s)AdHolder(\s|$)/.test(el.className) ||
        !!el.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text, .puis-sponsored-label-info-icon'),
    };
  };
  const sponsoredText = el => !!el.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text, [aria-label*="Sponsored"]') || /\bSponsored\b/.test(txt(el).slice(0, 400));
  const items = [], used = new Set();
  const unit = (kind, el) => {
    used.add(el);
    const it = {kind, text: txt(el).slice(0, 400), alts: shortAlts(el), titles: longAlts(el).slice(0, 4), asins: asinsIn(el).slice(0, 12), sponsored: true, cards: []};
    el.querySelectorAll('[data-asin]').forEach(c => { if (isAsin(c.getAttribute('data-asin'))) it.cards.push(card(c)); });
    items.push(it);
  };

  const top = document.querySelector('[data-cel-widget^="loom-desktop-top-slot"], [cel_widget_id^="loom-desktop-top-slot"]');
  if (top) unit('top_banner', top);

  const main = document.querySelector('.s-main-slot');
  const kids = main ? Array.from(main.children) : [];
  for (const el of kids) {
    if (top && (top.contains(el) || el.contains(top))) continue;
    const ct = el.getAttribute('data-component-type');
    if (ct === 's-search-result' && isAsin(el.getAttribute('data-asin'))) {
      items.push({kind: 'product', ...card(el)});
      continue;
    }
    if (!el.getAttribute('data-cel-widget') && !el.querySelector('[data-cel-widget]')) continue;
    const html = el.innerHTML;
    if (el.querySelector('[data-cel-widget^="MAIN-VIDEO_SINGLE_PRODUCT"], [data-component-type^="sbv-video"]')) { unit('video', el); continue; }
    if (el.querySelector('[data-cel-widget^="MAIN-ZUMA_OAM"]') || /ZUMA_OAM|Results from the web/.test(html.slice(0, 3000))) continue;  // off-Amazon listings, not ads
    // Sponsored Brands creatives (logo + headline + products) vs sponsored-product carousels in the same slots.
    if (/sb-themed-collection|multi-brand-creative|brand-footer-slot_hsa|sb-unified/.test(html)) { unit('brand_unit', el); continue; }
    if (sponsoredText(el) && asinsIn(el).length && (el.querySelector('[data-component-type="s-searchgrid-carousel"], .a-carousel') || /loom-desktop-inline-slot/.test(html))) { unit('carousel', el); continue; }
  }
  document.querySelectorAll('[data-cel-widget^="loom-desktop-brand-footer-slot"], [cel_widget_id^="loom-desktop-brand-footer-slot"], [data-cel-widget^="loom-desktop-inline-slot"], [cel_widget_id^="loom-desktop-inline-slot"]').forEach(el => {
    if (Array.from(used).some(u => u.contains(el) || el.contains(u))) return;
    unit('brand_unit', el);
  });

  return {
    title: document.title, url: location.href,
    location: (txt(document.querySelector('#glow-ingress-line1')) || '').replace(/^(Delivering|Deliver) to\s*/i, '') || null,
    head: txt(document.body).slice(0, 800),
    items,
  };
}"""

PRODUCT_JS = r"""() => {
  const txt = e => (e ? (e.innerText || e.textContent || '') : '').replace(/\s+/g, ' ').trim();
  const by = document.querySelector('#bylineInfo');
  const row = document.querySelector('tr.po-brand td.a-span9, tr.po-brand td:last-child, .po-brand .po-break-word');
  return {
    title: document.title, url: location.href, head: txt(document.body).slice(0, 800),
    byline: txt(by) || null, byline_href: by ? by.getAttribute('href') : null,
    brand_row: txt(row) || null,
    product_title: txt(document.querySelector('#productTitle')) || null,
  };
}"""


# --------------------------------------------------------------------------- #
# Public entry point
# --------------------------------------------------------------------------- #
async def collect_amazon_search(
    brand_name: str, site_amazon: AmazonSignals | None = None, *, domain: str | None = None, timeout_s: float = 110.0
) -> AmazonSearch:
    """``domain``: the site the brand's domain resolves to. A byline equal to its name confirms the Amazon brand
    after a rebrand (cocofloss.com -> cocolab.com, Amazon brand "Cocolab")."""
    t0 = time.monotonic()
    out = AmazonSearch(query=(brand_name or "").strip() or None)
    if not out.query:
        out.outcome = "error"
        out.data_gaps.append("amazon: no brand name to search")
        return out
    try:
        await asyncio.wait_for(_run(out, site_amazon, domain_label(domain)), timeout=timeout_s)
    except TimeoutError:
        out.data_gaps.append(f"amazon: search check exceeded {timeout_s:.0f}s")
        if out.outcome == "not_run":
            out.outcome = "error"
    except Exception as exc:
        log.exception("amazon search failed")
        out.data_gaps.append(f"amazon: browser session failed ({short_error(exc)})")
        if out.outcome == "not_run":
            out.outcome = "error"
    if out.outcome in ("found", "not_found"):
        out.status = "ok" if not out.data_gaps else "partial"
    out.duration_s = round(time.monotonic() - t0, 2)
    return out


class _Blocked(Exception):
    pass


async def _run(out: AmazonSearch, site: AmazonSignals | None, label: str | None) -> None:
    brand = out.query or ""
    async with browser_context() as (_browser, ctx):
        page = await ctx.new_page()

        async def load(url: str, js: str) -> dict:
            if out.pages_loaded:
                await page.wait_for_timeout(random.randint(2000, 4000))
            out.pages_loaded += 1
            resp = await page.goto(url, wait_until="domcontentloaded", timeout=40000)
            await page.wait_for_timeout(2500)
            data = await page.evaluate(js)
            reason = blocked_reason(data, resp.status if resp else None)
            if reason:
                raise _Blocked(reason)
            return data

        # Step 2 first: the search (step 1 falls back to its results).
        out.search_url = SEARCH_URL.format(q=quote_plus(brand))
        now = datetime.now(timezone.utc)
        out.searched_at = now.isoformat(timespec="seconds")
        out.searched_at_et = format_et(now)
        try:
            data = await load(out.search_url, SEARCH_JS)
        except _Blocked as b:
            _mark_blocked(out, f"search page: {b}")
            return
        out.location = data.get("location")
        out.slots = build_slots(data.get("items") or [])
        if not out.slots:
            out.outcome = "error"
            out.data_gaps.append("amazon: search page loaded but no results were readable")
            return

        # Step 1: the brand's Amazon name.
        names = [brand]
        page_brands = [s.brand for s in out.slots if s.brand and s.brand_source == "card"]
        classify(out.slots, names, page_brands)  # first pass, to pick a candidate result
        try:
            await _confirm_brand(out, site, brand, load, label)
        except _Blocked as b:
            _mark_blocked(out, f"product page: {b}", keep_search=True)
        if out.brand_confirmed and out.amazon_brand:
            names.append(out.amazon_brand)

        classify(out.slots, names, page_brands)

        # Step 3: bylines for unclear sponsored slots.
        if out.outcome != "blocked":
            try:
                await _check_unknown(out, names, load)
            except _Blocked as b:
                _mark_blocked(out, f"product page: {b}", keep_search=True)

        classify(out.slots, names, page_brands)
        summarize(out, names)
        unbranded = sum(1 for s in out.slots if s.sponsored and s.classification == "unknown" and not s.brand)
        related = sorted({s.brand for s in out.slots if s.sponsored and s.note and s.brand})
        if unbranded:
            out.notes.append(
                f"{unbranded} sponsored slot{'s' if unbranded != 1 else ''} left as unknown: no brand on the card and no "
                f"product page checked (at most {MAX_BYLINE_CHECKS} per search)."
            )
        if related:
            out.notes.append(
                f"Counted as unknown, not as competitors: {', '.join(related)} (the name starts with \"{brand}\"; "
                "a sub-brand or another company)."
            )
        if out.outcome != "blocked":
            out.outcome = "found" if (out.brand_confirmed or any(s.classification == "brand" for s in out.slots)) else "not_found"
        if out.outcome == "not_found":
            out.notes.append(f'No result or sponsored slot on page 1 is from a brand named "{brand}".')


def _mark_blocked(out: AmazonSearch, why: str, keep_search: bool = False) -> None:
    out.outcome = "blocked"
    out.data_gaps.append(f"amazon: blocked ({why}); stopped")
    if keep_search and out.slots:
        out.notes.append("Amazon blocked a product page after the search; the search results below were read before that.")


async def _confirm_brand(out: AmazonSearch, site: AmazonSignals | None, brand: str, load, label: str | None = None) -> None:
    site_asins = [a for a in (site.asins if site else []) if ASIN_RE.match(a)]
    links = list(site.store_links) if site else []
    stores = [l.replace(" (in page data)", "") for l in links if "/stores/" in l]
    if stores:
        out.store_url = "https://" + stores[0].lstrip("/")
    shorts = [l.replace(" (in page data)", "") for l in links if re.match(r"^(amzn\.to|a\.co)/", l)]

    tries: list[tuple[str, str, str | None]] = []
    if site_asins:
        tries.append((PRODUCT_URL.format(asin=site_asins[0]), "product linked from the brand's site", site_asins[0]))
    elif shorts:
        tries.append(("https://" + shorts[0], f"Amazon link on the brand's site ({shorts[0]})", None))
    first = next((s for s in out.slots if s.kind == "product" and not s.sponsored and s.classification == "brand"
                  and s.asin), None)
    if first and first.asin not in site_asins[:1]:
        how = "first search result showing the brand" if first.brand_source == "card" else "first search result titled with the brand"
        tries.append((PRODUCT_URL.format(asin=first.asin), how, first.asin))
    if not tries:
        out.brand_match = f'unconfirmed: the brand\'s site links to no Amazon product and no result on page 1 shows the brand "{brand}"'
        return

    seen: list[str] = []
    for url, how, asin in tries:
        if out.pages_loaded >= MAX_PAGE_LOADS - 1:
            seen.append("page-load limit reached")
            break
        data = await load(url, PRODUCT_JS)
        if not asin:
            m = re.search(r"/dp/([A-Z0-9]{10})", data.get("url") or "")
            asin = m.group(1) if m else None
        if asin:
            out.product_pages_checked.append(asin)
        name = byline_brand(data.get("byline"), data.get("brand_row"))
        shown = f'byline "{data["byline"]}"' if data.get("byline") else f'brand row "{data.get("brand_row")}"'
        if not name:
            seen.append(f"{how}: no byline or brand row")
            continue
        via_domain = bool(label) and not brand_equals(name, brand) and brand_key(name) == label
        if not brand_equals(name, brand) and not via_domain:
            # Never adopt a different name: a site can link to a sister brand or a retailer's listing.
            seen.append(f'{how}: Amazon lists brand "{name}", not "{brand}"')
            continue
        if via_domain:
            shown += f' (matches the name of the brand\'s site, {label})'
            out.notes.append(f'Amazon lists the brand as "{name}", the name of the site the brand\'s domain resolves to.')
        href = data.get("byline_href") or ""
        if "/stores/" in href and not out.store_url:
            out.store_url = ("https://www.amazon.com" + href if href.startswith("/") else href).split("?")[0]
        out.amazon_brand, out.brand_confirmed, out.matched_asin = name, True, asin
        out.brand_match = "; ".join([*seen, f"{how}; {shown}"])
        return
    out.brand_match = "unconfirmed: " + "; ".join(seen)


async def _check_unknown(out: AmazonSearch, names: list[str], load) -> None:
    queue: list[AmazonSlot] = []
    seen: set[str] = set()
    for s in out.slots:
        if s.sponsored and s.classification == "unknown" and not s.brand and s.asin and s.asin not in seen:
            queue.append(s)
            seen.add(s.asin)
    budget = min(MAX_BYLINE_CHECKS, MAX_PAGE_LOADS - out.pages_loaded)
    for s in queue[: max(0, budget)]:
        data = await load(PRODUCT_URL.format(asin=s.asin), PRODUCT_JS)
        out.product_pages_checked.append(s.asin)
        name = byline_brand(data.get("byline"), data.get("brand_row"))
        if not name:
            continue
        for t in out.slots:  # the same ASIN can appear more than once
            if t.asin == s.asin and not t.brand:
                t.brand, t.brand_source = name, "product_page"


# --------------------------------------------------------------------------- #
# Pure helpers (tested offline against saved pages)
# --------------------------------------------------------------------------- #
def blocked_reason(data: dict, status: int | None) -> str | None:
    head = f"{data.get('title') or ''} {data.get('head') or ''}".lower()
    url = (data.get("url") or "").lower()
    if "/errors/validatecaptcha" in url or "robot check" in head or any(m in head for m in BLOCK_MARKERS):
        return "captcha / robot check"
    if any(m in head for m in ERROR_MARKERS):
        return '"Sorry, something went wrong" page'
    if status in (429, 503):
        return f"HTTP {status}"
    return None


def domain_label(domain: str | None) -> str | None:
    """"cocolab.com" -> "cocolab"; None for labels under 4 letters."""
    from .common import registrable_domain, strip_www

    label = registrable_domain(strip_www((domain or "").lower())).split(".")[0]
    key = brand_key(label)
    return key if len(key) >= 4 else None


def format_et(now: datetime) -> str:
    t = now.astimezone(ET)
    return f"{t.strftime('%b')} {t.day}, {t.year}, {t.strftime('%I:%M %p').lstrip('0')} ET"


def _words(s: str | None) -> list[str]:
    return re.findall(r"[a-z0-9]+", (s or "").lower().replace("&", " and "))


def brand_key(s: str | None) -> str:
    w = _words(s)
    if w and w[0] == "the":
        w = w[1:]
    while len(w) > 1 and w[-1] in GENERIC_TAIL:
        w = w[:-1]
    return "".join(w)


def brand_equals(a: str | None, b: str | None) -> bool:
    """Same brand as whole words: "PIT VIPER" == "Pit Viper" == "PitViper"; "Pit Viper Lights" != "Pit Viper"."""
    ka, kb = brand_key(a), brand_key(b)
    return bool(ka) and ka == kb


def title_starts_with(title: str | None, brand: str) -> bool:
    tw, key = _words(title), brand_key(brand)
    acc = ""
    for w in tw[:6]:
        acc += w
        if acc == key:
            return True
        if len(acc) >= len(key):
            return False
    return False


def byline_brand(byline: str | None, brand_row: str | None = None) -> str | None:
    b = (byline or "").strip()
    m = re.match(r"^Visit the (.+?) Store$", b, re.I)
    if m:
        return m.group(1).strip()
    m = re.match(r"^Brand:\s*(.+)$", b, re.I)
    if m:
        return m.group(1).strip()
    row = (brand_row or "").strip()
    return row or None


def _banner_brand(item: dict) -> str | None:
    """The logo's alt text, else a brand line on one of its product cards; otherwise None (resolved in classify)."""
    alts = [a for a in item.get("alts") or [] if not re.search(r"sponsored|feedback|play|pause|mute", a, re.I)]
    if alts:
        return alts[0]
    card = next((c for c in item.get("cards") or [] if c.get("brand")), None)
    return card["brand"] if card else None


def build_slots(items: list[dict]) -> list[AmazonSlot]:
    slots: list[AmazonSlot] = []
    organic = 0
    for it in items:
        kind = it.get("kind")
        if kind == "product":
            sponsored = bool(it.get("sponsored"))
            if not sponsored:
                organic += 1
            slots.append(AmazonSlot(
                position=len(slots) + 1, kind="product", asin=it.get("asin"), title=_clip(it.get("title")),
                brand=it.get("brand") or None, brand_source="card" if it.get("brand") else "none",
                sponsored=sponsored, organic_position=None if sponsored else organic,
            ))
        elif kind == "top_banner":
            name = _banner_brand(it)
            slots.append(AmazonSlot(position=len(slots) + 1, kind="top_banner", title=_clip(it.get("text"), 300),
                                    brand=name, brand_source="banner" if name else "none", sponsored=True,
                                    asin=(it.get("asins") or [None])[0]))
        elif kind == "video":
            card = next((c for c in it.get("cards") or [] if c.get("brand")), None)
            title = (it.get("titles") or [None])[0] or _after_sponsored(it.get("text"))
            slots.append(AmazonSlot(position=len(slots) + 1, kind="video", asin=(it.get("asins") or [None])[0],
                                    title=_clip(title), brand=card["brand"] if card else None,
                                    brand_source="card" if card else "none", sponsored=True))
        elif kind == "carousel":
            seen: set[str] = set()
            for c in it.get("cards") or []:
                if not c.get("asin") or c["asin"] in seen:
                    continue
                seen.add(c["asin"])
                slots.append(AmazonSlot(position=len(slots) + 1, kind="carousel", asin=c["asin"], title=_clip(c.get("title")),
                                        brand=c.get("brand") or None, brand_source="card" if c.get("brand") else "none",
                                        sponsored=True))
        elif kind == "brand_unit":
            names: "OrderedDict[str, str]" = OrderedDict()
            for a in it.get("alts") or []:
                if re.search(r"sponsored|feedback|brands related", a, re.I):
                    continue
                names.setdefault(brand_key(a), a)
            if not names:
                slots.append(AmazonSlot(position=len(slots) + 1, kind="brand_unit", title=_clip(it.get("text"), 160),
                                        sponsored=True))
            # A multi-brand unit shares one block of text, so a per-brand title would mix brands up.
            shared = _clip(it.get("text"), 160) if len(names) == 1 else None
            for name in names.values():
                slots.append(AmazonSlot(position=len(slots) + 1, kind="brand_unit", title=shared,
                                        brand=name, brand_source="banner", sponsored=True))
    return slots


RELATED_NOTE = 'name starts with "{name}" but is longer (a sub-brand or another company); not counted either way'


def classify(slots: list[AmazonSlot], names: list[str], page_brands: list[str]) -> None:
    """brand / competitor / unknown, from facts only:
    - a brand shown on the slot (card brand line, ad logo, product-page byline), else the brand of the same ASIN
      shown elsewhere on the page;
    - a top banner with no logo text: "Shop <brand>" in its text, else the brand of the product it features;
    - a title starting with the brand's name, only for names of 4+ letters and only if no longer brand on the page
      starts with the same words ("Pit Viper Lights" next to "Pit Viper" makes titles ambiguous).
    A brand that starts with the brand's name but is longer ("eufy Security", "Pit Viper Lights") stays unknown."""
    keys = {brand_key(n) for n in names if n}
    longer = any(brand_key(b) not in keys and any(title_starts_with(b, n) for n in names) for b in page_brands)
    by_asin: dict[str, tuple[str, str]] = {}
    for s in slots:
        if s.asin and s.brand and s.brand_source in ("card", "product_page") and s.kind != "top_banner":
            by_asin.setdefault(s.asin, (s.brand, s.brand_source))
    for s in slots:
        s.note = None
        if not s.brand and s.asin and s.asin in by_asin:
            s.brand, s.brand_source = by_asin[s.asin]
        if not s.brand and s.kind == "top_banner":
            for n in names:
                if re.search(r"\bShop (?:the )?" + re.escape(n) + r"\b", s.title or "", re.I):
                    s.brand, s.brand_source = n, "banner"
                    break
        if s.brand and s.brand_source != "title":
            if brand_key(s.brand) in keys:
                s.classification = "brand"
            elif any(title_starts_with(s.brand, n) for n in names):
                s.classification = "unknown"
                s.note = RELATED_NOTE.format(name=names[0])
            else:
                s.classification = "competitor"
        elif (s.title and not longer and any(len(brand_key(n)) >= 4 and title_starts_with(s.title, n) for n in names)):
            s.brand, s.brand_source, s.classification = names[0], "title", "brand"
        else:
            if s.brand_source == "title":
                s.brand, s.brand_source = None, "none"
            s.classification = "unknown"


def summarize(out: AmazonSearch, names: list[str]) -> None:
    sp = [s for s in out.slots if s.sponsored]
    out.sponsored_total = len(sp)
    out.sponsored_brand = sum(1 for s in sp if s.classification == "brand")
    out.sponsored_competitor = sum(1 for s in sp if s.classification == "competitor")
    out.sponsored_unknown = sum(1 for s in sp if s.classification == "unknown")
    comp: "OrderedDict[str, list]" = OrderedDict()
    for s in sp:
        if s.classification == "competitor" and s.brand:
            comp.setdefault(brand_key(s.brand), [s.brand, 0])[1] += 1
    out.competitors = sorted((AmazonCompetitor(name=n, slots=c) for n, c in comp.values()), key=lambda c: -c.slots)
    top = next((s for s in out.slots if s.kind == "top_banner"), None)
    out.top_banner = top.classification if top else "none"
    out.top_banner_brand = top.brand if top else None
    organic = [s for s in out.slots if s.kind == "product" and not s.sponsored][:10]
    out.organic_top10_total = len(organic)
    out.organic_top10_brand = sum(1 for s in organic if s.classification == "brand")


def _after_sponsored(text: str | None) -> str | None:
    t = re.sub(r"^.*?\bSponsored\b\s*", "", text or "")
    return t or None


def _clip(s: str | None, n: int = 140) -> str | None:
    if not s:
        return None
    s = re.sub(r"\s+", " ", s).strip()
    # Ad-unit text: drop Amazon's labels and the headline Amazon repeats for screen readers.
    s = re.sub(r"\b(?:Brands related to your search|Leave feedback on Sponsored ad|Sponsored)\b\s*\|?\s*", "", s).strip(" |")
    s = re.sub(r"^(.{8,}?)\s*\1", r"\1", s)
    if not s:
        return None
    return s if len(s) <= n else s[: n - 1] + "…"


# --------------------------------------------------------------------------- #
# Plain-language facts (progress messages, CLI, CSV)
# --------------------------------------------------------------------------- #
def summary_line(a: AmazonSearch) -> str:
    if a.outcome == "blocked":
        return "Amazon: blocked (captcha or error page)"
    if a.outcome in ("error", "not_run"):
        return "Amazon: no data"
    head = f'Amazon search "{a.query}": '
    if a.outcome == "not_found":
        return head + f"brand not on page 1; {a.sponsored_total} sponsored slots, {len(a.competitors)} competitor brands"
    parts = [f"{a.sponsored_brand} of {a.sponsored_total} sponsored slots are the brand's"]
    if a.competitors:
        parts.append(f"{len(a.competitors)} competitors ({', '.join(c.name for c in a.competitors[:3])})")
    if a.organic_top10_total:
        parts.append(f"{a.organic_top10_brand} of top {a.organic_top10_total} organic")
    if a.top_banner and a.top_banner != "none":
        parts.append(f"top banner: {a.top_banner_brand or a.top_banner}")
    return head + "; ".join(parts)


def batch_cells(a: AmazonSearch | None) -> dict:
    """Own-name sponsored slots "theirs/total" and competitor count; text for blocked / not found, never 0."""
    if a is None:
        return {"amazon_own_slots": None, "amazon_competitors": None}
    if a.outcome == "blocked":
        return {"amazon_own_slots": "blocked", "amazon_competitors": "blocked"}
    if a.outcome in ("error", "not_run"):
        return {"amazon_own_slots": "no data", "amazon_competitors": "no data"}
    own = f"{a.sponsored_brand}/{a.sponsored_total}" if a.outcome == "found" else "not found"
    return {"amazon_own_slots": own, "amazon_competitors": len(a.competitors)}

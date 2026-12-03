"""Amazon signals and ad-platform tags, from what the browser saw on the brand's own pages.

Pure functions over the storefront session: the network requests (every resource type, so tags injected
at runtime count) and a small DOM probe per page (links to Amazon, Amazon URLs in page data, Buy with Prime
markers). amazon.com itself is never visited.

Facts only: a request to an ad platform says the brand measures for it ("tracking tags found for X"),
not that it spends there.
"""

from __future__ import annotations

import re
from collections import defaultdict
from urllib.parse import parse_qs, urlparse

from schemas import AdChannel, AmazonSignals

# channel, host suffixes, query params that carry the account / pixel ID
CHANNELS: list[tuple[str, tuple[str, ...], tuple[str, ...]]] = [
    ("Amazon Ads", ("amazon-adsystem.com",), ("pid", "tag")),
    ("Meta", ("connect.facebook.net", "facebook.com"), ("id",)),
    ("Google Ads", ("googleadservices.com", "googleads.g.doubleclick.net", "googlesyndication.com"), ()),
    ("TikTok", ("analytics.tiktok.com", "tiktokw.us"), ("sdkid",)),
    ("Snap", ("sc-static.net", "tr.snapchat.com", "tr-shadow.snapchat.com"), ("pid",)),
    ("Pinterest", ("s.pinimg.com", "ct.pinterest.com"), ("tid",)),
    ("Reddit", ("redditstatic.com", "alb.reddit.com", "pixel-config.reddit.com"), ("id",)),
    ("Microsoft Ads", ("bat.bing.com",), ("ti",)),
    ("X (Twitter)", ("static.ads-twitter.com", "analytics.twitter.com", "ads-twitter.com", "ads-api.twitter.com"), ("txn_id",)),
    ("LinkedIn", ("snap.licdn.com", "px.ads.linkedin.com"), ("pid",)),
    ("The Trade Desk", ("adsrvr.org",), ()),
    ("AppLovin", ("applovin.com", "axon.ai"), ()),
    ("Criteo", ("criteo.com", "criteo.net"), ()),
    ("StackAdapt", ("stackadapt.com",), ()),
    ("MNTN", ("mountain.com", "mntn.com"), ()),
    ("AdRoll", ("adroll.com",), ()),
    ("Taboola", ("taboola.com",), ()),
    ("Outbrain", ("outbrain.com",), ()),
    ("Rokt", ("rokt.com",), ()),
    ("Quantcast", ("quantserve.com", "quantcount.com"), ()),
    ("Podscribe (podcast)", ("podscribe.com",), ()),
    ("Spotify Ads", ("byspotify.com",), ()),
]

AMAZON_HOST_RE = re.compile(
    r"(^|\.)(amazon\.(com|ca|co\.uk|de|fr|it|es|com\.au|com\.mx|co\.jp|in|nl|se|pl|com\.br)|amzn\.to|a\.co)$"
)
ASIN_RE = re.compile(r"/(?:dp|gp/product|gp/aw/d|exec/obidos/ASIN)/([A-Z0-9]{10})(?=[/?#]|$)")
AMAZON_TEXT_RE = re.compile(
    r"\b(?:(?:available|buy|shop|find (?:us|it)|order|get it|also|now)\s+(?:now\s+)?on\s+amazon"
    r"|amazon prime|buy with prime|our amazon store|shop (?:on )?amazon)\b",
    re.I,
)
WHERE_TO_BUY_HOSTS = {
    "pricespider.com": "PriceSpider",
    "destini.co": "Destini",
    "destinilocators.com": "Destini",
    "channeladvisor.com": "ChannelAdvisor",
    "commerce-connector.com": "Commerce Connector",
    "shoppable.com": "Shoppable",
    "hubbubapp.com": "Hubbub",
}


def _matches(host: str, suffixes: tuple[str, ...]) -> bool:
    return any(host == s or host.endswith("." + s) for s in suffixes)


def _short(url: str, limit: int = 110) -> str:
    try:
        u = urlparse(url)
        return f"{u.hostname or ''}{u.path or ''}"[:limit]
    except Exception:
        return url[:limit]


def ad_channels(requests: list[tuple[str, str, str]], meta_pixel_ids: list[str], google_tag_ids: list[str]) -> list[AdChannel]:
    """``requests`` is (url, resource_type, page) for every request the storefront made."""
    hits: dict[str, dict[str, dict]] = defaultdict(dict)  # channel -> host -> {n, pages}
    ids: dict[str, dict[str, None]] = defaultdict(dict)
    for url, _rtype, page in requests:
        try:
            u = urlparse(url)
        except Exception:
            continue
        host = (u.hostname or "").lower()
        if not host:
            continue
        for channel, hosts, id_params in CHANNELS:
            if not _matches(host, hosts):
                continue
            h = hits[channel].setdefault(host, {"n": 0, "pages": set()})
            h["n"] += 1
            h["pages"].add(page)
            if id_params and u.query:
                q = parse_qs(u.query)
                for p in id_params:
                    for v in q.get(p, [])[:1]:
                        if re.fullmatch(r"[A-Za-z0-9_.:-]{3,40}", v):
                            ids[channel].setdefault(v, None)
            break
    for pid in meta_pixel_ids:
        ids["Meta"].setdefault(pid, None)
    for t in google_tag_ids:
        if t.upper().startswith("AW-"):
            ids["Google Ads"].setdefault(t.upper(), None)
            hits["Google Ads"].setdefault("(Google tag ID)", {"n": 0, "pages": set()})

    out: list[AdChannel] = []
    for channel, _hosts, _p in CHANNELS:
        if channel not in hits:
            continue
        ev = []
        for host, h in sorted(hits[channel].items(), key=lambda kv: -kv[1]["n"]):
            if host.startswith("("):
                continue
            pages = ", ".join(p for p in ("home", "pdp") if p in h["pages"])
            ev.append(f"{host}: {h['n']} request{'s' if h['n'] != 1 else ''} ({pages})")
        if ids[channel]:
            ev.append(f"IDs: {', '.join(list(ids[channel])[:4])}")
        out.append(AdChannel(channel=channel, evidence=ev[:8]))
    return out


def amazon_signals(
    requests: list[tuple[str, str, str]], dom_pages: dict[str, dict], texts: dict[str, str]
) -> AmazonSignals:
    """``dom_pages``: page -> DOM probe (amazon_links, amazon_in_html, bwp, where_to_buy_text)."""
    ad_tags: dict[str, None] = {}
    bwp: dict[str, None] = {}
    wtb: dict[str, None] = {}
    stores: dict[str, None] = {}
    asins: dict[str, None] = {}
    attribution: dict[str, None] = {}
    mentions: dict[str, None] = {}

    for url, rtype, page in requests:
        host = (urlparse(url).hostname or "").lower()
        if host.endswith("amazon-adsystem.com"):
            ad_tags.setdefault(f"{_short(url)} ({rtype}, {page})", None)
        if re.search(r"buywithprime|buy-with-prime", url, re.I):
            bwp.setdefault(f"{_short(url)} ({rtype}, {page})", None)
        for h, name in WHERE_TO_BUY_HOSTS.items():
            if _matches(host, (h,)):
                wtb.setdefault(f"{name}: {_short(url)}", None)

    for page, dom in dom_pages.items():
        if not dom:
            continue
        if dom.get("bwp"):
            bwp.setdefault(f"Buy with Prime markup on the {page} page", None)
        links = [str(x) for x in dom.get("amazon_links") or []]
        in_data = [str(x) for x in dom.get("amazon_in_html") or []]
        for link in links + [u for u in in_data if u not in links]:
            host = (urlparse(link).hostname or "").lower()
            if not AMAZON_HOST_RE.search(host):
                continue
            stores.setdefault(_short(link) + ("" if link in links else " (in page data)"), None)
            m = ASIN_RE.search(urlparse(link).path or "")
            if m:
                asins.setdefault(m.group(1), None)
            if re.search(r"[?&](maas|aa_campaignid|aa_adgroupid|aa_creativeid)=", link, re.I):
                attribution.setdefault(_short(link), None)
        if dom.get("where_to_buy_text") and not wtb:
            wtb.setdefault(f'"Where to buy" text on the {page} page', None)

    for page, text in texts.items():
        flat = re.sub(r"\s+", " ", text or "")
        for m in AMAZON_TEXT_RE.finditer(flat):
            mentions.setdefault(f'"{flat[max(0, m.start() - 30): m.end() + 30].strip()}" ({page})', None)

    sig = AmazonSignals(
        ad_tags=list(ad_tags)[:10],
        attribution_links=list(attribution)[:10],
        buy_with_prime=list(bwp)[:6],
        store_links=list(stores)[:10],
        asins=list(asins)[:10],
        text_mentions=list(mentions)[:4],
        where_to_buy=list(wtb)[:6],
    )
    names = [
        ("Amazon ad tags", sig.ad_tags),
        ("Amazon Attribution links", sig.attribution_links),
        ("Buy with Prime", sig.buy_with_prime),
        ("Amazon links", sig.store_links),
        ("Amazon text mentions", sig.text_mentions),
        ("Where-to-buy widget", sig.where_to_buy),
    ]
    sig.signals = [n for n, v in names if v]
    sig.signal_count = len(sig.signals)
    return sig

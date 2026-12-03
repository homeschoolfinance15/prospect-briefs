import "server-only";

import type { AmazonSignals, VendorHit } from "@/lib/types";
import { urlsInText, type PageScan } from "./html";
import { hostOf } from "./util";

const AMAZON_HOST_RE = /(^|\.)(amazon\.(com|ca|co\.uk|de|fr|it|es|com\.au|com\.mx|co\.jp|in|nl|se|pl|com\.br)|amzn\.to|a\.co)$/;
const ASIN_RE = /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/([A-Z0-9]{10})(?=[/?#]|$)/;
const TEXT_RE =
  /\b(?:(?:available|buy|shop|find (?:us|it)|order|get it|also|now)\s+(?:now\s+)?on\s+amazon|amazon prime|buy with prime|our amazon store|shop (?:on )?amazon)\b/gi;
const WHERE_TO_BUY_HOSTS: Record<string, string> = {
  "pricespider.com": "PriceSpider",
  "destini.co": "Destini",
  "destinilocators.com": "Destini",
  "channeladvisor.com": "ChannelAdvisor",
  "commerce-connector.com": "Commerce Connector",
  "shoppable.com": "Shoppable",
  "hubbubapp.com": "Hubbub",
};

function shortUrl(u: string): string {
  try {
    const x = new URL(u);
    return `${x.hostname}${x.pathname}`.slice(0, 110);
  } catch {
    return u.slice(0, 110);
  }
}

/** Amazon presence as visible in the brand's own HTML. amazon.com itself is never fetched. */
export function collectAmazon(pages: PageScan[], vendors: VendorHit[] = []): AmazonSignals {
  const adTags = new Set<string>();
  const attribution = new Set<string>();
  const bwp = new Set<string>();
  const stores = new Set<string>();
  const asins = new Set<string>();
  const mentions = new Set<string>();
  const wtb = new Set<string>();

  for (const p of pages) {
    for (const r of p.refs) {
      const host = hostOf(r.url);
      if (host.endsWith("amazon-adsystem.com")) adTags.add(`${shortUrl(r.url)} (${r.type}, ${p.page})`);
      if (/buywithprime|buy-with-prime/i.test(r.url)) bwp.add(`${shortUrl(r.url)} (${r.type})`);
      for (const [h, name] of Object.entries(WHERE_TO_BUY_HOSTS)) if (host === h || host.endsWith(`.${h}`)) wtb.add(`${name}: ${shortUrl(r.url)}`);
    }
    if (/amzn_assoc|apstag|amazon-adsystem/i.test(p.inlineJs) && !adTags.size) {
      const m = p.inlineJs.match(/[^\n]{0,40}(amazon-adsystem|apstag|amzn_assoc)[^\n]{0,40}/i);
      if (m) adTags.add(`inline script mentions "${m[1]}" (${p.page})`);
    }
    if (/buy[-_ ]?with[-_ ]?prime|BuyWithPrime|bwp-widget/i.test(p.inlineJs)) bwp.add(`inline script references Buy with Prime (${p.page})`);
    const inlineAmazon = urlsInText(p.allInline).filter((u) => AMAZON_HOST_RE.test(hostOf(u)));
    for (const link of [...p.links, ...inlineAmazon]) {
      const host = hostOf(link);
      if (!AMAZON_HOST_RE.test(host)) continue;
      stores.add(`${shortUrl(link)}${p.links.includes(link) ? "" : " (in page data)"}`);
      const asin = link.match(ASIN_RE)?.[1];
      if (asin) asins.add(asin);
      if (/[?&](maas|aa_campaignid|aa_adgroupid|aa_creativeid)=/i.test(link)) attribution.add(shortUrl(link));
    }
    for (const m of p.text.matchAll(TEXT_RE)) {
      const i = m.index ?? 0;
      mentions.add(`"${p.text.slice(Math.max(0, i - 30), i + m[0].length + 30).replace(/\s+/g, " ").trim()}" (${p.page})`);
    }
    if (/\bwhere to buy\b/i.test(p.text) && !wtb.size) wtb.add(`"Where to buy" text on ${p.page}`);
  }

  // Amazon ad hosts referenced from Shopify's pixel config or a decoded GTM container.
  const LABEL: Record<string, string> = { shopify_pixel_config: "Shopify pixel config", gtm: "GTM" };
  for (const v of vendors) {
    const host = v.hosts.find((h) => h.endsWith("amazon-adsystem.com"));
    const viaConfig = (v.sources ?? []).filter((s) => s !== "html");
    if (host && viaConfig.length) adTags.add(`${host} (${viaConfig.map((s) => LABEL[s] ?? s).join(", ")})`);
  }

  const signals: string[] = [];
  if (adTags.size) signals.push("Amazon ad tags");
  if (attribution.size) signals.push("Amazon Attribution links");
  if (bwp.size) signals.push("Buy with Prime");
  if (stores.size) signals.push("Amazon links");
  if (mentions.size) signals.push("Amazon text mentions");
  if (wtb.size) signals.push("Where-to-buy widget");
  return {
    ad_tags: [...adTags].slice(0, 10),
    attribution_links: [...attribution].slice(0, 10),
    buy_with_prime: [...bwp].slice(0, 6),
    store_links: [...stores].slice(0, 10),
    asins: [...asins].slice(0, 10),
    text_mentions: [...mentions].slice(0, 4),
    where_to_buy: [...wtb].slice(0, 6),
    signal_count: signals.length,
    signals,
  };
}

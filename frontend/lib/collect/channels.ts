import "server-only";

import type { AdChannel, GtmContainer, ShopifyPixelsSignals, TagSighting, VendorHit } from "@/lib/types";
import { PLATFORM_LABEL } from "./tags";

/**
 * Which ad platforms have tracking tags on the site. Evidence only: a tag says the brand measures for
 * that platform, not that it spends there.
 */
const CHANNELS: { channel: string; hosts: string[]; platforms: string[]; gtmFns: string[]; names: RegExp | null }[] = [
  { channel: "Amazon Ads", hosts: ["amazon-adsystem.com"], platforms: ["amazon"], gtmFns: [], names: /amazon/i },
  { channel: "Meta", hosts: ["connect.facebook.net", "facebook.com"], platforms: ["meta"], gtmFns: [], names: /facebook|meta pixel|\bmeta\b/i },
  {
    channel: "Google Ads",
    hosts: ["googleadservices.com", "googleads.g.doubleclick.net", "googlesyndication.com"],
    platforms: ["google_ads"],
    gtmFns: ["__awct", "__sp", "__awud"],
    names: /google ads/i,
  },
  { channel: "TikTok", hosts: ["analytics.tiktok.com", "tiktokw.us"], platforms: ["tiktok"], gtmFns: [], names: /tiktok/i },
  { channel: "Snap", hosts: ["sc-static.net", "tr.snapchat.com", "snapchat.com"], platforms: ["snap"], gtmFns: [], names: /snap/i },
  { channel: "Pinterest", hosts: ["s.pinimg.com", "ct.pinterest.com"], platforms: ["pinterest"], gtmFns: ["__pntr"], names: /pinterest/i },
  { channel: "Reddit", hosts: ["redditstatic.com", "alb.reddit.com", "reddit.com"], platforms: ["reddit"], gtmFns: [], names: /reddit/i },
  { channel: "Microsoft Ads", hosts: ["bat.bing.com", "bing.com"], platforms: ["microsoft"], gtmFns: ["__baut"], names: /bing|microsoft ads|\buet\b/i },
  { channel: "X (Twitter)", hosts: ["static.ads-twitter.com", "analytics.twitter.com", "ads-twitter.com"], platforms: ["x"], gtmFns: ["__twitter_website_tag"], names: /twitter/i },
  { channel: "LinkedIn", hosts: ["snap.licdn.com", "px.ads.linkedin.com"], platforms: ["linkedin"], gtmFns: ["__bzi"], names: /linkedin/i },
  { channel: "The Trade Desk", hosts: ["adsrvr.org"], platforms: [], gtmFns: [], names: /trade ?desk/i },
  { channel: "AppLovin", hosts: ["applovin.com", "axon.ai"], platforms: [], gtmFns: [], names: /applovin|\baxon\b/i },
  { channel: "Criteo", hosts: ["criteo.com", "criteo.net"], platforms: [], gtmFns: ["__crto"], names: /criteo/i },
  { channel: "StackAdapt", hosts: ["stackadapt.com"], platforms: [], gtmFns: [], names: /stackadapt/i },
  { channel: "MNTN", hosts: ["mountain.com", "mntn.com"], platforms: [], gtmFns: [], names: /\bmntn\b/i },
  { channel: "AdRoll", hosts: ["adroll.com"], platforms: [], gtmFns: [], names: /adroll/i },
  { channel: "Taboola", hosts: ["taboola.com"], platforms: [], gtmFns: [], names: /taboola/i },
  { channel: "Outbrain", hosts: ["outbrain.com"], platforms: [], gtmFns: [], names: /outbrain/i },
  { channel: "Rokt", hosts: ["rokt.com"], platforms: [], gtmFns: [], names: /rokt/i },
  { channel: "Quantcast", hosts: ["quantserve.com", "quantcount.com"], platforms: [], gtmFns: [], names: /quantcast/i },
  { channel: "Podscribe (podcast)", hosts: ["podscribe.com"], platforms: [], gtmFns: [], names: /podscribe/i },
  { channel: "Spotify Ads", hosts: ["byspotify.com", "pixel.byspotify.com"], platforms: [], gtmFns: [], names: /spotify/i },
];

function matches(host: string, suffixes: string[]): boolean {
  return suffixes.some((s) => host === s || host.endsWith(`.${s}`));
}

const SOURCE_LABEL: Record<string, string> = { html: "HTML", shopify_pixel_config: "Shopify pixel config", gtm: "GTM" };

export function collectAdChannels(
  vendors: VendorHit[],
  tags: TagSighting[],
  gtm: GtmContainer[],
  pixels: ShopifyPixelsSignals,
): AdChannel[] {
  const out: AdChannel[] = [];
  for (const c of CHANNELS) {
    const ev: string[] = [];
    for (const v of vendors) {
      const hit = v.hosts.find((h) => matches(h, c.hosts));
      if (hit) ev.push(`${hit} (${(v.sources ?? ["html"]).map((s) => SOURCE_LABEL[s] ?? s).join(", ")})`);
    }
    for (const t of tags) {
      if (c.platforms.includes(t.platform)) ev.push(`${PLATFORM_LABEL[t.platform] ?? t.platform} ${t.id} (${t.where.join(", ")})`);
    }
    for (const g of gtm) {
      for (const tt of g.tag_types) if (c.gtmFns.includes(tt.fn)) ev.push(`${g.id}: ${tt.count} × ${tt.label}`);
    }
    if (c.names) for (const n of pixels.custom_names) if (c.names.test(n)) ev.push(`Shopify custom pixel "${n}"`);
    if (ev.length) out.push({ channel: c.channel, evidence: [...new Set(ev)].slice(0, 8) });
  }
  return out;
}

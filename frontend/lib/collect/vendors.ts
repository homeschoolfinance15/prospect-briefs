import "server-only";

import type { VendorHit } from "@/lib/types";
import { registrableDomain } from "./util";

// Same grouping rules as backend/collector/storefront.py.
const STANDARD_SUBDOMAINS = new Set(["www", "shop", "checkout", "account", "cdn", "images", "assets"]);
const TRACKING_SUB_PREFIXES = ["metrics", "sst", "sgtm", "track", "data", "analytics", "pixel", "events", "telemetry"];
const TRACKING_PATH_RE = /\/(?:sst|g\/collect|collect|track|tr|events?|ev|pixel|beacon|hit)(?:[-_/.]|$)/i;
const NOISE_HOSTS = [
  "fonts.googleapis.com", "fonts.gstatic.com", "use.typekit.net", "fontawesome.com", "cdn.jsdelivr.net", "unpkg.com",
  "cdnjs.cloudflare.com", "recaptcha.net", "hcaptcha.com", "w3.org", "schema.org", "gstatic.com",
];
const CLOUD_CDN_HOSTS = [
  "cloudfront.net", "amazonaws.com", "storage.googleapis.com", "azureedge.net", "fastly.net", "akamaized.net",
  "workers.dev", "vercel.app", "netlify.app", "web.app", "firebaseapp.com", "herokuapp.com",
];
const PLATFORM_CORE_HOSTS = [
  "cdn.shopify.com", "shopify.com", "shopifysvc.com", "shopifycloud.com", "shopifycdn.net", "shopifycdn.com",
  "myshopify.com", "shop.app", "bigcommerce.com",
];
// Profile / store links people click (seen in inline JSON), not services the page loads. Exact hosts only,
// so tracking hosts like ct.pinterest.com or analytics.tiktok.com are unaffected.
const PROFILE_LINK_HOSTS = new Set([
  "instagram.com", "www.instagram.com", "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "x.com",
  "www.x.com", "twitter.com", "www.twitter.com", "linkedin.com", "www.linkedin.com", "tiktok.com", "www.tiktok.com",
  "pinterest.com", "www.pinterest.com", "facebook.com", "www.facebook.com", "m.facebook.com", "snapchat.com",
  "www.snapchat.com", "apps.apple.com", "play.google.com", "en.wikipedia.org", "www.amazon.com", "amazon.com",
  "amzn.to", "a.co",
]);

function isProfileLink(host: string, path: string): boolean {
  if (!PROFILE_LINK_HOSTS.has(host)) return false;
  return !(host.endsWith("facebook.com") && (path === "/tr" || path.startsWith("/tr/")));
}

export const ATTRIBUTION_SIGNATURES: Record<string, string[]> = {
  "Triple Whale": ["triplewhale", "triple-whale", "triplepixel", "config-security.com"],
  Northbeam: ["northbeam"],
  Rockerbox: ["rockerbox"],
  Elevar: ["getelevar", "elevar"],
};

export function hostMatches(host: string, suffixes: string[]): boolean {
  return suffixes.some((s) => host === s || host.endsWith(`.${s}`));
}

export type VendorKind = VendorHit["kind"];

export function vendorKey(host: string, path: string, firstPartyRoots: Set<string>): [string, VendorKind] | null {
  const root = registrableDomain(host);
  if (firstPartyRoots.has(root)) {
    const sub = host.slice(0, -root.length).replace(/\.$/, "");
    const label = sub.split(".")[0] ?? "";
    if (sub && !STANDARD_SUBDOMAINS.has(label)) return [host, "first_party_subdomain"];
    return null;
  }
  if (host === "cdn.shopify.com" && path.startsWith("/extensions/")) {
    const parts = path.split("/");
    const handle = (parts[3] ?? "unknown").replace(/-\d+(?:\.\d+)*$/, "");
    return [`shopify-app-extension/${handle}`, "shopify_app_extension"];
  }
  if (hostMatches(host, PLATFORM_CORE_HOSTS)) return null;
  if (hostMatches(host, CLOUD_CDN_HOSTS)) return [host, "cloud_cdn"];
  return [root, "third_party"];
}

export interface Ref {
  url: string;
  type: string; // script, iframe, link, pixel, inline, config, gtm
  page: string; // home, pdp, shopify_pixel_config, gtm
  source: "html" | "shopify_pixel_config" | "gtm";
}

/** Group URL references into vendors. Fonts, captchas, social profile links and platform plumbing are dropped. */
export class VendorAccumulator {
  private acc = new Map<
    string,
    { kind: VendorKind; refs: number; types: Set<string>; pages: Set<string>; hosts: Set<string>; samples: Set<string>; sources: Set<string> }
  >();
  seen = 0;
  kept = 0;
  firstPartyFlagged = new Map<string, string>(); // host -> evidence
  firstPartyOther = new Set<string>();

  constructor(private firstPartyRoots: Set<string>) {}

  add(ref: Ref): void {
    let u: URL;
    try {
      u = new URL(ref.url);
    } catch {
      return;
    }
    if (!/^https?:$/.test(u.protocol)) return;
    this.seen += 1;
    const host = u.hostname.toLowerCase();
    const path = u.pathname || "/";
    if (hostMatches(host, NOISE_HOSTS) || path.includes("/recaptcha/")) return;
    if (ref.type === "inline" && isProfileLink(host, path)) return;
    const key = vendorKey(host, path, this.firstPartyRoots);
    if (!key) return;
    const [vendor, kind] = key;
    if (kind === "first_party_subdomain") {
      const label = host.split(".")[0];
      if (TRACKING_SUB_PREFIXES.some((p) => label.startsWith(p)) || TRACKING_PATH_RE.test(path)) {
        if (!this.firstPartyFlagged.has(host)) this.firstPartyFlagged.set(host, `${ref.type} ${host}${path}`.slice(0, 160));
      } else {
        this.firstPartyOther.add(host);
      }
    }
    this.kept += 1;
    let a = this.acc.get(vendor);
    if (!a) {
      a = { kind, refs: 0, types: new Set(), pages: new Set(), hosts: new Set(), samples: new Set(), sources: new Set() };
      this.acc.set(vendor, a);
    }
    a.refs += 1;
    a.types.add(ref.type);
    a.pages.add(ref.page);
    a.hosts.add(host);
    a.sources.add(ref.source);
    if (a.samples.size < 3) a.samples.add(`${host}${path}`.slice(0, 120));
  }

  vendors(): VendorHit[] {
    return [...this.acc.entries()]
      .sort((x, y) => y[1].refs - x[1].refs || x[0].localeCompare(y[0]))
      .slice(0, 250)
      .map(([domain, a]) => ({
        domain,
        kind: a.kind,
        requests: a.refs,
        resource_types: [...a.types].sort(),
        pages: [...a.pages],
        hosts: [...a.hosts].slice(0, 4),
        sample_urls: [...a.samples],
        sources: [...a.sources].sort(),
      }));
  }
}

export function attributionHints(vendors: VendorHit[], extraText: string[] = []): string[] {
  const found: string[] = [];
  for (const [name, tokens] of Object.entries(ATTRIBUTION_SIGNATURES)) {
    const hit =
      vendors.some((v) => {
        const blob = [v.domain, ...v.hosts, ...v.sample_urls].join(" ").toLowerCase();
        return tokens.some((t) => blob.includes(t));
      }) || extraText.some((t) => tokens.some((tok) => t.toLowerCase().includes(tok)));
    if (hit) found.push(name);
  }
  return found;
}

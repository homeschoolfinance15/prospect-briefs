import "server-only";

import { gunzipSync } from "node:zlib";

export const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MULTI_PART_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "com.br", "com.mx", "co.jp",
  "co.in", "com.sg", "com.hk", "co.za", "com.tr", "com.cn", "co.kr", "com.ar", "com.co", "co.il",
]);

const CHALLENGE_MARKERS = [
  "just a moment", "verifying your connection", "checking your browser", "attention required",
  "verify you are human", "pardon our interruption", "access denied", "cf-chl", "px-captcha",
];
const UNAVAILABLE_MARKERS = ["this store is unavailable", "store is unavailable", "opening soon", "this shop is unavailable"];

/** "https://www.Brand.com/shop?x=1" -> "www.brand.com". Throws on garbage and on non-public hosts. */
export function normalizeDomain(raw: string): string {
  let s = (raw ?? "").trim();
  if (!s) throw new Error("domain is empty");
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  let host: string;
  try {
    host = new URL(s).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    throw new Error(`not a valid domain: ${raw}`);
  }
  if (!isPublicHost(host)) throw new Error(`not a public website domain: ${raw}`);
  return host;
}

/** Blocks IP literals, localhost and internal names so user input can't make the server fetch private targets. */
export function isPublicHost(host: string): boolean {
  const h = host.toLowerCase();
  if (!h.includes(".") || h.length > 253) return false;
  if (/^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return false;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|test|invalid|example)$/.test(h)) return false;
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(h);
}

export function registrableDomain(host: string): string {
  const parts = (host ?? "").toLowerCase().replace(/^\.+|\.+$/g, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  if (MULTI_PART_SUFFIXES.has(parts.slice(-2).join("."))) return parts.slice(-3).join(".");
  return parts.slice(-2).join(".");
}

export function stripWww(host: string): string {
  return host.startsWith("www.") ? host.slice(4) : host;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function looksLikeChallenge(text: string): boolean {
  const t = (text ?? "").slice(0, 20000).toLowerCase();
  return CHALLENGE_MARKERS.some((m) => t.includes(m));
}

export function looksUnavailable(text: string): boolean {
  const t = (text ?? "").slice(0, 20000).toLowerCase();
  return UNAVAILABLE_MARKERS.some((m) => t.includes(m));
}

/** Collapse whitespace; drop blank and repeated lines (marquee / announcement bars). */
export function cleanText(text: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of (text ?? "").split(/\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out.join("\n");
}

export function shortError(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    if (e.name === "TimeoutError" || e.name === "AbortError") return "timed out";
    return `${e.name}: ${(e.message || "").split("\n")[0].slice(0, 140)}${cause ? ` (${cause})` : ""}`;
  }
  return String(e).slice(0, 160);
}

export function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// --------------------------------------------------------------------------- //
// HTTP
// --------------------------------------------------------------------------- //
export interface FetchResult {
  ok: boolean;
  status: number | null;
  url: string; // final URL after redirects
  redirected: boolean;
  text: string;
  headers: Record<string, string>;
  error?: string;
}

interface FetchOpts {
  timeoutMs?: number;
  accept?: string;
  retries?: number; // extra attempts on 429/503
  maxBytes?: number;
}

const MAX_REDIRECTS = 5;

/**
 * GET with a realistic UA, manual redirects (every hop must be a public host), polite 429/503 backoff,
 * a byte cap and transparent gunzip for *.gz sitemaps. Never throws.
 */
export async function fetchPage(url: string, opts: FetchOpts = {}): Promise<FetchResult> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const maxBytes = opts.maxBytes ?? 6_000_000;
  let attempt = 0;
  let current = url;
  const started = Date.now();
  let redirected = false;
  for (;;) {
    try {
      let hops = 0;
      let res: Response;
      for (;;) {
        const u = new URL(current);
        if (!/^https?:$/.test(u.protocol) || !isPublicHost(u.hostname)) {
          return { ok: false, status: null, url: current, redirected, text: "", headers: {}, error: "blocked non-public URL" };
        }
        const remaining = Math.max(1000, timeoutMs - (Date.now() - started));
        res = await fetch(current, {
          redirect: "manual",
          headers: {
            "user-agent": UA,
            accept: opts.accept ?? "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "accept-language": "en-US,en;q=0.9",
          },
          signal: AbortSignal.timeout(remaining),
          cache: "no-store",
        });
        const loc = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && loc && hops < MAX_REDIRECTS) {
          current = new URL(loc, current).toString();
          redirected = true;
          hops += 1;
          await res.body?.cancel().catch(() => {});
          continue;
        }
        break;
      }
      if ((res.status === 429 || res.status === 503) && attempt < (opts.retries ?? 1)) {
        attempt += 1;
        const wait = Number(res.headers.get("retry-after"));
        await res.body?.cancel().catch(() => {});
        await sleep(Math.min(Number.isFinite(wait) && wait > 0 ? wait * 1000 : 1500 * attempt, 3000));
        continue;
      }
      const bytes = await readCapped(res, maxBytes);
      const buf = bytes[0] === 0x1f && bytes[1] === 0x8b ? safeGunzip(bytes) : bytes;
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k] = v;
      });
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        url: current,
        redirected,
        text: new TextDecoder("utf-8", { fatal: false }).decode(buf),
        headers,
      };
    } catch (e) {
      return { ok: false, status: null, url: current, redirected, text: "", headers: {}, error: shortError(e) };
    }
  }
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    total += value.byteLength;
    if (total >= maxBytes) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function safeGunzip(bytes: Uint8Array): Uint8Array {
  try {
    return new Uint8Array(gunzipSync(bytes));
  } catch {
    return bytes;
  }
}

/** Run a promise with a deadline; resolves to `fallback()` (never rejects) on timeout or error. */
export async function withDeadline<T>(p: Promise<T>, ms: number, fallback: (reason: string) => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback(`exceeded ${Math.round(ms / 1000)}s`)), ms);
      }),
    ]);
  } catch (e) {
    return fallback(shortError(e));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Map over items with a fixed concurrency. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

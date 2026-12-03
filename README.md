# Prospect Briefs

Pre-call research on e-commerce brands, built for **Laurence (YC W26)**, which bids ads on expected profit
per click instead of ROAS (Amazon Sponsored Ads and DSP live, Meta in beta, Google next).

Enter a website, or paste a list of up to 25. In about 1–6 seconds per site you get:

- **Amazon & ad channels:** Amazon ad tags and Amazon Ads pixel IDs, Buy with Prime, links to Amazon and the
  ASINs in them, Amazon text, where-to-buy widgets. Also "tracking tags found for" each ad platform (Amazon Ads,
  Meta, Google Ads, TikTok, Snap, Pinterest, Reddit, Microsoft, X, LinkedIn, The Trade Desk, AppLovin, Criteo…),
  with the evidence for each.
- **Profit signals** from the public catalog: product count, price points, share of variants on sale and
  markdown depth, free-shipping threshold vs. median price, subscriptions and bundles, launch pace.
- **Tracking & measurement:** every Meta pixel ID and where it's configured (theme code, Shopify pixel config,
  GTM). Each Google Tag Manager container decoded into tag types and IDs. Shopify app and custom pixels. Every
  vendor referenced, labeled by where it was found.
- **Break-even ROAS calculator:** order value and discount from the site, your assumptions for COGS,
  shipping, payment fees and returns. It shows the ROAS where the median order breaks even, profit or loss per
  $1,000 of ad spend at 1.5–4× ROAS, and the effect of the free-shipping threshold. It runs in the browser.
  Every step is shown with its formula and the source of each input (from the site, your assumption, or not
  found), on the page, in the Markdown export and in the batch table.
- **An optional AI verdict** (free Gemini key): a fit score for Laurence, every vendor named and categorized,
  and call prep with discovery questions, likely objections and back-of-envelope math.

Collected sections state only what was found (counts, IDs, URLs, arithmetic), never causes. AI claims are
tagged **fact**, **math** or **hypothesis**. Anything that couldn't be collected is listed as a data gap.

![A brief](docs/brief.png)

**Batch mode** (`/batch`): paste brands, scan them side by side (including break-even ROAS at default
assumptions), sort by Amazon signals / ad channels / catalog size, export CSV, save all.

![Batch mode](docs/batch.png)

## How it works

Everything runs inside the Next.js app on Vercel: plain HTTP, no headless browser, no Python server.

```
frontend/
  app/api/briefs/generate    scan + optional AI + save, streamed as NDJSON progress
  app/api/scan · analyze · briefs/save · briefs/[slug]/analyze · llm/check · health
  app/batch                  batch mode (scans run 3 at a time, one function call each)
  lib/collect/
    catalog.ts         products.json (+ meta.json), else sitemap + JSON-LD on up to 8 product pages
    html.ts            homepage + one product page: scripts, iframes, preloads, noscript pixels, inline-script URLs
    shopify-pixels.ts  Shopify's webPixelsConfigList: app pixels with their configuration, custom pixel names
    gtm.ts             fetches gtm.js for each GTM ID and decodes its tags (type counts, IDs, URLs in custom HTML)
    tags.ts            tag IDs: fbq init, ttq.load, snaptr, pintrk, rdt, twq, UET, LinkedIn, GTM-/G-/AW-/GT-, Amazon
    amazon.ts          Amazon signals on the brand's own pages (amazon.com is never fetched)
    channels.ts        ad-platform tag signatures → "tracking tags found for"
    pipeline.ts        orchestration: timeouts, data gaps, vendor grouping, derived math
  lib/roas.ts          break-even ROAS math (pure functions)
  lib/analyze.ts       AI brief via any OpenAI-compatible API (Gemini by default)
  lib/briefs.ts        storage: MySQL (MYSQL_URL) or local JSON files
backend/               optional local "deep scan" with a real browser (see below)
```

Extra places tags are found: config files referenced by Shopify app pixels (e.g. Elevar's config holds the GTM
ID) and, on headless Next.js sites, the first-party app bundles. Every fetch has a timeout (8 s), redirects are
re-checked hop by hop, and user input can't make the server fetch private or local addresses.

### Measured (Dec 2026, from a residential connection)

| Site | Scan | Vendors (HTTP / browser) | Meta pixel | GTM decoded | Ad channels tagged | Amazon signals |
|---|---|---|---|---|---|---|
| magicspoon.com | 1.2 s | 42 / 82 | 2116…4323 (Shopify pixel config, GTM) | GTM-NQ4J4SH: 144 tags | 9 | 0 |
| graza.co | 0.8 s | 25 / 50 | 5490…1290 (GTM) | GTM-TXPWZKL: 48 tags | 5 | 0 |
| eufy.com | 3.8 s | 34 / – | – | 2 containers | 6 | 2 (ad tags, ASIN links) |
| gymshark.com | 6.3 s | 3 / 13 | – | – | 0 | 0 |
| burrow.com | 1.6 s | 12 / 40 | – | – | 0 | 0 |
| bugknit.com | 0.4 s | 0 / 0 | – | – | 0 | 0 |
| drinkspylt.com | 0.7 s | store closed (HTTP 404), recorded as gaps | | | | |

HTML-only scanning sees fewer vendors than a browser: tags injected at runtime by JavaScript (most of
Gymshark's, Burrow's) are invisible to it. GTM and Shopify pixel config recover most ad-platform tags on Shopify
theme stores.

## Run locally

```bash
cd frontend
npm install
npm run dev            # http://localhost:3000
```

No configuration needed: briefs are saved as JSON in `frontend/.data/briefs/`. For the AI verdict, click
**Add AI key** and paste a free [Gemini key](https://aistudio.google.com/apikey). It stays in your browser and
is sent only with a request.

## Deploy on Vercel

1. Import the repo in Vercel and set **Root Directory** to `frontend`.
2. Environment variables:

| Variable | |
|---|---|
| `MYSQL_URL` | Recommended. A free [TiDB Cloud](https://tidbcloud.com) / Aiven MySQL URL, e.g. `mysql://USER:PASS@gateway01.us-east-1.prod.aws.tidbcloud.com:4000/briefs?ssl=true`. The table is created on first use. Without it, saved briefs live in the function's temporary storage and disappear. |
| `LLM_API_KEY` | Optional. A server-side Gemini key so visitors get AI verdicts without pasting their own. `LLM_BASE_URL` / `LLM_MODEL` switch to Groq, OpenAI or another OpenAI-compatible API. |
| `MYSQL_SSL_CA` | Optional CA certificate (PEM contents) for providers whose cert isn't in Node's trust store. |

API routes use the Node.js runtime with a 60 s limit. Scans take seconds; the AI step takes 10–40 s.

Some sites refuse requests from cloud IP ranges. That shows up as a data gap (e.g. "products.json not readable
(HTTP 403)"), not an error.

## Optional: browser deep scan (local)

`backend/` is the earlier FastAPI + Playwright collector. It visits the store in headless Chromium and records
actual firing: PageView counts and event IDs per pixel, and every vendor including JavaScript-injected ones. Run
it locally or in Docker (it needs ~750 MB RAM) and point it at the same `MYSQL_URL` so its briefs appear on the site:

```bash
cd backend
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/playwright install chromium
MYSQL_URL=... .venv/bin/python run_local.py --brand "Graza" --domain graza.co
```

## Limits

- Only the brand's own pages, Shopify's pixel config and GTM containers are read. amazon.com is not checked, so
  "no Amazon signals" means none on the brand's site, not that the brand isn't on Amazon.
- No JavaScript is executed: tags loaded at runtime from other places are not observed, and nothing about
  firing is claimed.
- A tag says the brand measures for a platform, not that it spends there.

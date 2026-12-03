# Prospect Briefs

Pre-call research on e-commerce brands, built for **Laurence (YC W26)**, which bids ads on expected
profit per click instead of ROAS.

Enter a brand and its website. In about 30 seconds you get:

- **Profit signals** from the public catalog: product count, price points, discount depth, free-shipping
  threshold vs. median price, subscriptions and bundles, and launch pace.
- **Tracking & measurement**: every marketing and measurement vendor the storefront contacts (found by
  visiting it in a headless browser), each Meta pixel event with its pixel and event IDs, first-party
  tracking endpoints, and attribution tools.
- **An optional AI verdict** (free Gemini key): a fit score for Laurence, every vendor named and
  categorized, and call prep with discovery questions, likely objections and back-of-envelope math.

The collected sections state only what was observed (counts, IDs, URLs), never causes. Every AI claim is
tagged as an **observed fact**, **derived math** or a **hypothesis**. Anything that couldn't be collected
is listed as a data gap instead of guessed.

![A brief](docs/brief.png)

## How it works

```
frontend/   Next.js 16 + Tailwind 4: the site; proxies /api/collector/* to the collector
backend/    FastAPI collector (Python 3.12, Playwright, Docker)
  collector/catalog.py     products.json → sitemap + JSON-LD → headless browser (falls back tier by tier)
  collector/storefront.py  visits homepage + one product page; records every request; vendor list,
                           Meta pixel events, first-party tracking endpoints, free-shipping threshold
  collector/pipeline.py    runs both with timeouts; a failing source becomes a data gap, never a crash
  analyzer.py              AI brief via any OpenAI-compatible API (Gemini by default)
  db.py                    MySQL (TiDB / Aiven) or a local JSON store
render.yaml                one-click Render deployment (site + collector)
```

- Free, public data only: the brand's own storefront and catalog. No paid scraping or search APIs.
- Vendors are captured, not pre-classified: scripts, XHR, beacons, image pixels and iframes are grouped
  by vendor, including vendors behind the brand's own subdomain and Shopify app extensions. The AI names
  them.
- A tool missing from a crawl is "not observed", not "not used": server-side, checkout and
  consent-gated tags are invisible to a browser.

## Run locally

```bash
# Collector (Python 3.12)
cd backend
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/playwright install chromium          # add --with-deps on Debian/Ubuntu
.venv/bin/uvicorn main:app --port 8000 --loop asyncio

# Site (Node 20.9+), in another terminal
cd frontend
npm install
npm run dev                                     # http://localhost:3000
```

No configuration needed: the site talks to the collector on `127.0.0.1:8000`, and briefs are saved as JSON
in `backend/data/briefs/`. For the AI verdict, click **Add AI key** in the header and paste a free
[Gemini key](https://aistudio.google.com/apikey). It stays in your browser and is sent only with a request.

There's also a CLI: `cd backend && .venv/bin/python run_local.py --brand "Graza" --domain graza.co`.

## Deploy on Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/homeschoolfinance15/prospect-briefs)

The Blueprint (`render.yaml`) creates two services:

| Service | What | Plan |
|---|---|---|
| `prospect-briefs` | the site (share this URL) | free |
| `prospect-briefs-api` | the collector (Docker, headless Chromium) | `1c-2g` (1 CPU / 2 GB) |

During setup Render asks for optional values:

- `LLM_API_KEY` (collector): a Gemini key, so visitors get AI verdicts without their own key.
- `MYSQL_URL` (both): a free [TiDB Cloud](https://tidbcloud.com) / Aiven MySQL URL, so briefs survive
  redeploys. Without it they live on the collector's ephemeral disk. Use `?ssl=true` for TiDB.

The site reaches the collector over Render's private network (wired automatically by the Blueprint), so
visitors only ever load one URL.

**Why the collector needs 2 GB.** Browsing a marketing-heavy storefront (80+ vendors) is memory-hungry.
With the low-memory browser profile (images stubbed, video/fonts blocked, single renderer, lite V8,
per-page request cap), a full Magic Spoon crawl peaks at **~740 MiB** in a container, down from ~1,070 MiB,
with the same vendor count. Inside a 512 MB limit (Render free / `0.5c-512mb`) Chromium is OOM-killed a
few seconds into the page. The API survives and saves partial results (in tests 64 of 82 and 45 of 50
vendors, no page text, no product-page visit). Free
instances also can't receive private-network traffic. To try it on the free plan anyway, set the collector
plan to `free` and set `BACKEND_URL` on the site to the collector's public URL.

## API

| Method | Path | |
|---|---|---|
| GET | `/health` | storage mode, server-side AI key present |
| GET | `/api/briefs` · `/api/briefs/{slug}` | saved briefs |
| POST | `/api/briefs/generate` · `/api/briefs/generate/stream` | `{brand_name, domain, llm?, run_analysis?}`; stream = NDJSON progress |
| POST | `/api/briefs/{slug}/analyze` | (re)write the AI verdict from saved data |
| POST | `/api/llm/check` | validate an AI key, list models |

The site exposes these through `/api/collector/*` (read and generate only).

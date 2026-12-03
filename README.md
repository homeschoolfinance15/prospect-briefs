# Prospect Briefs

Pre-call research on e-commerce brands, built for **Laurence (YC W26)**, which bids ads on expected profit
per click instead of ROAS (Amazon Sponsored Ads and DSP live, Meta in beta, Google next).

Enter a website, or paste a list. A real browser visits the store and the public ad libraries; in about a
minute per brand you get:

- **Amazon & ad channels:** Amazon ad tags that load on the site, Buy with Prime, links to Amazon and the
  ASINs in them, Amazon text, where-to-buy widgets. "Tracking tags found for" each ad platform the storefront
  sends requests to (Amazon Ads, Meta, Google Ads, TikTok, Snap, Pinterest, Reddit, Microsoft, X, LinkedIn,
  The Trade Desk, AppLovin, Criteo, Taboola…), with request counts and pixel / account IDs.
- **Ad activity:** the brand's own active ads in the public Meta Ad Library (count, new in the last 30 days,
  days running, formats, where the ads link: brand site vs Amazon vs other, offer terms in the copy, the
  longest-running ads) and in the Google Ads Transparency Center (ad count, text / image / video, Search /
  YouTube / Shopping, advertiser accounts, last shown). Counts only: neither library shows spend for these ads.
- **Profit signals** from the public catalog: product count, price points, share of variants on sale and
  markdown depth, free-shipping threshold vs. median price, subscriptions and bundles, launch pace.
- **Break-even ROAS calculator:** order value and discount from the site, your assumptions for COGS,
  shipping, payment fees and returns. It shows the ROAS where the median order breaks even and profit or loss
  per $1,000 of ad spend at 1.5–4× ROAS, with every step's formula and the source of each input.
- **Tracking & measurement:** Meta pixel IDs and the events each one sent (PageView count and event IDs),
  first-party / server-side tracking endpoints, attribution tools, and every vendor the storefront contacts,
  including tags injected at runtime.
- **An optional AI verdict** (free Gemini key): a fit score for Laurence, every vendor named and categorized,
  and call prep with discovery questions, likely objections and back-of-envelope math.

Collected sections state only what was found (counts, IDs, URLs, arithmetic), never causes. AI claims are
tagged **fact**, **math** or **hypothesis**. Anything that couldn't be collected is listed as a data gap.

![A brief](docs/brief.png)

**Batch mode** (`/batch`): paste brands; they're scanned one after another and saved as each finishes. Sort by
Amazon signals, ad channels, Meta active ads, % of Meta ads linking to Amazon, catalog size or break-even ROAS,
and export a CSV.

![Batch mode](docs/batch.png)

## Run it

Two processes: the Python backend (collection, AI, storage) and the Next.js site (the UI).

```bash
# 1. Python backend: FastAPI + Playwright (Python 3.12)
cd backend
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/playwright install chromium
.venv/bin/uvicorn main:app --port 8000 --loop asyncio

# 2. Site, in a second terminal
cd frontend
npm install
npm run dev            # http://localhost:3000
```

No configuration needed: briefs are saved as JSON in `backend/data/briefs/`. For the AI verdict, click
**Add AI key** on the site and paste a free [Gemini key](https://aistudio.google.com/apikey); it stays in your
browser and is sent only with a request. Optional settings live in `backend/.env` (see `backend/.env.example`):
`MYSQL_URL` for MySQL / TiDB storage, `LLM_API_KEY` for a server-side key, `COLLECT_AD_ACTIVITY=false` to skip
the ad libraries. The site finds the backend at `http://127.0.0.1:8000`, or `BACKEND_URL`.

From the command line, without the site:

```bash
cd backend
.venv/bin/python run_local.py --brand "Graza" --domain graza.co
.venv/bin/python run_local.py --batch brands.txt --csv out.csv     # "Brand, domain" per line, 20 s apart
.venv/bin/python smoke_collectors.py --domain graza.co --brand Graza --only ads   # one step, nothing saved
```

Or both in containers: `docker compose up --build`, then open http://localhost:3000.

## Deploy to Google Cloud (Cloud Run)

Two Cloud Run services, built in the cloud from the two Dockerfiles:

| Service | From | Size | Why |
|---|---|---|---|
| `prospect-briefs-api` | `backend/Dockerfile` | 2 GiB, 2 CPU, 1 instance, 15 min timeout | Runs headless Chromium; one browser at a time, the rest queue |
| `prospect-briefs-web` | `frontend/Dockerfile` | 512 MiB | The site; calls the api server-to-server |

```bash
# once: install the gcloud CLI, then
gcloud auth login
# deploy (re-run to redeploy); MYSQL_URL and LLM_API_KEY are optional
PROJECT_ID=your-project MYSQL_URL='mysql://USER:PASS@HOST:4000/briefs?ssl=true' ./deploy/gcp/deploy.sh
```

The script enables the APIs, stores secrets in Secret Manager, builds both images with Cloud Build (no local
Docker needed), deploys them, and prints the site URL. The api is public but every call except `/health` needs
a random `X-Backend-Token` that only the site's server knows. Both services scale to zero when idle, so you
pay mainly while scans run.

**Site on Vercel instead:** run the script with `SKIP_WEB=1` to deploy only the backend. Then import the repo
in Vercel with **Root Directory** `frontend` and set `BACKEND_URL` (the backend's Cloud Run URL) and
`BACKEND_TOKEN` (`gcloud secrets versions access latest --secret=pb-backend-token`). Scans stream through a
Vercel function that allows up to 300 s (`maxDuration`); on a plan with a lower limit, long scans with the AI
verdict can be cut off (the page says the connection dropped; run it again or skip the AI step).

**Storage:** Cloud Run's disk is temporary. Set `MYSQL_URL` to keep briefs: a free
[TiDB Cloud Serverless](https://tidbcloud.com) database works (MySQL-compatible), or Cloud SQL for MySQL. The
table is created on first use.

**From a data center:** stores and the ad libraries can treat cloud IPs differently from a home connection (bot
checks, login walls). Anything blocked shows up in the brief as a data gap rather than an error.

## How it works

```
backend/
  main.py                 FastAPI: generate (NDJSON progress), list / get briefs, analyze, key check, health
  service.py              collect → optional AI brief → save; one collection at a time
  collector/
    catalog.py            products.json (+ meta.json), else sitemap + JSON-LD, else a headless browser
    storefront.py         homepage + one product page in headless Chromium; every request recorded, then
                          grouped into vendors; Meta pixel audit; first-party tracking; free-shipping threshold
    signals.py            Amazon signals and ad-platform tags from those requests and the page DOM
    ads.py                Meta Ad Library and Google Ads Transparency Center
    pipeline.py           orchestration: timeouts, data gaps, derived math
  analyzer.py             AI brief via any OpenAI-compatible API (Gemini by default)
  db.py                   storage: MySQL (MYSQL_URL) or local JSON files
frontend/
  app/api/[...path]       same-origin proxy to the backend (only the calls the UI makes)
  app/, components/       brief page, batch mode, settings
  lib/roas.ts             break-even ROAS math (pure functions, runs in the browser)
```

**Ad libraries.** Meta: search active US ads for the brand (exact phrase, then keyword, then the domain and
its name; for names under 4 letters the domain's name goes second), pick the page whose name matches the brand as whole words or whose ads link to the
domain (pages whose ads all link to another site are rejected), then load only that page's ads
(`view_all_page_id`) and parse up to 100 from the JSON the Ad Library embeds. Google: the Transparency
Center's domain search, with exact counts per format and platform from the same search filtered one way at a
time. Redirecting domains are followed first (tryfi.com → fitracking.com).

The browser runs a low-memory profile (images answered with a 1×1 GIF, media and fonts not downloaded, one
renderer, a request cap per page) and one collection runs at a time.

### Measured (Dec 3, 2026, US)

| Brand | Total | Ad channels tagged | Amazon signals | Meta active ads | New in 30 days | Meta ads → site / Amazon | Google ads |
|---|---|---|---|---|---|---|---|
| Magic Spoon | 67 s | 11 | 1 (Amazon ad tags) | 140–148 | 15 of 100 | 100% / 0% | ~200 (7 Shopping) |
| Graza | 44 s | 6 | 0 | 338 | 7 of 100 | 91% / 6% | 77–86 (13 Shopping) |
| eufy | 52 s | 14 | 2 (ad tags, ASIN links) | 364 | 100 of 100 | 92% / 0% | ~4K (~300 Shopping) |
| Pit Viper | 35 s | 6 | 1 (Amazon links) | 18 | 18 of 18 | 100% / 0% | ~500 (80 Shopping) |
| Fi (fitracking.com) | – | – | – | 110 | 99 of 100 | 100% / 0% | ~200 (54 Shopping) |
| Bug Knit | 57 s | 0 | 0 | not found | – | – | 0 |

## Limits

- Only the brand's own pages (homepage and one product page) are visited. amazon.com is not, so "no Amazon
  signals" means none on the brand's site, not that the brand isn't on Amazon.
- No clicks, checkout or cookie-consent interaction: consent-gated tags may not load.
- A tag says the brand measures for a platform, not that it spends there.
- Ad counts are a proxy for activity, not spend. Meta stats (age, formats, landing, offers) cover the ads parsed
  (up to 100), not every active ad; Ad Library start dates count relaunched, duplicated and DCO ads as new. A
  brand advertising under a page whose name and links don't match it is reported as not found, not as 0.

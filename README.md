# Prospect Briefs

Pre-call research on e-commerce brands: what they sell and at what margins, which ad platforms they're set up
for, and how much they're advertising on Amazon, Meta and Google.

Enter a website, or paste a list. A real browser visits the store, the public ad libraries and one Amazon
search; in about a minute and a half per brand you get:

- **Amazon & ad channels:** Amazon ad tags that load on the site, Buy with Prime, links to Amazon and the
  ASINs in them, Amazon text, where-to-buy widgets. "Tracking tags found for" each ad platform the storefront
  sends requests to (Amazon Ads, Meta, Google Ads, TikTok, Snap, Pinterest, Reddit, Microsoft, X, LinkedIn,
  The Trade Desk, AppLovin, Criteo, Taboola…), with request counts and pixel / account IDs.
- **Amazon search for the brand's name:** one logged-out amazon.com search for the brand's own name (page 1):
  how many sponsored slots are the brand's own vs competitors', which competitors bid on the name, whether the
  top Sponsored Brands banner is theirs, and their share of the top 10 organic results. Every slot is listed in
  page order (sponsored products, banners, video, carousels, brand ads), with where its brand name came from.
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
- **An optional AI brief** (free Gemini key): a summary, a martech maturity stage, every vendor named and
  categorized, and call prep with discovery questions, likely objections and back-of-envelope math.

Collected sections state only what was found (counts, IDs, URLs, arithmetic), never causes. AI claims are
tagged **fact**, **math** or **hypothesis**. Anything that couldn't be collected is listed as a data gap.

![A brief](docs/brief.png)

**Batch mode** (`/batch`): paste brands; they're scanned one after another and saved as each finishes. Sort by
Amazon signals, own-name sponsored slots (theirs/total), competitors on their name, ad channels, Meta active
ads, % of Meta ads linking to Amazon, catalog size or break-even ROAS, and export a CSV.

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

No configuration needed: briefs are saved as JSON in `backend/data/briefs/`. For the AI brief, click
**Add AI key** on the site and paste a free [Gemini key](https://aistudio.google.com/apikey); it stays in your
browser and is sent only with a request. Optional settings live in `backend/.env` (see `backend/.env.example`):
`MYSQL_URL` for MySQL / TiDB storage, `LLM_API_KEY` for a server-side key, `COLLECT_AD_ACTIVITY=false` to skip
the ad libraries, `COLLECT_AMAZON=false` to skip the Amazon search. The site finds the backend at `http://127.0.0.1:8000`, or `BACKEND_URL`.

From the command line, without the site:

```bash
cd backend
.venv/bin/python run_local.py --brand "Graza" --domain graza.co
.venv/bin/python run_local.py --batch brands.txt --csv out.csv     # "Brand, domain" per line, 20 s apart
.venv/bin/python run_local.py --brand "Graza" --domain graza.co --no-amazon   # skip the Amazon search
.venv/bin/python smoke_collectors.py --domain graza.co --brand Graza --only ads   # one step, nothing saved
.venv/bin/python smoke_collectors.py --domain graza.co --brand Graza --only amazon
```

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
    amazon.py             Amazon search for the brand's name: sponsored slots, competitors, organic share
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

**Amazon search.** One logged-out search for the brand's name on amazon.com, page 1, read in page order:
every result (`data-asin` cards, sponsored or not), the Sponsored Brands banner at the top, sponsored video units,
sponsored carousels and the "Brands related to your search" unit. The brand's Amazon name is confirmed from one
product page byline ("Visit the X Store" / "Brand: X"): a product the brand's site links to, else the first
result showing the brand. A slot's brand comes from the card's brand line, the ad's logo, the same product
elsewhere on the page, or up to 3 product-page bylines; names match only as whole words ("Pit Viper" is not
"Pit Viper Lights", and a longer name starting with the brand's, like "eufy Security", is counted as unknown,
not as a competitor). Anything else stays "unknown". At most 5 page loads per brand, 2–4 s apart; a captcha
or error page stops the step and is reported as "blocked", never as 0.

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

### Amazon search for the brand's name (Dec 4, 2026, US, logged out)

| Brand (search) | Sponsored slots that are theirs | Competitors on their name | Top banner | Top 10 organic theirs | Unknown slots |
|---|---|---|---|---|---|
| Pit Viper | 10 of 24 | 8 (Oakley, AEVIXC, FMY…) | theirs | 9 | 5 |
| Caraway | 8 of 21 | 10 (Our Place, HexClad…) | theirs | 10 | 0 |
| Cocofloss (Amazon brand "Cocolab") | 10 of 28 | 9 (RAZOKO, Dr. Emma, drTung's…) | theirs | 9 | 1 |
| Peak Design | 8 of 19 | 4 (Bellroy, BLACKRAPID…) | competitor (Bellroy) | 10 | 7 |
| Fi (fitracking.com) | 10 of 16 | 5 | theirs | 10 | 1 |
| eufy | 1 of 19 | 5 (aosu, WYZE…) | theirs | 2 | 12 (4 "eufy Security") |
| Graza | 1 of 12 | 10 | none shown | 10 | 0 |
| Magic Spoon | 0 of 26 | 8 (mostly spoon and utensil sellers) | none shown | 10 | 17 |
| Bug Knit | not found | 10 | none shown | 0 | 0 |

About 30 s and 4–5 page loads per brand. No captcha in about 85 Amazon page loads that day. Six slot brands were
checked against their product pages separately (Oakley, FMY, LEGEND COOKWARE, Caraway, Bellroy, PGYTECH) and
matched; the PGYTECH slot had been left as unknown, not guessed. Slots rotate: Graza had 0 of 15 twenty minutes
earlier.

## Limits

- The storefront visit covers the brand's own pages (homepage and one product page), so "no Amazon signals"
  means none on the brand's site; the separate Amazon search shows whether the brand appears on amazon.com.
- No clicks, checkout or cookie-consent interaction: consent-gated tags may not load.
- A tag says the brand measures for a platform, not that it spends there.
- Ad counts are a proxy for activity, not spend. Meta stats (age, formats, landing, offers) cover the ads parsed
  (up to 100), not every active ad; Ad Library start dates count relaunched, duplicated and DCO ads as new. A
  brand advertising under a page whose name and links don't match it is reported as not found, not as 0.
- Amazon search: one logged-out search at one moment from your location (Amazon shows its "Deliver to" location
  on the brief); sponsored slots rotate between searches and no spend or bids are visible. Amazon's Conditions
  of Use prohibit automated data collection, so the step runs at very low volume (one search and up to 4 product
  pages per brand, 2–4 s apart), stops at the first captcha and can be turned off with `COLLECT_AMAZON=false`.
- A local tool: both processes run on your machine (the backend needs a real browser and about 1 GB of memory).

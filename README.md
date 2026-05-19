# Hire Purpose

![Landing page](assets/1.png)

Most job search tools help you present yourself better. Hire Purpose asks a different question: is this company even worth your time?

Describe your background once. The system discovers relevant companies, pulls live job data and recent news, scores each one against your profile using an LLM reasoning layer, and returns a ranked dashboard — before you apply.

---

## What makes this agentic

This isn't a wrapper around a job board API. It's a multi-step reasoning pipeline that runs autonomously on a schedule and on demand:

1. **Profile extraction** — free-text bio → structured keywords, stack, roles, and summary via Groq
2. **Company discovery** — Groq suggests candidates, each slug is validated live against Greenhouse / Lever / Ashby APIs; if fewer than 5 resolve, a second round runs automatically
3. **Signal collection** — for each company in parallel: live job listings (with salary metadata), last 30 days of news via GNews, and a Wikipedia summary
4. **LLM scoring** — all signals feed a single Groq prompt tuned to the candidate's profile; returns score 1–10, recommendation, flags, and reasoning
5. **Digest delivery** — top results emailed via Resend with a dark-mode HTML template
6. **Live feedback loop** — dashboard polls `/status` every 7s; page updates automatically when analysis completes

The same pipeline runs on demand (parallel, fast) and on a daily cron (sequential, rate-limit-safe). Both paths call identical logic — no divergence.

---

## Dashboard

![Dashboard — profile input, score chart, and company analysis cards](assets/2.png)

The dashboard gives you the full picture in one scroll. At the top, an interactive SVG chart plots every tracked company by score — dots sized by role count, colored green (strong fit) or amber (weak fit), with a hover tooltip. Below it, the profile panel lets you describe your background in plain text, set a location, and optionally specify target companies. Clicking **Search** saves your profile, discovers or validates companies, and kicks off the analysis pipeline in the background while skeleton cards hold the layout.

Each company card shows:
- Score out of 10 with a color-coded progress bar
- One-line recommendation
- Signal flags (e.g. `strong_fit_signal`, `high total role count`, `early-stage risk`)
- LLM reasoning paragraph
- Expandable role accordion with direct apply links and salary data where available

---

## Account page

![Account — profile summary, stats, and cached company results](assets/3.png)

Signing in stores your email in KV and unlocks the account page. It shows your profile summary and keyword pills, a live stat count of companies tracked and total open roles found, and your full cached analysis results — all rendered against the same animated canvas backdrop. At the bottom, **Export Cheatsheet** fires `POST /export`: the server reads all your company records, builds a dark-mode HTML email with every company as a section header and every role as a direct apply link, and sends it via Resend. One click, everything in your inbox.

---

## Compare mode

![Compare mode — two companies selected, ready for head-to-head analysis](assets/4.png)

Select any two company cards and a compare bar appears at the bottom of the screen. Clicking **Compare these 2** sends both full company records plus your profile to Groq for a direct head-to-head. The response — winner slug and a 1–2 sentence explanation — renders in a glass modal overlay. No page reload, no extra navigation.

---

## Architecture

```
POST /auth
    └── KV: meta:email → redirect → GET /account

GET /account
    └── profile bento, stats, cached company cards, export button

POST /profile
    └── Groq (resume parser)
            ├── KV: meta:profile  { bio, location, keywords, stack, roles, summary }
            └── KV: meta:watchlist  [{ name, slug }, ...]

POST /run  ←── "Search" button  (202, runs in background via waitUntil)
    │
    └── runAnalysis(env, parallel=true)  ──────────────────────┐
                                                                │
Cron trigger (0 9 * * *)                                       │
    └── runAnalysis(env, parallel=false)  ◄────────────────────┘
            │
            ├── KV: meta:profile  → profileLines (includes location)
            ├── KV: meta:watchlist → companies (max 10)
            │       └── if empty → discoverCompanies()
            │                 ├── Groq: suggest 15 candidates
            │                 ├── validateSlugs()
            │                 │     ├── Greenhouse API  (live slug check)
            │                 │     ├── Lever API       (live slug check)
            │                 │     └── Ashby API       (live slug check)
            │                 └── if <5 valid → round 2 (10 more, excluding tried)
            │
            └── for each company:
                  ├── jobFetcher
                  │     ├── Greenhouse API  (board info + jobs + salary metadata)
                  │     ├── Lever API       (fallback, salary from salaryRange/compensation)
                  │     └── Ashby API       (fallback)
                  │
                  ├── signalFetcher
                  │     ├── GNews API       (last 30 days, 10 articles)
                  │     └── Wikipedia REST  (company summary, free, no key)
                  │
                  └── analyzeCompany
                        └── Groq llama-3.3-70b-versatile
                                └── KV: company:{slug}  (7-day TTL)

                  After all companies complete:
                  ├── KV: meta:lastRun updated
                  ├── KV: meta:analyzing deleted  (triggers client polling to reload)
                  └── Resend API → email digest (top 5, dark-mode HTML, dashboard link)

POST /export
    └── reads all company:{slug} from KV → builds role cheatsheet email → Resend

POST /compare
    └── Groq llama-3.3-70b-versatile → { winner, insight } → glass modal

GET /manifesto
    └── Author's Note page (inverted canvas backdrop, full essay)

GET /logout
    └── deletes meta:email from KV → redirect /dashboard

GET /status
    └── { analyzing: bool, lastRun: string, companies: number }
            └── polled every 7s by dashboard JS — triggers auto-reload when done

GET /dashboard
    ├── Landing section (full-viewport animated canvas)
    │     ├── Amber/teal sphere with sine-wave fold lines
    │     ├── Ambient amber orb — rests at viewport anchor, follows mouse on hover,
    │     │     drifts back after 1s idle
    │     ├── Right-side minimal nav: Login/Log Out, Contact (mailto), Manifesto, About
    │     │     └── About → inline social dropdown (GitHub, LinkedIn, Twitter,
    │     │                   Instagram, Facebook, Spotify)
    │     ├── Center headline — "Our Scout, Your Calling."
    │     ├── Bottom-left testimonial
    │     └── Scroll arrow (center bottom)
    ├── Interactive score chart (SVG, glowing dot nodes, bezier curve)
    ├── Profile panel — Background, Location, Desired Tech Companies
    │     ├── Save Profile  — prompts sign-in if unauthenticated
    │     └── Search        — saves, discovers/validates companies, runs pipeline
    ├── Company cards (2-col bento grid, role accordion, salary pills, flag pills)
    └── Compare mode → floating bar → POST /compare → glass modal
```

---

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Cloudflare Workers (edge, zero cold start) |
| Config | Wrangler v4+ |
| Storage | Cloudflare KV (JOB_SIGNALS namespace) |
| Company discovery | Groq (suggest) + Greenhouse / Lever / Ashby APIs (live slug validation) |
| Job boards | Greenhouse API, Lever API, Ashby API |
| News | GNews REST API |
| Company context | Wikipedia REST API (free, no key) |
| LLM | Groq — llama-3.3-70b-versatile |
| Email | Resend API |
| Language | TypeScript (strict mode) |

---

## How it works

**Stage 1 — Profile extraction**
Describe your background in plain text — skills, experience, target roles, salary target, location. Groq parses it into structured keywords, tech stack, and role types.

**Stage 2 — Company discovery (automatic)**
Leave Desired Tech Companies empty and the system finds 10 relevant companies automatically. Groq suggests 15 candidates based on your domain and role profile, then each slug is validated live against Greenhouse, Lever, and Ashby. Only companies with active job boards make it through. If fewer than 5 survive, a second round runs with fresh suggestions.

**Stage 3 — Company scoring**
Runs on demand via **Search** and automatically every day at 9 AM UTC via cron — both call the same `runAnalysis` function. The dashboard variant runs all companies in parallel to fit inside Cloudflare's 30-second budget; the cron variant runs sequentially to avoid Groq TPM spikes. Each company gets: open roles with salary data, last 30 days of news, and a Wikipedia summary — all fed into a single Groq prompt that returns score, recommendation, flags, and reasoning.

**Stage 4 — Live loading state**
Clicking Search immediately shows skeleton card placeholders. The dashboard polls `/status` every 7 seconds. When `meta:analyzing` is deleted from KV, the page scrolls directly to the results section — no manual refresh, no jump to the top.

**Stage 5 — Head-to-head comparison**
Select two company cards, click Compare. Their full KV records plus your profile go to Groq for a direct comparison. Returns winner and a 1–2 sentence explanation rendered in a glass modal.

**Stage 6 — Export cheatsheet**
From the account page, one click sends a full role dump to your inbox: every company as a header, every open role as a direct apply link, salary inline where available.

---

## Deploy steps

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create the KV namespace:
   ```bash
   npx wrangler kv namespace create JOB_SIGNALS
   npx wrangler kv namespace create JOB_SIGNALS --preview
   ```
   Paste the returned IDs into `wrangler.toml` under `[[kv_namespaces]]`.

3. Deploy the worker:
   ```bash
   npx wrangler deploy
   ```

4. Set all secrets:
   ```bash
   npx wrangler secret put GNEWS_API_KEY
   npx wrangler secret put GROQ_API_KEY
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put ALERT_EMAIL
   npx wrangler secret put DASHBOARD_URL
   ```

5. Open your dashboard URL, fill in your background, leave Desired Tech Companies empty, and click **Search**.

---

## Local development

Add secrets to `.dev.vars` (git-ignored):
```
GNEWS_API_KEY=your_key
GROQ_API_KEY=your_key
RESEND_API_KEY=your_key
ALERT_EMAIL=you@example.com
DASHBOARD_URL=http://localhost:8787
```

Run the dev server:
```bash
npx wrangler dev
```

Test each layer:
```bash
curl http://localhost:8787/status
curl "http://localhost:8787/jobs?slugs=reddit,stripe"
curl "http://localhost:8787/signals?company=Reddit"
curl "http://localhost:8787/analyze?company=Reddit&slug=reddit"
curl -X POST http://localhost:8787/run
curl -X POST http://localhost:8787/export
curl -X POST http://localhost:8787/compare \
  -H "Content-Type: application/json" \
  -d '{"slugs":["benchling","recursion"]}'
open http://localhost:8787/dashboard
open http://localhost:8787/account
open http://localhost:8787/manifesto
```

Test the cron:
```bash
npx wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=0+9+*+*+*"
```

---

## Environment variables

| Variable | Source | Purpose |
|---|---|---|
| `GNEWS_API_KEY` | gnews.io | Recent company news |
| `GROQ_API_KEY` | console.groq.com | Profile extraction, company discovery, scoring, comparison |
| `RESEND_API_KEY` | resend.com | Daily digest + export cheatsheet |
| `ALERT_EMAIL` | your email | Digest recipient (overrides email from sign-in) |
| `DASHBOARD_URL` | your deployed worker URL | Link in digest and export emails |

---

## KV key reference

| Key | TTL | Purpose |
|---|---|---|
| `meta:profile` | none | Stored profile (bio, location, extracted keywords) |
| `meta:watchlist` | none | Company list — set manually or auto-discovered |
| `meta:email` | none | Sign-in email (cleared on logout) |
| `meta:lastRun` | none | ISO timestamp of last completed analysis |
| `meta:analyzing` | none | Present while analysis is running; deleted on completion |
| `company:{slug}` | 7 days | Per-company analysis record |

---

## Customization

Fork, deploy, describe yourself — that's it. The only things you configure are:

1. **Background** — describe your experience, skills, and what you're looking for. Include a target salary and the LLM factors it in.
2. **Location** — city, state, or "Remote". Passed to every scoring prompt.
3. **Desired Tech Companies** — optional. Leave empty for automatic discovery, or specify your own as `Name:slug`, one per line, up to 10.

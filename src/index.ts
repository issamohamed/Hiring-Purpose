import { fetchJobsForSlugs } from "./jobFetcher";
import type { JobPosting } from "./jobFetcher";
import { fetchCompanySignals } from "./signalFetcher";
import { analyzeCompany, deriveRoleKeywords } from "./analyzeCompany";
import type { CompanyAnalysis } from "./analyzeCompany";

export interface Env {
  JOB_SIGNALS: KVNamespace;
  GNEWS_API_KEY: string;
  GROQ_API_KEY: string;
  RESEND_API_KEY: string;
  ALERT_EMAIL: string;
  DASHBOARD_URL: string;
}

// --- Types ---

interface Company {
  name: string;
  slug: string;
}

interface TopRole {
  title: string;
  applyUrl: string;
  salary: { amount: string; type: "yearly" | "hourly" } | null;
}

interface CompanyRecord {
  name: string;
  slug: string;
  platform: string;
  roleCount: number;
  topRoles: TopRole[];
  analysis: CompanyAnalysis | null;
  fetchedAt: string;
}

interface ExtractedProfile {
  keywords: string[];
  stack: string[];
  roles: string[];
  summary: string;
}

interface StoredProfile {
  bio: string;
  location?: string;
  extracted: ExtractedProfile;
  createdAt: string;
}

// --- Defaults ---

const DEFAULT_PROFILE_LINES = [
  "Software engineer with full stack experience",
  "Tech stack: React, Node.js, PostgreSQL",
  "Target roles: software engineer, full stack developer, platform engineer",
];

const DEFAULT_COMPANIES: Company[] = [
  { name: "Stripe",    slug: "stripe"    },
  { name: "Reddit",    slug: "reddit"    },
  { name: "Airbnb",    slug: "airbnb"    },
  { name: "Anthropic", slug: "anthropic" },
];

const KV_TTL = 60 * 60 * 24 * 7;

// --- Company discovery: Groq suggest → live slug validation ---

async function groqSuggestCompanies(
  profileLines: string[],
  apiKey: string,
  count: number,
  exclude: string[] = []
): Promise<Company[]> {
  const excludeNote = exclude.length
    ? `\nDo NOT repeat these slugs (already tried): ${exclude.join(", ")}`
    : "";

  const system = `You are a job market expert. Given a candidate profile, suggest exactly ${count} companies that are strong hiring matches.

Rules:
- Companies must actively hire for roles matching the candidate's skills and domain
- Only suggest companies that use Greenhouse, Lever, or Ashby for their job boards
- The slug must be the EXACT lowercase identifier used in their job board URL:
  boards.greenhouse.io/<slug>  OR  jobs.lever.co/<slug>  OR  jobs.ashbyhq.com/<slug>
- For non-tech backgrounds (biology, healthcare, education, social work, environment, arts, etc.),
  focus on biotech startups, research organizations, hospitals, nonprofits, and mission-driven companies
- Mix established names and growth-stage companies; prioritize domain and role fit above all else

Tech examples: Stripe→"stripe", Anthropic→"anthropic", Notion→"notionhq", Asana→"asana"
Biotech/life-science examples: Benchling→"benchling", Recursion→"recursion", Ginkgo Bioworks→"ginkgoworks",
  10x Genomics→"10xgenomics", Freenome→"freenome", Color Health→"color", AbSci→"absci",
  Zymergen→"zymergen", Pacific Biosciences→"pacificbiosciences", Seer Bio→"seerbio",
  Spring Health→"springhealth", Hims & Hers→"hims", Devoted Health→"devoted"
Mission-driven / non-profit: Patagonia→"patagonia", Khan Academy→"khanacademy",
  Teach For America→"teachforamerica", Code for America→"codeforamerica"
Healthcare / services: Included Health→"includedhealth", Ro→"ro", Nuna→"nuna"${excludeNote}

Return strict JSON only: { "companies": [{ "name": string, "slug": string }] }
Return exactly ${count} companies.`;

  let res: Response;
  try {
    res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        max_tokens: 600,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: `Candidate profile:\n${profileLines.join("\n")}` },
        ],
      }),
    });
  } catch { return []; }

  if (!res.ok) return [];

  try {
    const envelope = (await res.json()) as { choices: { message: { content: string } }[] };
    const parsed = JSON.parse(envelope.choices[0]?.message.content ?? "{}") as { companies?: Company[] };
    return parsed.companies ?? [];
  } catch { return []; }
}

async function validateSlugs(companies: Company[]): Promise<Company[]> {
  const results = await Promise.all(
    companies.map(async (c): Promise<Company | null> => {
      try {
        const r = await fetch(`https://boards-api.greenhouse.io/v1/boards/${c.slug}`);
        if (r.ok) return c;
      } catch {}
      try {
        const r = await fetch(`https://api.lever.co/v0/postings/${c.slug}?limit=1&mode=json`);
        if (r.ok) {
          const data = await r.json();
          if (Array.isArray(data)) return c;
        }
      } catch {}
      try {
        const r = await fetch("https://api.ashbyhq.com/posting-public/job-board", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ organizationHostedJobsPageName: c.slug }),
        });
        if (r.ok) {
          const data = await r.json() as { results?: { jobPostings?: unknown[] } };
          if (Array.isArray(data.results?.jobPostings)) return c;
        }
      } catch {}
      return null;
    })
  );
  return results.filter((c): c is Company => c !== null);
}

async function discoverCompanies(profileLines: string[], apiKey: string): Promise<Company[]> {
  const round1 = await groqSuggestCompanies(profileLines, apiKey, 15);
  console.log(`[discover] Groq suggested ${round1.length} companies — validating slugs`);

  const valid1 = await validateSlugs(round1);
  console.log(`[discover] ${valid1.length}/${round1.length} slugs resolved`);

  if (valid1.length >= 5) return valid1.slice(0, 10);

  const tried = new Set(round1.map((c) => c.slug));
  const round2 = (await groqSuggestCompanies(profileLines, apiKey, 10, [...tried]))
    .filter((c) => !tried.has(c.slug));
  const valid2 = await validateSlugs(round2);
  console.log(`[discover] round 2: ${valid2.length} more valid`);

  const combined = [...valid1, ...valid2];
  return combined.slice(0, 10);
}

// --- Helpers ---

function buildProfileLines(profile: StoredProfile): string[] {
  const { extracted: e, location } = profile;
  const lines: string[] = [];
  if (e.summary)         lines.push(e.summary);
  if (location)          lines.push(`Location: ${location}`);
  if (e.stack.length)    lines.push(`Tech stack: ${e.stack.join(", ")}`);
  if (e.roles.length)    lines.push(`Target roles: ${e.roles.join(", ")}`);
  if (e.keywords.length) lines.push(`Keywords: ${e.keywords.join(", ")}`);
  return lines.length ? lines : DEFAULT_PROFILE_LINES;
}

function esc(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function scoreColor(score: number): string {
  if (score >= 7) return "#4ade80";
  if (score >= 4) return "#eab308";
  return "#ef4444";
}


// --- Groq: extract structured profile from free-text bio ---

async function extractProfile(bio: string, apiKey: string): Promise<ExtractedProfile | null> {
  const system = `You are a resume parser. Extract structured information from the candidate's bio.
Return strict JSON only.
Schema: { "keywords": string[], "stack": string[], "roles": string[], "summary": string }
- keywords: job-search keywords from the bio (skills, domains, experience types)
- stack: specific technologies mentioned or implied
- roles: job titles or role types the candidate is targeting or qualified for
- summary: one sentence under 30 words describing the candidate`;

  let res: Response;
  try {
    res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        max_tokens: 512,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: bio },
        ],
      }),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  try {
    const envelope = (await res.json()) as { choices: { message: { content: string } }[] };
    return JSON.parse(envelope.choices[0]?.message.content ?? "") as ExtractedProfile;
  } catch {
    return null;
  }
}

// --- Cron: process one company ---

async function processCompany(company: Company, env: Env, profileLines: string[]): Promise<void> {
  try {
    const [jobResults, signals] = await Promise.all([
      fetchJobsForSlugs([company.slug]),
      fetchCompanySignals(company.name, env.GNEWS_API_KEY),
    ]);

    const jobResult = jobResults[0];
    const roles = jobResult?.jobs ?? [];

    const keywords = deriveRoleKeywords(profileLines);
    const sorted = [...roles].sort((a, b) => {
      const score = (t: string) => keywords.filter((k) => t.toLowerCase().includes(k)).length;
      return score(b.title) - score(a.title);
    });

    const analysis = await analyzeCompany(
      { name: company.name, roles: sorted, news: signals.news, wiki: signals.wiki, profileLines },
      env.GROQ_API_KEY
    );

    const record: CompanyRecord = {
      name: company.name,
      slug: company.slug,
      platform: jobResult?.platform ?? "not_found",
      roleCount: roles.length,
      topRoles: sorted.slice(0, 20).map((r) => ({
        title: r.title,
        applyUrl: r.applyUrl,
        salary: r.salary ?? null,
      })),
      analysis,
      fetchedAt: new Date().toISOString(),
    };

    await env.JOB_SIGNALS.put(`company:${company.slug}`, JSON.stringify(record), { expirationTtl: KV_TTL });
    console.log(`[cron] ${company.name} → score ${analysis?.score ?? "null"}`);
  } catch (err) {
    console.error(`[cron] ${company.name} failed:`, err);
  }
}

// --- Cron: send email digest via Resend ---

async function sendDigest(env: Env, companies: CompanyRecord[], profileSummary: string): Promise<void> {
  const recipientEmail = env.ALERT_EMAIL || (await env.JOB_SIGNALS.get("meta:email")) || "";
  if (!env.RESEND_API_KEY || !recipientEmail) return;

  const top5 = [...companies]
    .filter((c) => c.analysis !== null)
    .sort((a, b) => (b.analysis!.score ?? 0) - (a.analysis!.score ?? 0))
    .slice(0, 5);

  const dashUrl = env.DASHBOARD_URL ?? "";
  const date = new Date().toISOString().slice(0, 10);

  const cardRows = top5.map((c) => {
    const { score, recommendation, flags } = c.analysis!;
    const color = score >= 7 ? "#4ade80" : score >= 4 ? "#eab308" : "#ef4444";
    const topFlags = (flags ?? []).slice(0, 2).map((f) => `<span style="background:#1c0a0a;border:1px solid #3d0f0f;color:#f87171;border-radius:20px;padding:2px 8px;font-size:11px;margin-right:4px">${f}</span>`).join("");
    const salaryPill = (() => {
      const s = c.topRoles?.[0]?.salary;
      if (!s) return "";
      const label = s.type === "hourly" ? `${s.amount}/hr` : `${s.amount}/yr`;
      return `<span style="background:#0f1a2e;border:1px solid #1e3a5f;color:#60a5fa;border-radius:20px;padding:2px 8px;font-size:11px;margin-right:4px">${label}</span>`;
    })();
    return `
<tr>
  <td style="padding:16px 20px;border-bottom:1px solid #1c1c1c;background:#111;border-radius:8px">
    <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
      <span style="font-size:15px;font-weight:600;color:#f0f0f0">${esc(c.name)}</span>
      <span style="font-size:20px;font-weight:700;color:${color}">${score}<span style="font-size:11px;color:#484848"> / 10</span></span>
    </div>
    <div style="height:3px;background:#1c1c1c;border-radius:2px;margin-bottom:10px">
      <div style="width:${Math.round((score / 10) * 100)}%;height:100%;background:${color};border-radius:2px"></div>
    </div>
    <div style="font-size:13px;color:#999;margin-bottom:8px">${esc(recommendation)}</div>
    <div>${topFlags}${salaryPill}</div>
  </td>
</tr>`;
  }).join("\n");

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"></head>
<body style="background:#0d0d0d;color:#e5e5e5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;font-size:14px;padding:32px 20px;margin:0">
  <div style="max-width:600px;margin:0 auto">
    <h1 style="font-size:24px;font-weight:700;color:#4afa7f;margin-bottom:4px">Hire Purpose</h1>
    <p style="font-size:12px;color:#4a4a4a;margin-bottom:24px">${date} digest</p>
    <p style="font-size:12px;color:#4a4a4a;border-left:2px solid #222;padding-left:10px;margin-bottom:28px">${esc(profileSummary)}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:0 8px">
      ${cardRows}
    </table>
    <p style="margin-top:28px;font-size:12px;color:#4a4a4a">
      <a href="${esc(dashUrl)}" style="color:#6366f1;text-decoration:none">View full dashboard →</a>
    </p>
  </div>
</body>
</html>`;

  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Hire Purpose <onboarding@resend.dev>",
        to: [recipientEmail],
        subject: `Hire Purpose: ${date} digest`,
        html,
      }),
    });
    console.log("[cron] digest sent to", recipientEmail);
  } catch (err) {
    console.error("[cron] digest send failed:", err);
  }
}

// --- Fluid interactive score chart ---

function renderChart(companies: CompanyRecord[]): string {
  if (companies.length === 0) return "";

  const W = 860, H = 190;
  const padL = 32, padR = 20, padT = 22, padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = companies.length;

  const clr = (s: number) => s >= 7 ? "#4ade80" : s >= 4 ? "#eab308" : "#ef4444";

  const points = companies.map((c, i) => {
    const x = padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
    const score = c.analysis?.score ?? 0;
    const y = padT + plotH - (score / 10) * plotH;
    const r = Math.max(5, Math.min(15, 5 + Math.sqrt(c.roleCount) * 1.1));
    return { x, y, r, score, roles: c.roleCount, name: c.name, color: clr(score) };
  });

  const gridLines = [2, 4, 6, 8, 10].map((v) => {
    const y = (padT + plotH - (v / 10) * plotH).toFixed(1);
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,.04)" stroke-width="1"/>` +
      `<text x="${padL - 5}" y="${(parseFloat(y) + 4).toFixed(1)}" text-anchor="end" fill="rgba(255,255,255,.18)" font-size="9" font-family="system-ui,sans-serif">${v}</text>`;
  }).join("\n    ");

  let pathD = "";
  if (n >= 2) {
    pathD = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    for (let i = 1; i < n; i++) {
      const p = points[i - 1], q = points[i];
      const cpx = ((p.x + q.x) / 2).toFixed(1);
      pathD += ` C ${cpx} ${p.y.toFixed(1)} ${cpx} ${q.y.toFixed(1)} ${q.x.toFixed(1)} ${q.y.toFixed(1)}`;
    }
  }

  const areaD = n >= 2
    ? `${pathD} L ${points[n - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
    : "";

  const xLabels = points.map((p) => {
    const label = p.name.length > 9 ? p.name.slice(0, 8) + "…" : p.name;
    return `<text x="${p.x.toFixed(1)}" y="${(H - padB + 16).toFixed(1)}" text-anchor="middle" fill="rgba(255,255,255,.28)" font-size="9" font-family="system-ui,sans-serif">${esc(label)}</text>`;
  }).join("\n    ");

  const dots = points.map((p) => {
    const isGreen = p.score >= 7;
    const core  = isGreen ? "rgba(74,222,128,1)"   : "rgba(230,165,55,1)";
    const halo  = isGreen ? "rgba(74,222,128,0.45)" : "rgba(210,145,45,0.45)";
    return (
      `<g class="chart-dot" filter="url(#glow-dot)" style="cursor:pointer" data-name="${esc(p.name)}" data-score="${p.score}" data-roles="${p.roles}">` +
      `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="14" fill="${halo}"/>` +
      `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="${core}" opacity=".95"/>` +
      `</g>`
    );
  }).join("\n    ");

  return `<div style="margin-bottom:32px;position:relative">
  <div id="chart-tip" style="position:fixed;background:rgba(8,8,8,.96);border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:9px 14px;font-size:12px;color:#e5e5e5;pointer-events:none;display:none;z-index:50;font-family:system-ui,sans-serif;line-height:1.65;white-space:nowrap;box-shadow:0 8px 32px rgba(0,0,0,.6)"></div>
  <svg viewBox="0 0 ${W} ${H}" style="width:100%;display:block" preserveAspectRatio="xMidYMid meet">
    <defs>
      <linearGradient id="cg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#4ade80" stop-opacity=".1"/>
        <stop offset="100%" stop-color="#4ade80" stop-opacity="0"/>
      </linearGradient>
      <filter id="glow-dot" x="-300%" y="-300%" width="700%" height="700%">
        <feGaussianBlur in="SourceGraphic" stdDeviation="4.5" result="b"/>
        <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
    </defs>
    ${gridLines}
    ${areaD ? `<path d="${areaD}" fill="url(#cg)"/>` : ""}
    ${pathD ? `<path d="${pathD}" fill="none" stroke="rgba(74,222,128,.22)" stroke-width="1.5" stroke-linecap="round"/>` : ""}
    ${xLabels}
    ${dots}
  </svg>
  <script>
  (function(){
    var tip=document.getElementById('chart-tip');
    document.querySelectorAll('.chart-dot').forEach(function(d){
      d.addEventListener('mouseenter',function(e){
        tip.innerHTML='<strong style="color:#f0f0f0">'+d.dataset.name+'</strong><br><span style="color:rgba(255,255,255,.45)">Score </span><strong style="color:#e5e5e5">'+d.dataset.score+'/10</strong> &nbsp;<span style="color:rgba(255,255,255,.2)">·</span>&nbsp; <span style="color:rgba(255,255,255,.45)">'+d.dataset.roles+' open roles</span>';
        tip.style.display='block';
        d.setAttribute('opacity','1');
      });
      d.addEventListener('mousemove',function(e){
        tip.style.left=(e.clientX+18)+'px';
        tip.style.top=(e.clientY-52)+'px';
      });
      d.addEventListener('mouseleave',function(){
        tip.style.display='none';
        d.setAttribute('opacity','.9');
      });
      d.addEventListener('touchstart',function(e){
        var t=e.touches[0];
        tip.innerHTML='<strong style="color:#f0f0f0">'+d.dataset.name+'</strong><br><span style="color:rgba(255,255,255,.45)">Score </span><strong style="color:#e5e5e5">'+d.dataset.score+'/10</strong> &nbsp;<span style="color:rgba(255,255,255,.2)">·</span>&nbsp; <span style="color:rgba(255,255,255,.45)">'+d.dataset.roles+' open roles</span>';
        tip.style.display='block';
        tip.style.left=(t.clientX+18)+'px';
        tip.style.top=(t.clientY-52)+'px';
        setTimeout(function(){tip.style.display='none';},2200);
      },{passive:true});
    });
  })();
  </script>
</div>`;
}

// --- Shared CSS (injected into both dashboard and account pages) ---

function sharedStyles(): string {
  return `
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#000}
body{color:#e5e5e5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;font-size:14px;line-height:1.6}
/* --- Landing (monopo saigon) --- */
.landing{position:relative;width:100%;height:100vh;background:#000;overflow:hidden;font-family:'Roobert','Raleway',system-ui,-apple-system,sans-serif}
#gradient-canvas{position:absolute;top:0;left:0;width:100%;height:100%;z-index:0;display:block}
.landing-grain{position:absolute;inset:0;z-index:2;pointer-events:none;opacity:.048;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");background-repeat:repeat;background-size:180px 180px}
.landing-nav{position:absolute;top:0;left:0;right:0;z-index:10;display:flex;justify-content:space-between;align-items:flex-start;padding:36px 48px 0}
.landing-logo{display:flex;align-items:baseline;gap:14px;color:#fff;line-height:1;user-select:none}
.landing-logo-main{font-size:18px;font-weight:600;letter-spacing:-.02em;font-family:'Roobert','Raleway',sans-serif}
.landing-logo-sub{font-size:13px;font-weight:300;color:rgba(255,255,255,.5);letter-spacing:.02em;font-family:'Roobert','Raleway',sans-serif}
.landing-nav-right{display:flex;flex-direction:column;align-items:flex-end;gap:9px}
.contact-wrap{display:flex;flex-direction:column;align-items:flex-end;gap:9px}
.contact-drop{display:none;flex-direction:column;align-items:flex-end;gap:7px;overflow:hidden}
.contact-drop.open{display:flex}
.contact-drop a{display:flex;align-items:center;gap:7px;color:rgba(255,255,255,.7);text-decoration:none;font-size:10.5px;letter-spacing:.22em;text-transform:uppercase;font-family:'Roobert','Raleway',sans-serif;transition:color .15s}
.contact-drop a:hover{color:#fff}
.contact-drop a svg{flex-shrink:0;opacity:.7}
.landing-nav-link{font-size:10.5px;letter-spacing:.22em;text-transform:uppercase;color:rgba(255,255,255,.7);text-decoration:none;font-family:'Roobert','Raleway',sans-serif;cursor:pointer;transition:color .15s;background:none;border:none;padding:0;line-height:1.5;display:block}
.landing-nav-link:hover{color:#fff}
.landing-h1{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-family:'Raleway',system-ui,sans-serif;font-weight:300;font-size:clamp(28px,3.75vw,60px);color:#fff;white-space:nowrap;text-align:center;z-index:5;margin:0;letter-spacing:-.01em}
.landing-testimonial{position:absolute;bottom:52px;left:48px;z-index:5;max-width:300px}
.landing-testimonial-quote{font-family:'Raleway',system-ui,sans-serif;font-weight:300;font-style:italic;font-size:13px;line-height:1.7;color:rgba(255,255,255,.72);letter-spacing:.01em;margin-bottom:10px}
.landing-testimonial-sig{font-family:'Roobert','Raleway',sans-serif;font-size:10.5px;font-weight:400;letter-spacing:.18em;text-transform:uppercase;color:rgba(255,255,255,.4)}
.landing-scroll-arrow{position:absolute;bottom:36px;left:50%;transform:translateX(-50%);background:none;border:none;cursor:pointer;z-index:5;opacity:.5;transition:opacity .2s;padding:8px;animation:arr-bob 2.2s ease-in-out infinite}
.landing-scroll-arrow:hover{opacity:.9}
@keyframes arr-bob{0%,100%{transform:translateX(-50%) translateY(0)}55%{transform:translateX(-50%) translateY(7px)}}
#mouse-orb{position:fixed;top:0;left:0;width:18px;height:18px;border-radius:50%;pointer-events:none;z-index:9999;opacity:0;transition:opacity .4s;background:radial-gradient(circle,rgba(230,165,55,1) 0%,rgba(170,105,28,0.65) 45%,rgba(60,30,8,0) 100%);box-shadow:0 0 14px 5px rgba(210,145,45,0.40),0 0 34px 12px rgba(140,80,18,0.20);filter:blur(0.5px)}
/* --- App section --- */
#app{background:#070707;background-image:radial-gradient(ellipse 140% 60% at 50% 100%,rgba(110,72,18,0.58) 0%,rgba(38,88,55,0.38) 32%,rgba(14,46,30,0.18) 62%,transparent 80%),radial-gradient(ellipse at 15% 40%,rgba(74,250,127,.04) 0,transparent 55%),radial-gradient(ellipse at 85% 15%,rgba(99,102,241,.04) 0,transparent 55%);padding:28px 20px;min-height:100vh}
.wrap{max-width:900px;margin:0 auto}
.glass{background:linear-gradient(155deg,rgba(255,255,255,0.09) 0%,rgba(255,255,255,0.03) 55%,rgba(0,0,0,0) 100%),rgba(14,42,24,0.78);backdrop-filter:blur(32px);-webkit-backdrop-filter:blur(32px);border:1px solid rgba(255,255,255,0.13);border-radius:16px}
.bento{padding:20px 22px}
header{position:relative;text-align:center;margin-bottom:32px;padding-bottom:24px;border-bottom:1px solid rgba(255,255,255,.05)}
.site-title{font-size:4rem;font-weight:700;color:#4afa7f;letter-spacing:-2px;line-height:1}
.tagline{font-size:13px;color:rgba(255,255,255,.45);font-weight:400;margin-top:7px;letter-spacing:.15px}
.header-meta{font-size:11px;color:rgba(255,255,255,.85);margin-top:10px}
.pill-login{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);color:#c0c0c0;border-radius:20px;padding:9px 24px;cursor:pointer;font-size:13px;font-family:inherit;transition:background .15s,border-color .15s;white-space:nowrap}
.pill-login:hover{background:rgba(255,255,255,.1);border-color:rgba(255,255,255,.18);color:#e5e5e5}
h2{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.9px;color:rgba(255,255,255,.9);margin-bottom:14px}
label{font-size:12px;color:rgba(255,255,255,.9);display:block;margin-bottom:6px}
textarea,input[type=text],input[type=email]{width:100%;background:rgba(0,0,0,.4);border:1px solid rgba(255,255,255,.07);border-radius:10px;color:#d4d4d4;padding:10px 13px;font-size:12px;font-family:inherit;line-height:1.5;outline:none;transition:border-color .15s}
textarea{resize:vertical}
textarea:focus,input[type=text]:focus,input[type=email]:focus{border-color:rgba(255,255,255,.18)}
.btn-primary{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);color:#d4d4d4;border-radius:10px;padding:9px 20px;cursor:pointer;font-size:13px;font-family:inherit;transition:background .15s,border-color .15s}
.btn-primary:hover{background:rgba(255,255,255,.09);border-color:rgba(255,255,255,.18)}
.btn-primary:disabled{opacity:.4;cursor:not-allowed}
.btn-green{background:rgba(74,250,127,.08);border:1px solid rgba(74,250,127,.25);color:#4afa7f}
.btn-green:hover{background:rgba(74,250,127,.14);border-color:rgba(74,250,127,.4)}
.confirm-box{margin-top:14px;padding:10px 14px;background:rgba(74,222,128,.06);border:1px solid rgba(74,222,128,.2);border-radius:10px;font-size:12px;color:#4ade80}
.pills{display:flex;flex-wrap:wrap;gap:5px;margin-top:8px}
.pill{border-radius:20px;padding:2px 9px;font-size:11px}
.pill-kw{background:rgba(129,140,248,.1);border:1px solid rgba(129,140,248,.25);color:#818cf8}
.pill-stack{background:rgba(74,222,128,.08);border:1px solid rgba(74,222,128,.2);color:#4ade80}
.pill-role{background:rgba(251,146,60,.08);border:1px solid rgba(251,146,60,.2);color:#fb923c}
.pill-flag{background:rgba(248,113,113,.08);border:1px solid rgba(248,113,113,.2);color:#f87171}
.pill-loc{background:rgba(167,139,250,.08);border:1px solid rgba(167,139,250,.2);color:#a78bfa}
.profile-grid{display:grid;grid-template-columns:1.7fr 1fr;gap:12px;align-items:start;margin-bottom:12px}
.profile-side{display:flex;flex-direction:column;gap:12px}
.btn-row{display:flex;gap:10px;margin-top:14px;flex-wrap:wrap}
.section-results{margin-top:28px}
.results-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(380px,1fr));gap:12px}
@keyframes card-in{from{opacity:0;transform:translateY(20px)}to{opacity:1;transform:none}}
.card{transition:border-color .2s,transform .15s;animation:card-in .5s cubic-bezier(.25,.46,.45,.94) both}
.card:hover{border-color:rgba(255,255,255,.13);transform:translateY(-1px)}
.co-name{font-size:15px;font-weight:600;color:#f0f0f0;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.score-block{text-align:right;flex-shrink:0}
.score-num{font-size:30px;font-weight:700;line-height:1}
.score-denom{font-size:10px;color:rgba(255,255,255,.3)}
.bar-bg{height:2px;background:rgba(255,255,255,.06);border-radius:2px;margin:10px 0 12px}
.bar-fill{height:100%;border-radius:2px;transition:width .6s cubic-bezier(.4,0,.2,1)}
.rec{font-size:13px;color:rgba(255,255,255,.75);margin-bottom:9px;line-height:1.45}
.reasoning{font-size:12px;color:rgba(255,255,255,.45);line-height:1.55;margin-bottom:10px}
.roles-toggle{display:flex;justify-content:space-between;align-items:center;cursor:pointer;padding:9px 0 3px;color:rgba(255,255,255,.3);font-size:11px;border-top:1px solid rgba(255,255,255,.05);margin-top:8px;user-select:none;transition:color .15s}
.roles-toggle:hover{color:rgba(255,255,255,.65)}
.chevron{font-size:13px;transition:transform .3s cubic-bezier(.4,0,.2,1);display:inline-block}
.roles-panel{max-height:0;overflow:hidden;transition:max-height .35s cubic-bezier(.4,0,.2,1),opacity .25s ease;opacity:0}
.roles-panel.open{max-height:1200px;opacity:1}
.role-item{font-size:11px;color:rgba(255,255,255,.55);padding:5px 0;border-bottom:1px solid rgba(255,255,255,.04);display:flex;justify-content:space-between;align-items:center;gap:8px}
.role-item:last-child{border-bottom:none}
.role-item a{color:#6366f1;text-decoration:none;white-space:nowrap;font-size:10px;flex-shrink:0;opacity:.8}
.role-item a:hover{opacity:1;text-decoration:underline}
.empty{color:rgba(255,255,255,.25);text-align:center;padding:60px 0;font-size:13px}
.card-selected{border-color:rgba(99,102,241,.5) !important;background:rgba(99,102,241,.04) !important}
.card-selected::after{content:"✓";position:absolute;top:14px;right:14px;background:#6366f1;color:#fff;border-radius:50%;width:18px;height:18px;font-size:10px;display:flex;align-items:center;justify-content:center;font-weight:700}
.compare-cta{text-align:center;padding:48px 0 32px;border-top:1px solid rgba(255,255,255,.04);margin-top:12px}
.btn-compare-cta{background:rgba(74,222,128,.07);border:1px solid rgba(74,222,128,.22);color:#4ade80;border-radius:100px;padding:18px 60px;font-size:16px;font-family:inherit;cursor:pointer;letter-spacing:.1px;transition:background .2s,border-color .2s,transform .2s,box-shadow .2s;box-shadow:0 0 0 0 rgba(74,222,128,0)}
.btn-compare-cta:hover{background:rgba(74,222,128,.14);border-color:rgba(74,222,128,.45);transform:translateY(-2px);box-shadow:0 8px 32px rgba(74,222,128,.1)}
.compare-bar{position:fixed;bottom:0;left:0;right:0;background:rgba(10,10,10,.95);backdrop-filter:blur(16px);border-top:1px solid rgba(255,255,255,.07);padding:14px 28px;display:flex;justify-content:space-between;align-items:center;z-index:100}
.compare-bar span{font-size:13px;color:rgba(255,255,255,.65)}
.btn-run-compare{background:rgba(99,102,241,.12);border:1px solid rgba(99,102,241,.3);color:#818cf8;border-radius:10px;padding:8px 20px;cursor:pointer;font-size:13px;font-family:inherit;transition:background .15s}
.btn-run-compare:hover{background:rgba(99,102,241,.2)}
.btn-run-compare:disabled{opacity:.35;cursor:not-allowed}
.modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.8);backdrop-filter:blur(6px);z-index:200;display:flex;align-items:center;justify-content:center;padding:20px}
.modal{background:#0e0e0e;border:1px solid rgba(255,255,255,.09);border-radius:18px;padding:28px;max-width:540px;width:100%;position:relative}
.modal.glass{background:linear-gradient(155deg,rgba(255,255,255,0.09) 0%,rgba(255,255,255,0.03) 55%,rgba(0,0,0,0) 100%),rgba(14,42,24,0.78);backdrop-filter:blur(32px);-webkit-backdrop-filter:blur(32px);border-color:rgba(255,255,255,.13)}
.modal.glass *{color:#fff !important}
.modal-close{position:absolute;top:16px;right:18px;background:none;border:none;color:#333;font-size:18px;cursor:pointer;line-height:1;transition:color .15s}
.modal-close:hover{color:#e5e5e5}
.modal-cols{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:18px}
.modal-col{background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.07);border-radius:12px;padding:16px}
.modal-insight{font-size:13px;color:#c0c0c0;line-height:1.6;border-top:1px solid rgba(255,255,255,.06);padding-top:16px}
.modal-winner{font-size:10px;color:#4ade80;text-transform:uppercase;letter-spacing:.8px;margin-bottom:8px}
.auth-input{margin-bottom:14px}
@keyframes shimmer{0%,100%{opacity:.25}50%{opacity:.65}}
@keyframes spin{to{transform:rotate(360deg)}}
.skeleton{animation:shimmer 1.8s ease-in-out infinite}
.skel-line{background:rgba(255,255,255,.07);border-radius:5px;display:block}
@media(max-width:640px){.landing-nav{padding:20px 20px 0}.landing-h1{letter-spacing:-1.5px}.profile-grid{grid-template-columns:1fr}.results-grid{grid-template-columns:1fr}}
`;
}

// --- Glassmorphic bento card ---

function renderCard(record: CompanyRecord, compareMode = false, index = 0): string {
  const { name, slug, roleCount, topRoles, analysis, fetchedAt } = record;
  if (!analysis) return "";
  const { score, recommendation, flags, reasoning } = analysis;
  const color = scoreColor(score);
  const pct   = Math.round((score / 10) * 100);
  const date  = new Date(fetchedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const safeRoles = topRoles ?? [];

  const flagPills = (flags ?? []).map((f) => `<span class="pill pill-flag">${esc(f)}</span>`).join("");
  const allPills  = flagPills;

  const roleItems = safeRoles.map((r) =>
    `<div class="role-item"><span>${esc(r.title)}</span>${r.applyUrl ? `<a href="${esc(r.applyUrl)}" target="_blank" rel="noopener">apply →</a>` : ""}</div>`
  ).join("");

  const checkbox = compareMode
    ? `<input type="checkbox" class="cmp-check" data-slug="${esc(slug)}" data-name="${esc(name)}" style="accent-color:#6366f1;width:14px;height:14px;cursor:pointer;flex-shrink:0">`
    : "";

  return `<div class="card glass bento" data-slug="${esc(slug)}" style="position:relative;animation-delay:${(index * 0.07).toFixed(2)}s">
  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:4px">
    <div class="co-name">${esc(name)}</div>
    <div style="display:flex;align-items:center;gap:10px">
      <div class="score-block">
        <div class="score-num" style="color:${color}">${score}</div>
        <div class="score-denom">/ 10</div>
      </div>
      ${checkbox}
    </div>
  </div>
  <div class="bar-bg"><div class="bar-fill" style="width:${pct}%;background:${color}"></div></div>
  <div class="rec">${esc(recommendation)}</div>
  ${allPills ? `<div class="pills" style="margin-bottom:10px">${allPills}</div>` : ""}
  <div class="reasoning">${esc(reasoning)}</div>
  ${roleCount > 0
    ? `<div style="font-size:11px;color:rgba(255,255,255,.28);margin-top:6px">${roleCount} open roles · ${date}</div>
  <div class="roles-toggle" onclick="toggleRoles(this)">
    <span>View ${safeRoles.length} roles</span>
    <span class="chevron">›</span>
  </div>
  <div class="roles-panel"><div style="padding-top:6px">${roleItems}</div></div>`
    : `<div style="font-size:11px;color:rgba(255,255,255,.18);margin-top:6px;padding-top:9px;border-top:1px solid rgba(255,255,255,.05)">No current openings · checked ${date}</div>`
  }
</div>`;
}

// --- Dashboard ---

async function renderDashboard(env: Env, showResults: boolean): Promise<string> {
  const [list, lastRunRaw, emailRaw, analyzingRaw, watchlistRaw] = await Promise.all([
    env.JOB_SIGNALS.list({ prefix: "company:" }),
    env.JOB_SIGNALS.get("meta:lastRun"),
    env.JOB_SIGNALS.get("meta:email"),
    env.JOB_SIGNALS.get("meta:analyzing"),
    env.JOB_SIGNALS.get("meta:watchlist"),
  ]);

  const values = await Promise.all(list.keys.map((k) => env.JOB_SIGNALS.get(k.name)));

  const lastRun = lastRunRaw
    ? new Date(lastRunRaw).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })
    : "never";

  const isAnalyzing = !!analyzingRaw;

  // Fresh page load (no ?r=1) clears watchlist so stale results don't show
  if (!showResults && !isAnalyzing) {
    await env.JOB_SIGNALS.delete("meta:watchlist").catch(() => {});
  }

  const effectiveWatchlistRaw = (!showResults && !isAnalyzing) ? null : watchlistRaw;
  const activeWatchlist = effectiveWatchlistRaw ? (JSON.parse(effectiveWatchlistRaw) as Company[]) : [];
  const activeSlugs = new Set(activeWatchlist.map((c) => c.slug));

  const companies = values
    .map((v) => (v ? (JSON.parse(v) as CompanyRecord) : null))
    .filter((r): r is CompanyRecord =>
      r !== null && r.analysis !== null && activeSlugs.has(r.slug))
    .sort((a, b) => (b.analysis!.score ?? 0) - (a.analysis!.score ?? 0));

  const donutHtml  = renderChart(companies);
  const cardsHtml  = companies.length
    ? companies.map((c, i) => renderCard(c, false, i)).join("\n")
    : `<div class="empty">No results yet — fill in your background and click Search.</div>`;

  const slugMap = JSON.stringify(Object.fromEntries(companies.map((c) => [c.slug, c.name])));
  const signedIn = !!emailRaw;
  const logoutAction = "window.location='/logout'";
  const openAuthAction = "document.getElementById('auth-modal').style.display='flex'";
  const authLabel = signedIn ? "Sign Out" : "Sign in";
  const signinAction = signedIn ? logoutAction : openAuthAction;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hire Purpose</title>
<link rel="preconnect" href="https://api.fontshare.com">
<link href="https://api.fontshare.com/v2/css?f[]=roobert@300,400,500,600&display=swap" rel="stylesheet">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Raleway:wght@300;400;600&display=swap" rel="stylesheet">
<style>${sharedStyles()}</style>
</head>
<body>
<div id="mouse-orb" aria-hidden="true"></div>

<!-- Landing -->
<section class="landing">
  <canvas id="gradient-canvas" aria-hidden="true"></canvas>
  <div class="landing-grain" aria-hidden="true"></div>
  <nav class="landing-nav">
    <div class="landing-logo">
      <span class="landing-logo-main">Hire Purpose</span>
      <span class="landing-logo-sub">by Issa Mohamed</span>
    </div>
    <div class="landing-nav-right">
      <a class="landing-nav-link" onclick="${signinAction}">${signedIn ? "Log Out" : "Login"}</a>
      <a class="landing-nav-link" href="mailto:issawork00@gmail.com">Contact</a>
      <a class="landing-nav-link" href="/manifesto">Manifesto</a>
      <div class="contact-wrap">
        <a class="landing-nav-link" onclick="toggleContact(event)">About</a>
        <div class="contact-drop" id="contact-drop">
          <a href="https://github.com/issamohamed" target="_blank" rel="noopener noreferrer">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z"/></svg>
            GitHub
          </a>
          <a href="https://www.linkedin.com/in/issa-mohamed-a2b4a4245/" target="_blank" rel="noopener noreferrer">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 0 1-2.063-2.065 2.064 2.064 0 1 1 2.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>
            LinkedIn
          </a>
          <a href="https://twitter.com/issamohamed23" target="_blank" rel="noopener noreferrer">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-4.714-6.231-5.401 6.231H2.744l7.73-8.835L1.254 2.25H8.08l4.259 5.63 5.905-5.63zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
            Twitter
          </a>
          <a href="https://www.instagram.com/issa101issa/" target="_blank" rel="noopener noreferrer">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zM12 0C8.741 0 8.333.014 7.053.072 2.695.272.273 2.69.073 7.052.014 8.333 0 8.741 0 12c0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98C8.333 23.986 8.741 24 12 24c3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98C15.668.014 15.259 0 12 0zm0 5.838a6.162 6.162 0 1 0 0 12.324 6.162 6.162 0 0 0 0-12.324zM12 16a4 4 0 1 1 0-8 4 4 0 0 1 0 8zm6.406-11.845a1.44 1.44 0 1 0 0 2.881 1.44 1.44 0 0 0 0-2.881z"/></svg>
            Instagram
          </a>
          <a href="https://www.facebook.com/profile.php?id=100038231138445" target="_blank" rel="noopener noreferrer">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>
            Facebook
          </a>
          <a href="https://open.spotify.com/user/uchiaclan" target="_blank" rel="noopener noreferrer">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/></svg>
            Spotify
          </a>
        </div>
      </div>
    </div>
  </nav>
  <h1 class="landing-h1">Our Scout, Your Calling.</h1>
  <div class="landing-testimonial">
    <p class="landing-testimonial-quote">"I used to spend weeks researching companies before applying. Hire Purpose gave me a ranked shortlist in minutes — it even flagged a layoff I had completely missed. It changed how I approach the tech market."</p>
    <span class="landing-testimonial-sig">— Software Engineer, Bay Area</span>
  </div>
  <button class="landing-scroll-arrow" onclick="document.getElementById('app').scrollIntoView({behavior:'smooth'})" aria-label="Scroll to dashboard">
    <svg width="22" height="22" viewBox="0 0 22 22" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M11 3v16M4 13l7 7 7-7" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  </button>
</section>

<!-- App -->
<section id="app">
<div class="wrap">

  <header>
    <div class="site-title">Hire Purpose</div>
    <div class="header-meta">last run: ${esc(lastRun)} &nbsp;·&nbsp; ${companies.length} companies tracked</div>
    <button class="pill-login" id="signin-btn" style="position:absolute;top:0;right:0" onclick="${signinAction}">${authLabel}</button>
  </header>

  <div id="chart-container">${donutHtml}</div>

  <section class="glass bento" style="margin-bottom:20px">
    <h2>Your Profile</h2>
    <div class="profile-grid">
      <div>
        <label for="bio">Background</label>
        <textarea id="bio" rows="7" placeholder="Describe your background, skills, and what you're looking for — e.g. former teacher turned data analyst, self-taught in Python and dbt, targeting analytics engineering roles at mission-driven companies with a salary of 80,000."></textarea>
      </div>
      <div class="profile-side">
        <div>
          <label for="location">Location</label>
          <input type="text" id="location" placeholder="e.g. San Francisco, CA or Remote">
        </div>
        <div id="watchlist-section">
          <label for="watchlist">Desired Tech Companies</label>
          <textarea id="watchlist" rows="8" placeholder="Leave empty to auto-discover companies from your background, or specify your own — one per line as Name:slug e.g.&#10;Stripe:stripe&#10;Notion:notionhq&#10;Airbnb:airbnb"></textarea>
        </div>
      </div>
    </div>
    <div class="btn-row">
      <button class="btn-primary" id="save-btn">Save Profile</button>
      <button class="btn-primary btn-green" id="run-btn">Search</button>
      ${companies.length > 0 ? `<button class="btn-primary" id="clear-btn" onclick="clearResults()" style="background:rgba(239,68,68,.08);border-color:rgba(239,68,68,.3);color:rgba(239,68,68,.75)">Clear Results</button>` : ""}
    </div>
    <div id="confirm-area"></div>
  </section>

  <section class="section-results">
    <h2>Company Analysis</h2>
    <div class="results-grid" id="cards-container">
      ${cardsHtml}
    </div>
    ${companies.length >= 2 ? `
    <div class="compare-cta" id="compare-cta-wrap">
      <button class="btn-compare-cta" onclick="activateCompare()">Compare Companies →</button>
    </div>` : ""}
  </section>

</div>
</section>

<!-- Compare bar -->
<div class="compare-bar" id="compare-bar" style="display:none">
  <span id="compare-label">Tap any two cards to select them</span>
  <div style="display:flex;gap:10px;align-items:center">
    <button class="btn-run-compare" id="run-compare-btn" disabled>Compare these 2 →</button>
  </div>
</div>

<!-- Compare modal -->
<div class="modal-backdrop" id="modal" style="display:none">
  <div class="modal">
    <button class="modal-close" id="modal-close">✕</button>
    <div id="modal-body"></div>
  </div>
</div>

<!-- Auth modal -->
<div class="modal-backdrop" id="auth-modal" style="display:none">
  <div class="modal glass" style="max-width:400px">
    <button class="modal-close" onclick="document.getElementById('auth-modal').style.display='none'">✕</button>
    <div style="font-size:18px;font-weight:700;color:#e5e5e5;margin-bottom:6px">Sign in to Hire Purpose</div>
    <div style="font-size:12px;color:#555;margin-bottom:22px">Enter your email to save your profile and receive daily digests.</div>
    <div class="auth-input">
      <label for="auth-email">Email address</label>
      <input type="email" id="auth-email" placeholder="you@example.com">
    </div>
    <button class="btn-primary btn-green" id="auth-submit" style="width:100%">Continue →</button>
    <div id="auth-error" style="margin-top:10px;font-size:12px;color:#f87171;display:none"></div>
  </div>
</div>

<script>
const SIGNED_IN = ${signedIn ? 'true' : 'false'};
const SLUG_MAP = ${slugMap};

// --- Role accordion ---
function toggleRoles(btn) {
  const panel = btn.nextElementSibling;
  const chevron = btn.querySelector('.chevron');
  const isOpen = panel.classList.toggle('open');
  chevron.style.transform = isOpen ? 'rotate(90deg)' : 'rotate(0deg)';
}

// --- Contact dropdown ---
function toggleContact(e) {
  e.stopPropagation();
  const drop = document.getElementById('contact-drop');
  if (drop) drop.classList.toggle('open');
}
document.addEventListener('click', function(e) {
  const drop = document.getElementById('contact-drop');
  if (drop && drop.classList.contains('open')) {
    if (!e.target.closest('.contact-wrap')) drop.classList.remove('open');
  }
});

// --- Watchlist parser ---
function parseWatchlist(raw) {
  return raw.split('\\n').map(line => {
    const idx = line.lastIndexOf(':');
    if (idx < 1) return null;
    return { name: line.slice(0, idx).trim(), slug: line.slice(idx + 1).trim() };
  }).filter(Boolean);
}

// --- Save profile to KV ---
async function saveProfile() {
  const bio      = document.getElementById('bio').value.trim();
  const location = document.getElementById('location').value.trim();
  const raw      = document.getElementById('watchlist').value.trim();
  if (!bio) { alert('Please describe your background first.'); return null; }
  const watchlist = parseWatchlist(raw);
  const res = await fetch('/profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bio, location, watchlist })
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function pillsHtml(ex) {
  return [
    ...ex.keywords.map(k => '<span class="pill pill-kw">' + k + '</span>'),
    ...ex.stack.map(s   => '<span class="pill pill-stack">' + s + '</span>'),
    ...ex.roles.map(r   => '<span class="pill pill-role">' + r + '</span>'),
  ].join('');
}

// --- Save Profile ---
document.getElementById('save-btn').addEventListener('click', async () => {
  if (!SIGNED_IN) {
    document.getElementById('auth-modal').style.display = 'flex';
    return;
  }
  const btn = document.getElementById('save-btn');
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const data = await saveProfile();
    if (!data) return;
    document.getElementById('confirm-area').innerHTML =
      '<div class="confirm-box">Profile saved — next cron run will use your keywords and watchlist.</div>' +
      '<div class="pills">' + pillsHtml(data.profile.extracted) + '</div>';
  } catch(e) { alert('Save failed: ' + e.message); }
  finally { btn.disabled = false; btn.textContent = 'Save Profile'; }
});

// --- Loading skeleton ---
function skeletonCard() {
  return '<div class="card glass bento skeleton" style="min-height:160px">' +
    '<div style="display:flex;justify-content:space-between;margin-bottom:14px">' +
    '<span class="skel-line" style="width:52%;height:15px"></span>' +
    '<span class="skel-line" style="width:38px;height:32px;border-radius:6px"></span></div>' +
    '<span class="skel-line" style="width:100%;height:2px;margin-bottom:14px"></span>' +
    '<span class="skel-line" style="width:78%;height:12px;margin-bottom:10px"></span>' +
    '<span class="skel-line" style="width:62%;height:11px;margin-bottom:10px"></span>' +
    '<span class="skel-line" style="width:88%;height:10px"></span></div>';
}

function showLoadingState(msg) {
  const c = document.getElementById('cards-container');
  const spin = '<svg width="18" height="18" viewBox="0 0 20 20" style="animation:spin 1s linear infinite;flex-shrink:0"><circle cx="10" cy="10" r="8" fill="none" stroke="rgba(74,222,128,.25)" stroke-width="2"/><path d="M10 2A8 8 0 0 1 18 10" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round"/></svg>';
  const header = '<div style="display:flex;align-items:center;gap:10px;margin-bottom:22px;color:rgba(255,255,255,.45);font-size:12px">' + spin + '<span class="loading-msg">' + msg + '</span></div>';
  c.innerHTML = header + '<div class="results-grid">' + Array.from({length:4}, skeletonCard).join('') + '</div>';
}

function updateLoadingMessage(msg) {
  const el = document.querySelector('#cards-container .loading-msg');
  if (el) el.textContent = msg;
}

// --- Compare CTA ---
function activateCompare() {
  const wrap = document.getElementById('compare-cta-wrap');
  if (wrap) wrap.style.display = 'none';
  const bar = document.getElementById('compare-bar');
  if (bar) bar.style.display = 'flex';
  document.getElementById('cards-container').scrollIntoView({behavior:'smooth', block:'start'});
}

// --- Poller ---
let poller = null;
function startPolling() {
  if (poller) return;
  poller = setInterval(async function() {
    try {
      const r = await fetch('/status');
      const d = await r.json();
      if (!d.analyzing) {
        clearInterval(poller); poller = null;
        window.location.href = '/dashboard?r=1#app';
      }
    } catch(e) {}
  }, 7000);
}

// Scroll to app section and clean URL when redirected back from a run or clear
if (window.location.search.includes('r=1') || window.location.hash === '#app') {
  var appEl = document.getElementById('app');
  if (appEl) appEl.scrollIntoView({behavior:'instant'});
  history.replaceState(null, '', '/dashboard');
}

// If page loaded while analyzing (e.g. after hard refresh), resume polling
if (${isAnalyzing}) {
  showLoadingState('Evaluating companies for your profile…');
  startPolling();
}

// --- Search ---
document.getElementById('run-btn').addEventListener('click', async () => {
  const btn = document.getElementById('run-btn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  document.getElementById('watchlist-section').style.display = 'none';
  showLoadingState('Saving your profile…');
  try {
    const data = await saveProfile();
    if (!data) return;
    document.getElementById('confirm-area').innerHTML =
      '<div class="pills">' + pillsHtml(data.profile.extracted) + '</div>';

    const hasWatchlist = document.getElementById('watchlist').value.trim().length > 0;

    let runCompanies;
    if (!hasWatchlist) {
      updateLoadingMessage('Discovering companies for your profile…');
      btn.textContent = 'Discovering…';
      const discRes = await fetch('/discover', { method: 'POST' });
      if (!discRes.ok) throw new Error('Discovery failed');
      const disc = await discRes.json();
      runCompanies = disc.companies;
      document.getElementById('watchlist').value = runCompanies.map(function(c) {
        return c.name + ':' + c.slug;
      }).join('\\n');
      updateLoadingMessage('Companies found — evaluating for insights…');
    } else {
      runCompanies = parseWatchlist(document.getElementById('watchlist').value.trim());
      updateLoadingMessage('Evaluating companies for your profile…');
    }

    btn.textContent = 'Searching…';
    await fetch('/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ companies: runCompanies })
    });
    startPolling();
  } catch(e) { alert('Search failed: ' + e.message); }
  finally { btn.disabled = false; btn.textContent = 'Search'; }
});


// --- Clear ---
async function clearResults() {
  const btn = document.getElementById('clear-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Clearing…'; }
  try {
    await fetch('/clear', { method: 'POST' });
  } catch(e) {}
  window.location.href = '/dashboard#app';
}

// --- Auth ---
document.getElementById('auth-submit').addEventListener('click', async () => {
  const email = document.getElementById('auth-email').value.trim();
  const errEl = document.getElementById('auth-error');
  if (!email.includes('@')) { errEl.textContent = 'Enter a valid email address.'; errEl.style.display = 'block'; return; }
  errEl.style.display = 'none';
  const btn = document.getElementById('auth-submit');
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const res = await fetch('/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    if (!res.ok) throw new Error(await res.text());
    window.location.href = '/account';
  } catch(e) {
    errEl.textContent = 'Something went wrong. Try again.';
    errEl.style.display = 'block';
  } finally {
    btn.disabled = false; btn.textContent = 'Continue →';
  }
});

// --- Compare: tap any 2 cards ---
const selected = new Set();
const compareBar   = document.getElementById('compare-bar');
const compareLabel = document.getElementById('compare-label');
const runBtn       = document.getElementById('run-compare-btn');

function updateCompareBar() {
  const n = selected.size;
  if (n === 0) { compareBar.style.display = 'none'; return; }
  compareBar.style.display = 'flex';
  compareLabel.textContent = n === 1 ? '1 company selected — tap another to compare' : '2 companies ready to compare';
  runBtn.disabled = n !== 2;
}

document.getElementById('cards-container').addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  if (e.target.closest('a') || e.target.closest('.roles-toggle')) return;
  const slug = card.dataset.slug;
  if (!slug) return;
  if (selected.has(slug)) {
    selected.delete(slug);
    card.classList.remove('card-selected');
  } else {
    if (selected.size >= 2) return;
    selected.add(slug);
    card.classList.add('card-selected');
  }
  updateCompareBar();
});

runBtn && runBtn.addEventListener('click', async () => {
  const slugs = [...selected];
  runBtn.disabled = true; runBtn.textContent = 'Comparing…';
  try {
    const res = await fetch('/compare', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slugs }) });
    if (!res.ok) throw new Error(await res.text());
    showCompareModal(await res.json());
    // deselect cards after compare
    selected.clear();
    document.querySelectorAll('.card-selected').forEach(c => c.classList.remove('card-selected'));
    compareBar.style.display = 'none';
  } catch(e) { alert('Compare failed: ' + e.message); }
  finally { runBtn.disabled = false; runBtn.textContent = 'Compare these 2'; }
});

function scCol(s) { return s >= 7 ? '#4ade80' : s >= 4 ? '#eab308' : '#ef4444'; }

function showCompareModal(data) {
  const { winner, insight, company_a, company_b } = data;
  const cols = [company_a, company_b].map(c => {
    if (!c) return '<div class="modal-col"><span style="color:#333">No data</span></div>';
    const sc = c.analysis?.score ?? 0;
    const isWinner = c.slug === winner;
    return \`<div class="modal-col">
      \${isWinner ? '<div class="modal-winner">✓ Better fit</div>' : ''}
      <div style="font-size:14px;font-weight:600;color:#e5e5e5;margin-bottom:8px">\${c.name}</div>
      <div style="font-size:28px;font-weight:700;color:\${scCol(sc)}">\${sc}<span style="font-size:11px;color:#333"> / 10</span></div>
      <div style="font-size:12px;color:#777;margin-top:6px">\${c.analysis?.recommendation ?? ''}</div>
    </div>\`;
  }).join('');
  document.getElementById('modal-body').innerHTML = \`
    <div style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.8px;color:#333;margin-bottom:16px">Head to Head</div>
    <div class="modal-cols">\${cols}</div>
    <div class="modal-insight"><strong style="color:#e5e5e5">Insight:</strong> \${insight}</div>\`;
  document.getElementById('modal').style.display = 'flex';
}

document.getElementById('modal-close').addEventListener('click', () => document.getElementById('modal').style.display = 'none');
document.getElementById('modal').addEventListener('click', e => { if (e.target === document.getElementById('modal')) document.getElementById('modal').style.display = 'none'; });
</script>
<script>
(function(){
  var canvas=document.getElementById('gradient-canvas');
  if(!canvas)return;
  var ctx=canvas.getContext('2d');
  if(!ctx)return;
  var W=0,H=0,dpr=1,startT=Date.now();

  function resize(){
    dpr=window.devicePixelRatio||1;
    W=window.innerWidth;
    H=window.innerHeight;
    canvas.width=W*dpr;
    canvas.height=H*dpr;
    canvas.style.width=W+'px';
    canvas.style.height=H+'px';
    ctx.setTransform(dpr,0,0,dpr,0,0);
  }

  function draw(){
    var t=Date.now()-startT;
    ctx.fillStyle='#000';
    ctx.fillRect(0,0,W,H);

    var cx=W*0.62, cy=H*0.48, r=Math.min(W,H)*0.44;

    // Base radial gradient (amber highlight → deep teal shadow)
    var grad=ctx.createRadialGradient(cx-r*0.25,cy-r*0.2,0,cx,cy,r*1.1);
    grad.addColorStop(0,'rgba(120,90,40,0.85)');
    grad.addColorStop(0.2,'rgba(90,70,30,0.7)');
    grad.addColorStop(0.45,'rgba(30,60,50,0.8)');
    grad.addColorStop(0.7,'rgba(20,45,38,0.9)');
    grad.addColorStop(1,'rgba(0,0,0,0)');

    // Clip to sphere and fill base
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx,cy,r,0,Math.PI*2);
    ctx.clip();
    ctx.fillStyle=grad;
    ctx.fillRect(0,0,W,H);

    // 5 animated sine wave lines simulating fabric folds
    var freq=0.006, amp=r*0.08;
    for(var i=0;i<5;i++){
      var phase=i*1.2;
      var alpha=0.06+i*0.04;
      var baseY=cy-r*0.55+i*(r*1.1/4);
      ctx.beginPath();
      ctx.strokeStyle=i<2?'rgba(160,120,60,'+alpha+')':'rgba(40,80,65,'+alpha+')';
      ctx.lineWidth=1.2;
      var started=false;
      for(var px=cx-r;px<=cx+r;px+=2){
        var wy=baseY+Math.sin(px*freq+phase+t*0.0004)*amp+Math.sin(baseY*(freq*0.7)+phase*1.3+t*0.0003)*amp*0.6;
        started?(ctx.lineTo(px,wy)):(ctx.moveTo(px,wy),started=true);
      }
      ctx.stroke();
      freq+=0.0015;
    }

    // Specular sheen
    var sheen=ctx.createRadialGradient(cx-r*0.3,cy-r*0.35,0,cx-r*0.3,cy-r*0.35,r*0.8);
    sheen.addColorStop(0,'rgba(200,160,80,0.22)');
    sheen.addColorStop(0.4,'rgba(100,80,30,0.08)');
    sheen.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=sheen;
    ctx.fillRect(0,0,W,H);

    ctx.restore();

    // Ambient glow (outside sphere)
    var glow=ctx.createRadialGradient(cx,cy,0,cx,cy,r*1.4);
    glow.addColorStop(0,'rgba(80,55,20,0.25)');
    glow.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=glow;
    ctx.fillRect(0,0,W,H);

    // Left edge fade to black
    var lf=ctx.createLinearGradient(0,0,W*0.35,0);
    lf.addColorStop(0,'rgba(0,0,0,1)');
    lf.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=lf;
    ctx.fillRect(0,0,W,H);

    // Bottom fade to black
    var bf=ctx.createLinearGradient(0,H*0.7,0,H);
    bf.addColorStop(0,'rgba(0,0,0,0)');
    bf.addColorStop(1,'rgba(0,0,0,0.85)');
    ctx.fillStyle=bf;
    ctx.fillRect(0,0,W,H);

    requestAnimationFrame(draw);
  }

  resize();
  window.addEventListener('resize',resize);
  draw();
})();

(function(){
  var orb=document.getElementById('mouse-orb');
  var landing=document.querySelector('.landing');
  if(!orb||!landing)return;

  // Resting position as fraction of viewport (matches backdrop positioning)
  var RF_X=0.17, RF_Y=0.33;
  function restPos(){ return {x:window.innerWidth*RF_X, y:window.innerHeight*RF_Y}; }

  var rest=restPos();
  var tx=rest.x, ty=rest.y;
  var cx=rest.x, cy=rest.y;
  var idle=true;
  var idleTimer=null;

  // Visible only while landing section is in view
  orb.style.opacity='1';
  function updateOrbOpacity(){
    var r=landing.getBoundingClientRect();
    orb.style.opacity=r.bottom>50?'1':'0';
  }
  window.addEventListener('scroll',updateOrbOpacity,{passive:true});

  function lerp(a,b,f){ return a+(b-a)*f; }

  function loop(){
    // Slow drift back to rest when idle, snappy follow when active
    var f=idle?0.035:0.10;
    cx=lerp(cx,tx,f);
    cy=lerp(cy,ty,f);
    orb.style.transform='translate('+(cx-9)+'px,'+(cy-9)+'px)';
    requestAnimationFrame(loop);
  }

  document.addEventListener('mousemove',function(e){
    var r=landing.getBoundingClientRect();
    var inside=e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom;
    if(!inside) return;
    idle=false;
    tx=e.clientX;
    ty=e.clientY;
    clearTimeout(idleTimer);
    idleTimer=setTimeout(function(){
      rest=restPos();
      tx=rest.x; ty=rest.y;
      idle=true;
    },1000);
  });

  window.addEventListener('resize',function(){
    rest=restPos();
    if(idle){ tx=rest.x; ty=rest.y; }
  });

  loop();
})();
</script>
</body>
</html>`;
}

// --- Account page ---

async function renderAccountPage(env: Env): Promise<string> {
  const [profileRaw, emailRaw, list, lastRunRaw] = await Promise.all([
    env.JOB_SIGNALS.get("meta:profile"),
    env.JOB_SIGNALS.get("meta:email"),
    env.JOB_SIGNALS.list({ prefix: "company:" }),
    env.JOB_SIGNALS.get("meta:lastRun"),
  ]);

  // Not signed in — bounce to dashboard
  if (!emailRaw) {
    return `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=/dashboard"></head><body></body></html>`;
  }

  const values = await Promise.all(list.keys.map((k) => env.JOB_SIGNALS.get(k.name)));
  const companies = values
    .map((v) => (v ? (JSON.parse(v) as CompanyRecord) : null))
    .filter((r): r is CompanyRecord => r !== null && r.analysis !== null)
    .sort((a, b) => (b.analysis!.score ?? 0) - (a.analysis!.score ?? 0));

  const email      = emailRaw;
  const profile    = profileRaw ? (JSON.parse(profileRaw) as StoredProfile) : null;
  const lastRun    = lastRunRaw
    ? new Date(lastRunRaw).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })
    : "never";
  const memberSince = profile?.createdAt
    ? new Date(profile.createdAt).toLocaleDateString("en-US", { month: "long", year: "numeric" })
    : "—";
  const totalRoles = companies.reduce((sum, c) => sum + c.roleCount, 0);

  // Profile bento content
  const profileContent = profile ? (() => {
    const { extracted: e, location } = profile;
    const kw    = e.keywords.map((k) => `<span class="pill pill-kw">${esc(k)}</span>`).join("");
    const stack = e.stack.map((s)   => `<span class="pill pill-stack">${esc(s)}</span>`).join("");
    const roles = e.roles.map((r)   => `<span class="pill pill-role">${esc(r)}</span>`).join("");
    const loc   = location ? `<span class="pill pill-loc">${esc(location)}</span>` : "";
    return `<p style="font-size:13px;color:rgba(255,255,255,.6);line-height:1.65;margin-bottom:14px">${esc(e.summary)}</p>
      <div class="pills">${loc}${kw}${stack}${roles}</div>`;
  })() : `<p style="font-size:13px;color:rgba(255,255,255,.3)">No profile saved yet. <a href="/dashboard" style="color:#4ade80;text-decoration:none">Go to dashboard →</a></p>`;

  const companyCardsHtml = companies.map((c, i) => renderCard(c, false, i)).join("\n");

  // Inline canvas script (same inverted palette as manifesto)
  const canvasScript = `(function(){
  var canvas=document.getElementById('a-canvas');
  if(!canvas)return;
  var ctx=canvas.getContext('2d');
  if(!ctx)return;
  var W=0,H=0,dpr=1,startT=Date.now();
  function resize(){
    dpr=window.devicePixelRatio||1;W=window.innerWidth;H=window.innerHeight;
    canvas.width=W*dpr;canvas.height=H*dpr;
    canvas.style.width=W+'px';canvas.style.height=H+'px';
    ctx.setTransform(dpr,0,0,dpr,0,0);
  }
  function draw(){
    var t=Date.now()-startT;
    ctx.fillStyle='#000';ctx.fillRect(0,0,W,H);
    var cx=W*0.62,cy=H*0.48,r=Math.min(W,H)*0.44;
    var grad=ctx.createRadialGradient(cx-r*0.25,cy-r*0.2,0,cx,cy,r*1.1);
    grad.addColorStop(0,'rgba(30,90,60,0.85)');
    grad.addColorStop(0.2,'rgba(25,75,50,0.75)');
    grad.addColorStop(0.45,'rgba(80,55,18,0.8)');
    grad.addColorStop(0.7,'rgba(60,38,10,0.9)');
    grad.addColorStop(1,'rgba(0,0,0,0)');
    ctx.save();
    ctx.beginPath();ctx.arc(cx,cy,r,0,Math.PI*2);ctx.clip();
    ctx.fillStyle=grad;ctx.fillRect(0,0,W,H);
    var freq=0.006,amp=r*0.08;
    for(var i=0;i<5;i++){
      var phase=i*1.2,alpha=0.06+i*0.04;
      var baseY=cy-r*0.55+i*(r*1.1/4);
      ctx.beginPath();
      ctx.strokeStyle=i<2?'rgba(40,140,90,'+alpha+')':'rgba(160,110,40,'+alpha+')';
      ctx.lineWidth=1.2;
      var started=false;
      for(var px=cx-r;px<=cx+r;px+=2){
        var wy=baseY+Math.sin(px*freq+phase+t*0.0004)*amp+Math.sin(baseY*(freq*0.7)+phase*1.3+t*0.0003)*amp*0.6;
        started?(ctx.lineTo(px,wy)):(ctx.moveTo(px,wy),started=true);
      }
      ctx.stroke();freq+=0.0015;
    }
    var sheen=ctx.createRadialGradient(cx-r*0.3,cy-r*0.35,0,cx-r*0.3,cy-r*0.35,r*0.8);
    sheen.addColorStop(0,'rgba(80,200,130,0.18)');
    sheen.addColorStop(0.4,'rgba(40,110,65,0.07)');
    sheen.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=sheen;ctx.fillRect(0,0,W,H);
    ctx.restore();
    var glow=ctx.createRadialGradient(cx,cy,0,cx,cy,r*1.4);
    glow.addColorStop(0,'rgba(160,100,20,0.22)');glow.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=glow;ctx.fillRect(0,0,W,H);
    var lf=ctx.createLinearGradient(0,0,W*0.35,0);
    lf.addColorStop(0,'rgba(0,0,0,1)');lf.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=lf;ctx.fillRect(0,0,W,H);
    var bf=ctx.createLinearGradient(0,H*0.7,0,H);
    bf.addColorStop(0,'rgba(0,0,0,0)');bf.addColorStop(1,'rgba(0,0,0,0.85)');
    ctx.fillStyle=bf;ctx.fillRect(0,0,W,H);
    requestAnimationFrame(draw);
  }
  resize();window.addEventListener('resize',resize);draw();
})();`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hire Purpose — Account</title>
<link rel="preconnect" href="https://api.fontshare.com">
<link href="https://api.fontshare.com/v2/css?f[]=roobert@300,400,500,600&display=swap" rel="stylesheet">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Raleway:wght@300;400;600&display=swap" rel="stylesheet">
<style>
${sharedStyles()}
html,body{background:#000;min-height:100%}
body{font-family:'Roobert','Raleway',system-ui,sans-serif}
.apage{position:relative;width:100%;min-height:100vh;background:#000;overflow-x:hidden}
#a-canvas{position:fixed;top:0;left:0;width:100%;height:100%;z-index:0;display:block;pointer-events:none}
.a-grain{position:fixed;inset:0;z-index:1;pointer-events:none;opacity:.048;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");background-repeat:repeat;background-size:180px 180px}
.a-back{position:fixed;top:36px;left:48px;z-index:20;display:flex;align-items:center;gap:8px;color:rgba(255,255,255,.6);text-decoration:none;font-size:10.5px;letter-spacing:.22em;text-transform:uppercase;font-family:'Roobert','Raleway',sans-serif;transition:color .15s}
.a-back:hover{color:#fff}
.a-back svg{transition:transform .15s}.a-back:hover svg{transform:translateX(-3px)}
.a-wrap{position:relative;z-index:10;max-width:900px;margin:0 auto;padding:110px 32px 100px}
.a-page-title{font-family:'Raleway',sans-serif;font-weight:300;font-size:clamp(26px,3.5vw,46px);color:#fff;letter-spacing:-.02em;margin-bottom:6px}
.a-page-sub{font-size:10.5px;color:rgba(255,255,255,.35);letter-spacing:.22em;text-transform:uppercase;margin-bottom:36px}
.a-top-grid{display:grid;grid-template-columns:1.4fr 1fr;gap:12px;margin-bottom:12px}
.a-label{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.9px;color:rgba(255,255,255,.45);margin-bottom:12px}
.a-email-text{font-size:15px;font-weight:500;color:#fff;margin-bottom:6px;word-break:break-all}
.a-meta{font-size:11px;color:rgba(255,255,255,.38);margin-top:5px}
.a-stat{text-align:center;padding:6px 0}
.a-stat-num{font-size:34px;font-weight:700;line-height:1;margin-bottom:4px}
.a-stat-desc{font-size:10px;color:rgba(255,255,255,.4);text-transform:uppercase;letter-spacing:.1em}
.a-divider{border:none;border-top:1px solid rgba(255,255,255,.07);margin:14px 0}
.a-section-lbl{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.9px;color:rgba(255,255,255,.45);margin-bottom:12px}
.a-export-desc{font-size:12px;color:rgba(255,255,255,.5);line-height:1.65;max-width:440px;margin:6px auto 20px}
.a-export-btn{background:rgba(74,250,127,.08);border:1px solid rgba(74,250,127,.25);color:#4afa7f;border-radius:100px;padding:13px 44px;font-size:13px;font-family:inherit;cursor:pointer;transition:background .2s,border-color .2s,transform .15s}
.a-export-btn:hover{background:rgba(74,250,127,.14);border-color:rgba(74,250,127,.4);transform:translateY(-1px)}
.a-export-btn:disabled{opacity:.4;cursor:not-allowed;transform:none}
.a-msg{font-size:12px;margin-top:12px;display:none}
@media(max-width:640px){.a-back{top:20px;left:20px}.a-wrap{padding:80px 16px 80px}.a-top-grid{grid-template-columns:1fr}.results-grid{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="apage">
  <canvas id="a-canvas" aria-hidden="true"></canvas>
  <div class="a-grain" aria-hidden="true"></div>
  <a class="a-back" href="/dashboard">
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M10 3L5 8l5 5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    Dashboard
  </a>

  <div class="a-wrap">
    <div class="a-page-title">Your Account</div>
    <div class="a-page-sub">Hire Purpose</div>

    <!-- Top row: account info + stats -->
    <div class="a-top-grid">
      <div class="glass bento">
        <div class="a-label">Account</div>
        <div class="a-email-text">${esc(email)}</div>
        <div class="a-meta">Member since ${esc(memberSince)}</div>
        <div class="a-meta">Last analysis: ${esc(lastRun)}</div>
      </div>
      <div class="glass bento" style="display:flex;flex-direction:column;justify-content:center">
        <div class="a-label">Overview</div>
        <div class="a-stat">
          <div class="a-stat-num" style="color:#4afa7f">${companies.length}</div>
          <div class="a-stat-desc">Companies tracked</div>
        </div>
        <hr class="a-divider">
        <div class="a-stat">
          <div class="a-stat-num" style="color:#e6a537">${totalRoles}</div>
          <div class="a-stat-desc">Open roles found</div>
        </div>
      </div>
    </div>

    <!-- Saved profile -->
    <div class="glass bento" style="margin-bottom:24px">
      <div class="a-label">Saved Profile</div>
      ${profileContent}
    </div>

    ${companies.length > 0 ? `
    <!-- Company results -->
    <div class="a-section-lbl">Company Analysis</div>
    <div class="results-grid" style="margin-bottom:28px">
      ${companyCardsHtml}
    </div>

    <!-- Export cheatsheet -->
    <div class="glass bento" style="text-align:center">
      <div class="a-label">Export Cheatsheet</div>
      <div class="a-export-desc">Every open role across all your tracked companies, organized under company headers with direct apply links — sent straight to your inbox as a reference you can save.</div>
      <button class="a-export-btn" id="export-btn">Send to ${esc(email)} →</button>
      <div class="a-msg" id="export-ok" style="color:#4ade80">Cheatsheet sent — check your inbox.</div>
      <div class="a-msg" id="export-err" style="color:#f87171">Something went wrong. Try again.</div>
    </div>
    ` : `
    <div class="glass bento" style="text-align:center;padding:40px 24px">
      <p style="color:rgba(255,255,255,.3);font-size:13px;margin-bottom:14px">No results yet.</p>
      <a href="/dashboard" style="color:#4ade80;font-size:13px;text-decoration:none">Run a search from the dashboard →</a>
    </div>
    `}
  </div>
</div>

<script>
function toggleRoles(btn){
  var panel=btn.nextElementSibling;
  var chevron=btn.querySelector('.chevron');
  var isOpen=panel.classList.toggle('open');
  chevron.style.transform=isOpen?'rotate(90deg)':'rotate(0deg)';
}
${companies.length > 0 ? `(function(){
  var btn=document.getElementById('export-btn');
  var ok=document.getElementById('export-ok');
  var err=document.getElementById('export-err');
  if(!btn)return;
  btn.addEventListener('click',async function(){
    btn.disabled=true;btn.textContent='Sending…';
    ok.style.display='none';err.style.display='none';
    try{
      var res=await fetch('/export',{method:'POST'});
      if(!res.ok)throw new Error('failed');
      ok.style.display='block';
      btn.textContent='Sent ✓';
    }catch(e){
      err.style.display='block';
      btn.disabled=false;
      btn.textContent='Send to ${email} →';
    }
  });
})();` : ""}
</script>
<script>${canvasScript}</script>
</body>
</html>`;
}

// --- Manifesto page ---

function renderManifestoPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Author's Note — Hire Purpose</title>
<link rel="preconnect" href="https://api.fontshare.com">
<link href="https://api.fontshare.com/v2/css?f[]=roobert@300,400,500,600&display=swap" rel="stylesheet">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Raleway:wght@300;400;600&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#000;min-height:100%}
body{color:#e5e5e5;font-family:'Roobert','Raleway',system-ui,-apple-system,sans-serif}
.mpage{position:relative;width:100%;min-height:100vh;background:#000;overflow-x:hidden}
#m-canvas{position:fixed;top:0;left:0;width:100%;height:100%;z-index:0;display:block;pointer-events:none}
.m-grain{position:fixed;inset:0;z-index:1;pointer-events:none;opacity:.048;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");background-repeat:repeat;background-size:180px 180px}
.m-back{position:fixed;top:36px;left:48px;z-index:20;display:flex;align-items:center;gap:8px;color:rgba(255,255,255,.6);text-decoration:none;font-size:10.5px;letter-spacing:.22em;text-transform:uppercase;font-family:'Roobert','Raleway',sans-serif;transition:color .15s;background:none;border:none;cursor:pointer;padding:0}
.m-back:hover{color:#fff}
.m-back svg{transition:transform .15s}
.m-back:hover svg{transform:translateX(-3px)}
.m-content{position:relative;z-index:10;max-width:640px;margin:0 auto;padding:140px 32px 100px}
.m-header{text-align:center;margin-bottom:32px}
.m-title{font-family:'Raleway',system-ui,sans-serif;font-weight:300;font-size:clamp(24px,3vw,42px);color:#fff;letter-spacing:-.01em;margin-bottom:20px}
.m-divider{width:100%;height:1px;background:rgba(255,255,255,.18);margin:0 auto}
.m-body{margin-top:40px;font-family:'Raleway',system-ui,sans-serif;font-weight:300;font-size:15px;line-height:1.9;color:rgba(255,255,255,.78);letter-spacing:.01em}
.m-body p{margin-bottom:1.6em}
.m-body p:last-child{margin-bottom:0}
@media(max-width:640px){.m-back{top:20px;left:20px}.m-content{padding:100px 20px 80px}}
</style>
</head>
<body>
<div class="mpage">
  <canvas id="m-canvas" aria-hidden="true"></canvas>
  <div class="m-grain" aria-hidden="true"></div>
  <a class="m-back" href="/dashboard">
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M10 3L5 8l5 5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    Back
  </a>
  <div class="m-content">
    <div class="m-header">
      <h1 class="m-title">Author's Note</h1>
      <div class="m-divider"></div>
    </div>
    <div class="m-body">
      <p>Hi I'm Issa Mohamed, a computer science graduate from Carleton College with a background that does not fit neatly into one box. I have built things, written about things, and spent a lot of time thinking about how technology shapes the decisions people make and the opportunities they can access. I care about systems: how they include people, how they exclude them, and how they can be rebuilt to do better.</p>
      <p>I built Hire Purpose because I lived the alternative.</p>
      <p>For months I applied to jobs the way most people do: read a posting, update a resume, write a cover letter, send it into the void. No real signal about whether the company was growing or contracting. No way to know if the role had been open for six weeks because the team was expanding fast or because nobody wanted it. No indication of whether the funding had dried up two quarters ago. Just a form, a submission, and silence.</p>
      <p>The job search industry has convinced people that the problem is their resume. It is not. The problem is information asymmetry. Companies know everything about their own health, their hiring intent, their internal priorities. Candidates know almost nothing. They are making consequential decisions: where to spend their time, their energy, their hope: on the basis of a job description written by a recruiter and a Glassdoor page that may be three years old.</p>
      <p>Hire Purpose closes that gap. It does not help you write a better cover letter. It helps you decide whether a company deserves one at all.</p>
      <p>Every day it pulls live job data, recent news, funding signals, and company context. It runs them through a reasoning layer tuned to your specific background and what you are actually looking for. It scores each company on whether right now, given everything knowable, this is a place worth your time.</p>
      <p>My hope is that the people who use this spend less time on long shots and more time on genuine opportunities. That they walk into interviews already knowing the company's posture, not just its pitch deck. That they make decisions from a position of information rather than desperation.</p>
      <p>The playing field has never been level. This is one way to tilt it.</p>
    </div>
  </div>
</div>
<script>
(function(){
  var canvas=document.getElementById('m-canvas');
  if(!canvas)return;
  var ctx=canvas.getContext('2d');
  if(!ctx)return;
  var W=0,H=0,dpr=1,startT=Date.now();

  function resize(){
    dpr=window.devicePixelRatio||1;
    W=window.innerWidth;
    H=window.innerHeight;
    canvas.width=W*dpr;
    canvas.height=H*dpr;
    canvas.style.width=W+'px';
    canvas.style.height=H+'px';
    ctx.setTransform(dpr,0,0,dpr,0,0);
  }

  function draw(){
    var t=Date.now()-startT;
    ctx.fillStyle='#000';
    ctx.fillRect(0,0,W,H);

    var cx=W*0.62, cy=H*0.48, r=Math.min(W,H)*0.44;

    // Inverted: teal/green core → amber outer
    var grad=ctx.createRadialGradient(cx-r*0.25,cy-r*0.2,0,cx,cy,r*1.1);
    grad.addColorStop(0,'rgba(30,90,60,0.85)');
    grad.addColorStop(0.2,'rgba(25,75,50,0.75)');
    grad.addColorStop(0.45,'rgba(80,55,18,0.8)');
    grad.addColorStop(0.7,'rgba(60,38,10,0.9)');
    grad.addColorStop(1,'rgba(0,0,0,0)');

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx,cy,r,0,Math.PI*2);
    ctx.clip();
    ctx.fillStyle=grad;
    ctx.fillRect(0,0,W,H);

    // Sine wave lines — inverted: green lines inner, amber lines outer
    var freq=0.006, amp=r*0.08;
    for(var i=0;i<5;i++){
      var phase=i*1.2;
      var alpha=0.06+i*0.04;
      var baseY=cy-r*0.55+i*(r*1.1/4);
      ctx.beginPath();
      ctx.strokeStyle=i<2?'rgba(40,140,90,'+alpha+')':'rgba(160,110,40,'+alpha+')';
      ctx.lineWidth=1.2;
      var started=false;
      for(var px=cx-r;px<=cx+r;px+=2){
        var wy=baseY+Math.sin(px*freq+phase+t*0.0004)*amp+Math.sin(baseY*(freq*0.7)+phase*1.3+t*0.0003)*amp*0.6;
        started?(ctx.lineTo(px,wy)):(ctx.moveTo(px,wy),started=true);
      }
      ctx.stroke();
      freq+=0.0015;
    }

    // Specular sheen — green tinted
    var sheen=ctx.createRadialGradient(cx-r*0.3,cy-r*0.35,0,cx-r*0.3,cy-r*0.35,r*0.8);
    sheen.addColorStop(0,'rgba(80,200,130,0.18)');
    sheen.addColorStop(0.4,'rgba(40,110,65,0.07)');
    sheen.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=sheen;
    ctx.fillRect(0,0,W,H);

    ctx.restore();

    // Ambient glow outside sphere — amber
    var glow=ctx.createRadialGradient(cx,cy,0,cx,cy,r*1.4);
    glow.addColorStop(0,'rgba(160,100,20,0.22)');
    glow.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=glow;
    ctx.fillRect(0,0,W,H);

    // Left edge fade
    var lf=ctx.createLinearGradient(0,0,W*0.35,0);
    lf.addColorStop(0,'rgba(0,0,0,1)');
    lf.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=lf;
    ctx.fillRect(0,0,W,H);

    // Bottom fade
    var bf=ctx.createLinearGradient(0,H*0.7,0,H);
    bf.addColorStop(0,'rgba(0,0,0,0)');
    bf.addColorStop(1,'rgba(0,0,0,0.85)');
    ctx.fillStyle=bf;
    ctx.fillRect(0,0,W,H);

    requestAnimationFrame(draw);
  }

  resize();
  window.addEventListener('resize',resize);
  draw();
})();
</script>
</body>
</html>`;
}

// --- Shared analysis runner ---

async function runAnalysis(env: Env, parallel = false, presetCompanies?: Company[]): Promise<void> {
  console.log(`[run] starting (${parallel ? "parallel" : "sequential"}) —`, new Date().toISOString());

  try {
    const [profileRaw, watchlistRaw] = await Promise.all([
      env.JOB_SIGNALS.get("meta:profile"),
      env.JOB_SIGNALS.get("meta:watchlist"),
    ]);

    const storedProfile  = profileRaw ? (JSON.parse(profileRaw) as StoredProfile) : null;
    const profileLines   = storedProfile ? buildProfileLines(storedProfile) : DEFAULT_PROFILE_LINES;
    const profileSummary = storedProfile?.extracted.summary ?? "Default profile (no user profile saved)";

    const parsedWatchlist = watchlistRaw ? (JSON.parse(watchlistRaw) as Company[]) : [];

    let companies: Company[];
    if (presetCompanies && presetCompanies.length > 0) {
      companies = presetCompanies.slice(0, 10);
    } else if (parsedWatchlist.length > 0) {
      companies = parsedWatchlist.slice(0, 10);
    } else if (storedProfile) {
      console.log("[run] no watchlist — discovering companies via Groq");
      const discovered = await discoverCompanies(profileLines, env.GROQ_API_KEY);
      companies = discovered.slice(0, 10);
    } else {
      console.log("[run] no profile and no watchlist — nothing to analyze");
      return;
    }

    if (companies.length > 0) {
      // Purge stale records not in the current company list
      const existingKeys = await env.JOB_SIGNALS.list({ prefix: "company:" });
      const newSlugs = new Set(companies.map((c) => c.slug));
      await Promise.all(
        existingKeys.keys
          .filter((k) => !newSlugs.has(k.name.replace("company:", "")))
          .map((k) => env.JOB_SIGNALS.delete(k.name).catch(() => {}))
      );
      await env.JOB_SIGNALS.put("meta:watchlist", JSON.stringify(companies));
    }

    console.log(`[run] ${companies.length} companies · profile: ${profileLines[0] ?? "default"}`);

    if (parallel) {
      // Phase 1: fetch all jobs + signals in parallel (no Groq, fast)
      const keywords = deriveRoleKeywords(profileLines);

      type FetchedItem = { company: Company; sorted: JobPosting[]; platform: string; signals: Awaited<ReturnType<typeof fetchCompanySignals>> };

      const fetchBatch = async (batch: Company[]): Promise<(FetchedItem | null)[]> =>
        Promise.all(
          batch.map(async (company): Promise<FetchedItem | null> => {
            try {
              const [jobResults, signals] = await Promise.all([
                fetchJobsForSlugs([company.slug]),
                fetchCompanySignals(company.name, env.GNEWS_API_KEY),
              ]);
              const jobResult = jobResults[0];
              const roles = jobResult?.jobs ?? [];
              const sorted = [...roles].sort(
                (a, b) =>
                  keywords.filter((k) => b.title.toLowerCase().includes(k)).length -
                  keywords.filter((k) => a.title.toLowerCase().includes(k)).length
              );
              return { company, sorted, platform: jobResult?.platform ?? "not_found", signals };
            } catch (err) {
              console.error(`[run] fetch failed ${company.name}:`, err);
              return null;
            }
          })
        );

      const allFetched: (FetchedItem | null)[] = await fetchBatch(companies);
      const triedSlugs = new Set(companies.map((c) => c.slug));
      let activeCompanies = [...companies];

      // Fill up to 5 companies with open roles via extra discovery rounds
      for (let round = 0; round < 2; round++) {
        const withRoles = allFetched.filter((f) => f && f.sorted.length > 0).length;
        if (withRoles >= 5) break;
        console.log(`[run] only ${withRoles} companies with roles — running fill round ${round + 1}`);
        const extra = await groqSuggestCompanies(profileLines, env.GROQ_API_KEY, 10, [...triedSlugs]);
        const newCos = await validateSlugs(extra.filter((c) => !triedSlugs.has(c.slug)));
        if (newCos.length === 0) break;
        for (const c of newCos) triedSlugs.add(c.slug);
        activeCompanies = [...activeCompanies, ...newCos];
        await env.JOB_SIGNALS.put("meta:watchlist", JSON.stringify(activeCompanies));
        const extraFetched = await fetchBatch(newCos);
        allFetched.push(...extraFetched);
      }

      // Phase 2: Groq analysis sequentially — avoids hitting rate limits
      for (const item of allFetched) {
        if (!item) continue;
        try {
          const { company, sorted, platform, signals } = item;
          const analysis = await analyzeCompany(
            { name: company.name, roles: sorted, news: signals.news, wiki: signals.wiki, profileLines },
            env.GROQ_API_KEY
          );
          const record: CompanyRecord = {
            name: company.name,
            slug: company.slug,
            platform,
            roleCount: sorted.length,
            topRoles: sorted.slice(0, 20).map((r) => ({
              title: r.title,
              applyUrl: r.applyUrl,
              salary: r.salary ?? null,
            })),
            analysis,
            fetchedAt: new Date().toISOString(),
          };
          await env.JOB_SIGNALS.put(`company:${company.slug}`, JSON.stringify(record), { expirationTtl: KV_TTL });
          console.log(`[run] ${company.name} → score ${analysis?.score ?? "null"}`);
        } catch (err) {
          console.error(`[run] analyze failed ${item.company.name}:`, err);
        }
      }
    } else {
      for (const company of companies) {
        await processCompany(company, env, profileLines);
      }
    }

    await env.JOB_SIGNALS.put("meta:lastRun", new Date().toISOString());
    console.log("[run] done — meta:lastRun updated");

    const allKeys    = await env.JOB_SIGNALS.list({ prefix: "company:" });
    const allValues  = await Promise.all(allKeys.keys.map((k) => env.JOB_SIGNALS.get(k.name)));
    const allRecords = allValues
      .map((v) => (v ? (JSON.parse(v) as CompanyRecord) : null))
      .filter((r): r is CompanyRecord => r !== null);

    await sendDigest(env, allRecords, profileSummary);
  } finally {
    await env.JOB_SIGNALS.delete("meta:analyzing").catch(() => {});
  }
}

// --- Worker ---

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return Response.redirect(new URL("/dashboard", request.url).toString(), 302);
    }

    if (request.method === "GET" && url.pathname === "/dashboard") {
      const html = await renderDashboard(env, url.searchParams.get("r") === "1");
      return new Response(html, { headers: { "Content-Type": "text/html;charset=UTF-8" } });
    }

    if (request.method === "GET" && url.pathname === "/account") {
      const html = await renderAccountPage(env);
      return new Response(html, { headers: { "Content-Type": "text/html;charset=UTF-8" } });
    }

    if (request.method === "GET" && url.pathname === "/manifesto") {
      return new Response(renderManifestoPage(), { headers: { "Content-Type": "text/html;charset=UTF-8" } });
    }

    if (request.method === "POST" && url.pathname === "/export") {
      const [emailRaw, list] = await Promise.all([
        env.JOB_SIGNALS.get("meta:email"),
        env.JOB_SIGNALS.list({ prefix: "company:" }),
      ]);
      if (!emailRaw) return new Response("No email on file", { status: 400 });
      if (!env.RESEND_API_KEY) return new Response("Email not configured", { status: 500 });

      const vals = await Promise.all(list.keys.map((k) => env.JOB_SIGNALS.get(k.name)));
      const cos = vals
        .map((v) => (v ? (JSON.parse(v) as CompanyRecord) : null))
        .filter((r): r is CompanyRecord => r !== null && r.analysis !== null)
        .sort((a, b) => (b.analysis!.score ?? 0) - (a.analysis!.score ?? 0));

      if (!cos.length) return new Response("No results to export", { status: 400 });

      const dashUrl = env.DASHBOARD_URL ?? "";
      const totalExportRoles = cos.reduce((s, c) => s + c.roleCount, 0);

      const sections = cos.map((c) => {
        const clr = c.analysis!.score >= 7 ? "#4ade80" : c.analysis!.score >= 4 ? "#eab308" : "#ef4444";
        const rows = (c.topRoles ?? []).map((r) =>
          `<tr><td style="padding:5px 0;border-bottom:1px solid #1a1a1a">` +
          `<a href="${esc(r.applyUrl)}" style="color:#818cf8;text-decoration:none;font-size:13px">${esc(r.title)}</a>` +
          (r.salary ? `<span style="margin-left:8px;font-size:11px;color:#555">${esc(r.salary.amount)}${r.salary.type === "hourly" ? "/hr" : "/yr"}</span>` : "") +
          `</td></tr>`
        ).join("");
        return `<div style="margin-bottom:28px">
  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    <tr><td style="padding:0 0 10px;border-bottom:2px solid #222">
      <span style="font-size:15px;font-weight:700;color:#f0f0f0">${esc(c.name)}</span>
      <span style="margin-left:10px;font-size:13px;font-weight:600;color:${clr}">${c.analysis!.score}/10</span>
      <span style="display:block;font-size:11px;color:#555;margin-top:2px">${esc(c.analysis!.recommendation)}</span>
    </td></tr>
    ${rows || `<tr><td style="color:#444;font-size:12px;padding:8px 0">No open roles</td></tr>`}
  </table></div>`;
      }).join(`<div style="border-top:1px solid #1a1a1a;margin:0 0 28px"></div>`);

      const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="background:#0d0d0d;color:#e5e5e5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;font-size:14px;padding:32px 20px;margin:0">
<div style="max-width:600px;margin:0 auto">
  <h1 style="font-size:22px;font-weight:700;color:#4afa7f;margin:0 0 4px">Hire Purpose</h1>
  <p style="font-size:12px;color:#555;margin:0 0 8px">Your job cheatsheet — all open roles ranked by fit</p>
  <p style="font-size:11px;color:#333;border-left:2px solid #222;padding-left:10px;margin-bottom:32px">${cos.length} companies · ${totalExportRoles} open roles</p>
  ${sections}
  <p style="margin-top:32px;font-size:12px;color:#333"><a href="${esc(dashUrl)}" style="color:#6366f1;text-decoration:none">View full dashboard →</a></p>
</div></body></html>`;

      try {
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "Hire Purpose <onboarding@resend.dev>",
            to: [emailRaw],
            subject: `Hire Purpose — Your Job Cheatsheet (${cos.length} companies, ${totalExportRoles} roles)`,
            html,
          }),
        });
        if (!r.ok) {
          console.error("[export] Resend failed:", r.status, await r.text());
          return new Response("Email send failed", { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
      } catch (err) {
        console.error("[export] threw:", err);
        return new Response("Email send failed", { status: 502 });
      }
    }

    if (request.method === "GET" && url.pathname === "/logout") {
      await env.JOB_SIGNALS.delete("meta:email");
      return new Response(null, { status: 302, headers: { "Location": "/dashboard" } });
    }

    if (request.method === "POST" && url.pathname === "/auth") {
      let body: { email: string };
      try { body = await request.json() as typeof body; } catch { return new Response("Invalid JSON", { status: 400 }); }
      if (!body.email?.includes("@")) return new Response("Invalid email", { status: 400 });
      await env.JOB_SIGNALS.put("meta:email", body.email.trim());
      const profileRaw = await env.JOB_SIGNALS.get("meta:profile");
      return new Response(JSON.stringify({ email: body.email.trim(), hasProfile: !!profileRaw }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/profile") {
      let body: { bio: string; location?: string; watchlist: Company[] };
      try { body = await request.json() as typeof body; } catch { return new Response("Invalid JSON body", { status: 400 }); }
      const { bio, location, watchlist } = body;
      if (!bio?.trim()) return new Response("bio is required", { status: 400 });

      const extracted = await extractProfile(bio.trim(), env.GROQ_API_KEY);
      if (!extracted) return new Response("Profile extraction failed", { status: 500 });

      const stored: StoredProfile = {
        bio: bio.trim(),
        location: location?.trim() || undefined,
        extracted,
        createdAt: new Date().toISOString(),
      };

      await Promise.all([
        env.JOB_SIGNALS.put("meta:profile", JSON.stringify(stored)),
        env.JOB_SIGNALS.put("meta:watchlist", JSON.stringify(watchlist ?? [])),
      ]);

      return new Response(JSON.stringify({ profile: stored, watchlist }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/discover") {
      const profileRaw = await env.JOB_SIGNALS.get("meta:profile");
      if (!profileRaw) {
        return new Response(JSON.stringify({ companies: DEFAULT_COMPANIES }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      const storedProfile = JSON.parse(profileRaw) as StoredProfile;
      const profileLines  = buildProfileLines(storedProfile);
      const companies     = await discoverCompanies(profileLines, env.GROQ_API_KEY);

      if (companies.length > 0) {
        const existingKeys = await env.JOB_SIGNALS.list({ prefix: "company:" });
        const newSlugs = new Set(companies.map((c) => c.slug));
        await Promise.all(
          existingKeys.keys
            .filter((k) => !newSlugs.has(k.name.replace("company:", "")))
            .map((k) => env.JOB_SIGNALS.delete(k.name).catch(() => {}))
        );
        await env.JOB_SIGNALS.put("meta:watchlist", JSON.stringify(companies));
      }

      return new Response(JSON.stringify({ companies }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/clear") {
      const [companyKeys] = await Promise.all([
        env.JOB_SIGNALS.list({ prefix: "company:" }),
      ]);
      await Promise.all([
        env.JOB_SIGNALS.delete("meta:watchlist").catch(() => {}),
        env.JOB_SIGNALS.delete("meta:lastRun").catch(() => {}),
        ...companyKeys.keys.map((k) => env.JOB_SIGNALS.delete(k.name).catch(() => {})),
      ]);
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }

    if (request.method === "POST" && url.pathname === "/compare") {
      let body: { slugs: string[] };
      try { body = await request.json() as typeof body; } catch { return new Response("Invalid JSON body", { status: 400 }); }

      const { slugs } = body;
      if (!Array.isArray(slugs) || slugs.length !== 2) return new Response("slugs must be an array of exactly 2 strings", { status: 400 });

      const [rawA, rawB, profileRaw] = await Promise.all([
        env.JOB_SIGNALS.get(`company:${slugs[0]}`),
        env.JOB_SIGNALS.get(`company:${slugs[1]}`),
        env.JOB_SIGNALS.get("meta:profile"),
      ]);

      if (!rawA || !rawB) return new Response("One or both company records not found in KV", { status: 404 });

      const companyA = JSON.parse(rawA) as CompanyRecord;
      const companyB = JSON.parse(rawB) as CompanyRecord;
      const profileLines = profileRaw ? buildProfileLines(JSON.parse(profileRaw) as StoredProfile) : DEFAULT_PROFILE_LINES;

      const prompt = `You are evaluating two companies as job targets for a specific candidate.

Candidate profile:
${profileLines.map((l) => `- ${l}`).join("\n")}

Company A — ${companyA.name}:
Score: ${companyA.analysis?.score ?? "unknown"}/10
Recommendation: ${companyA.analysis?.recommendation ?? "none"}
Flags: ${(companyA.analysis?.flags ?? []).join(", ") || "none"}
Reasoning: ${companyA.analysis?.reasoning ?? "none"}

Company B — ${companyB.name}:
Score: ${companyB.analysis?.score ?? "unknown"}/10
Recommendation: ${companyB.analysis?.recommendation ?? "none"}
Flags: ${(companyB.analysis?.flags ?? []).join(", ") || "none"}
Reasoning: ${companyB.analysis?.reasoning ?? "none"}

Return strict JSON only. Schema: { "winner": "<slug of better choice>", "insight": "<1-2 sentences max explaining why>" }
Winner must be exactly one of: "${slugs[0]}" or "${slugs[1]}".`;

      let groqRes: Response;
      try {
        groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Authorization": `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "llama-3.3-70b-versatile",
            max_tokens: 256,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: prompt }],
          }),
        });
      } catch { return new Response("Groq request failed", { status: 502 }); }

      if (!groqRes.ok) return new Response("Groq returned non-200", { status: 502 });

      const envelope = (await groqRes.json()) as { choices: { message: { content: string } }[] };
      const comparison = JSON.parse(envelope.choices[0]?.message.content ?? "{}") as { winner: string; insight: string };

      return new Response(
        JSON.stringify({ ...comparison, company_a: { ...companyA, slug: slugs[0] }, company_b: { ...companyB, slug: slugs[1] } }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    if (request.method === "GET" && url.pathname === "/jobs") {
      const raw = url.searchParams.get("slugs") ?? "";
      const slugs = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (!slugs.length) return new Response("Pass ?slugs=slug1,slug2", { status: 400 });
      const results = await fetchJobsForSlugs(slugs);
      return new Response(JSON.stringify(results, null, 2), { headers: { "Content-Type": "application/json" } });
    }

    if (request.method === "GET" && url.pathname === "/signals") {
      const company = url.searchParams.get("company") ?? "";
      if (!company) return new Response("Pass ?company=Reddit", { status: 400 });
      const signals = await fetchCompanySignals(company, env.GNEWS_API_KEY);
      return new Response(JSON.stringify(signals, null, 2), { headers: { "Content-Type": "application/json" } });
    }

    if (request.method === "GET" && url.pathname === "/analyze") {
      const company = url.searchParams.get("company") ?? "";
      const slug    = url.searchParams.get("slug") ?? "";
      if (!company || !slug) return new Response("Pass ?company=Reddit&slug=reddit", { status: 400 });

      const [jobResults, signals, profileRaw] = await Promise.all([
        fetchJobsForSlugs([slug]),
        fetchCompanySignals(company, env.GNEWS_API_KEY),
        env.JOB_SIGNALS.get("meta:profile"),
      ]);

      const profileLines = profileRaw ? buildProfileLines(JSON.parse(profileRaw) as StoredProfile) : DEFAULT_PROFILE_LINES;
      const roles = jobResults[0]?.jobs ?? [];
      const analysis = await analyzeCompany(
        { name: company, roles, news: signals.news, wiki: signals.wiki, profileLines },
        env.GROQ_API_KEY
      );
      return new Response(JSON.stringify(analysis, null, 2), { headers: { "Content-Type": "application/json" } });
    }

    if (request.method === "GET" && url.pathname === "/status") {
      const [analyzing, lastRunRaw, list] = await Promise.all([
        env.JOB_SIGNALS.get("meta:analyzing"),
        env.JOB_SIGNALS.get("meta:lastRun"),
        env.JOB_SIGNALS.list({ prefix: "company:" }),
      ]);
      return new Response(JSON.stringify({
        analyzing: !!analyzing,
        lastRun: lastRunRaw,
        companies: list.keys.length,
      }), { headers: { "Content-Type": "application/json" } });
    }

    if (request.method === "POST" && url.pathname === "/run") {
      let body: { companies?: Company[] } = {};
      try { body = await request.json() as typeof body; } catch {}
      await env.JOB_SIGNALS.put("meta:analyzing", "true");
      ctx.waitUntil(runAnalysis(env, true, body.companies));
      return new Response(JSON.stringify({ status: "running" }), { headers: { "Content-Type": "application/json" } });
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    await runAnalysis(env);
  },
};

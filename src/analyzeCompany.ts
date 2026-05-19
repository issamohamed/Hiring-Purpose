import type { JobPosting } from "./jobFetcher";
import type { NewsArticle, WikiSummary } from "./signalFetcher";

export interface CompanyInput {
  name: string;
  roles: JobPosting[];
  news: NewsArticle[];
  wiki: WikiSummary | null;
  profileLines: string[];
}

export interface CompanyAnalysis {
  score: number;
  recommendation: string;
  flags: string[];
  reasoning: string;
}

function buildSystemPrompt(profileLines: string[]): string {
  return `You are a hiring signal analyst evaluating companies for a specific candidate.

Candidate background:
${profileLines.map((l) => `- ${l}`).join("\n")}

For each company, reason across:
1. Open roles — relevance to the candidate's stack, experience, and target roles
2. News sentiment — detect layoffs, hiring freezes, leadership instability, or growth signals
3. Company context — use the Wikipedia summary for industry, size, founding year, and maturity signals
4. Pattern flags: sudden hiring spike (many identical roles), role mismatch, layoff news, early-stage risk, strong fit signal

Respond with strict JSON only. No markdown, no preamble, no trailing text.
Schema: { "score": integer 1-10, "recommendation": string under 20 words, "flags": string[], "reasoning": string under 100 words }`;
}

export function deriveRoleKeywords(profileLines: string[]): string[] {
  const text = profileLines.join(" ").toLowerCase();
  const techPattern =
    /\b(react|node\.?js|postgres(?:ql)?|typescript|javascript|python|java|go|rust|sql|nosql|mongodb|redis|aws|gcp|azure|docker|kubernetes|graphql|rest|api|git|workday|slate|crm|erp)\b/g;
  const techTerms = [...new Set(text.match(techPattern) ?? [])];
  const roleTerms = [
    "engineer", "developer", "software", "platform", "product", "data",
    "backend", "frontend", "fullstack", "full stack", "infrastructure",
    "architect", "sre", "devops", "ml", "ai", "research", "analytics",
  ];
  return [...techTerms, ...roleTerms];
}

function scoreRole(title: string, keywords: string[]): number {
  const lower = title.toLowerCase();
  return keywords.filter((k) => lower.includes(k)).length;
}

interface GroqResponse {
  choices: { message: { content: string } }[];
}

export async function analyzeCompany(
  input: CompanyInput,
  apiKey: string
): Promise<CompanyAnalysis | null> {
  const keywords = deriveRoleKeywords(input.profileLines);

  const sortedRoles = [...input.roles].sort(
    (a, b) => scoreRole(b.title, keywords) - scoreRole(a.title, keywords)
  );

  const payload = {
    company: input.name,
    wiki: input.wiki,
    open_roles: sortedRoles.slice(0, 20).map((r) => r.title),
    total_role_count: input.roles.length,
    recent_news: input.news.slice(0, 10).map((n) => ({
      headline: n.title,
      published: n.publishedAt,
    })),
  };

  console.log(`[analyzeCompany] ${input.name} — ${payload.open_roles.length} roles, ${payload.recent_news.length} news, wiki: ${input.wiki?.description ?? "none"}`);

  let res: Response;
  try {
    res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "llama-3.1-8b-instant",
        max_tokens: 300,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: buildSystemPrompt(input.profileLines) },
          {
            role: "user",
            content: `Analyze this company and return strict JSON only:\n${JSON.stringify(payload, null, 2)}`,
          },
        ],
      }),
    });
  } catch (err) {
    console.error(`[analyzeCompany] ${input.name} fetch threw:`, err);
    return null;
  }

  if (!res.ok) {
    const body = await res.text();
    console.error(`[analyzeCompany] ${input.name} non-200 from Groq:`, res.status, body);
    return null;
  }

  try {
    const envelope = (await res.json()) as GroqResponse;
    const text = envelope.choices[0]?.message.content ?? "";
    return JSON.parse(text) as CompanyAnalysis;
  } catch (err) {
    console.error(`[analyzeCompany] ${input.name} JSON parse failed:`, err);
    return null;
  }
}

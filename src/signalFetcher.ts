export interface NewsArticle {
  title: string;
  description: string;
  publishedAt: string;
  url: string;
}

export interface WikiSummary {
  title: string;
  description: string;
  extract: string;
}

export interface CompanySignals {
  news: NewsArticle[];
  wiki: WikiSummary | null;
}

// --- GNews types ---

interface GNewsArticle {
  title: string;
  description: string;
  publishedAt: string;
  url: string;
}

interface GNewsResponse {
  articles: GNewsArticle[];
}

// --- Wikipedia types ---

interface WikiResponse {
  type: string;
  title: string;
  description: string;
  extract: string;
}

// --- News ---

async function fetchNews(companyName: string, apiKey: string): Promise<NewsArticle[]> {
  try {
    const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const params = new URLSearchParams({ q: companyName, lang: "en", max: "10", from, token: apiKey });
    const res = await fetch(`https://gnews.io/api/v4/search?${params}`);
    if (!res.ok) return [];
    const data = (await res.json()) as GNewsResponse;
    return data.articles.map(({ title, description, publishedAt, url }) => ({
      title,
      description,
      publishedAt,
      url,
    }));
  } catch {
    return [];
  }
}

// --- Wikipedia summary ---

async function fetchWiki(companyName: string): Promise<WikiSummary | null> {
  // Try exact name first, then fall back to "{name} company" to avoid
  // landing on math/food/tree articles for single-word company names.
  const candidates = [companyName, `${companyName} company`];

  for (const query of candidates) {
    try {
      const title = encodeURIComponent(query);
      const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${title}`, {
        headers: { "User-Agent": "hire-purpose/1.0 (cloudflare-worker)" },
      });
      if (!res.ok) continue;
      const data = (await res.json()) as WikiResponse;
      if (data.type === "disambiguation") continue;
      // Skip pages that are clearly not about a company
      const desc = (data.description ?? "").toLowerCase();
      const notCompany = ["mathemat", "theorem", "food", "plant", "tree", "album", "film", "song"].some(
        (word) => desc.includes(word)
      );
      if (notCompany) continue;
      return {
        title: data.title,
        description: data.description ?? "",
        extract: data.extract?.slice(0, 400) ?? "",
      };
    } catch {
      continue;
    }
  }
  return null;
}

// --- Public API ---

export async function fetchCompanySignals(
  companyName: string,
  apiKey: string
): Promise<CompanySignals> {
  const [news, wiki] = await Promise.all([fetchNews(companyName, apiKey), fetchWiki(companyName)]);
  return { news, wiki };
}

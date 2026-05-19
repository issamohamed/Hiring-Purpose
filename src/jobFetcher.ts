export interface SalaryRange {
  amount: string;
  type: "yearly" | "hourly";
}

export interface JobPosting {
  company: string;
  title: string;
  datePosted: string;
  applyUrl: string;
  source: "greenhouse" | "lever" | "ashby";
  salary: SalaryRange | null;
}

export interface CompanyResult {
  slug: string;
  company: string | null;
  platform: "greenhouse" | "lever" | "ashby" | "not_found";
  jobs: JobPosting[];
  error?: string;
}

// --- Greenhouse types ---

interface GreenhouseBoard {
  name: string;
}

interface GreenhouseMetadataField {
  name: string;
  value: string | null;
}

interface GreenhouseJob {
  title: string;
  absolute_url: string;
  updated_at: string;
  metadata?: GreenhouseMetadataField[];
}

interface GreenhouseJobsResponse {
  jobs: GreenhouseJob[];
}

// --- Lever types ---

interface LeverCompensation {
  min?: number;
  max?: number;
  currency?: string;
  interval?: string;
}

interface LeverPosting {
  text: string;
  createdAt: number;
  hostedUrl: string;
  applyUrl?: string;
  salaryRange?: { min?: number; max?: number; currency?: string; interval?: string };
  compensation?: LeverCompensation;
}

// --- Salary helpers ---

function extractGreenhouseSalary(metadata?: GreenhouseMetadataField[]): SalaryRange | null {
  if (!metadata?.length) return null;
  const salaryFields = ["salary", "compensation", "pay", "wage", "salary range", "comp"];
  for (const field of metadata) {
    const key = (field.name ?? "").toLowerCase();
    if (salaryFields.some((f) => key.includes(f)) && field.value) {
      const raw = String(field.value).trim();
      const isHourly = /\bhr\b|hour/i.test(raw);
      return { amount: raw, type: isHourly ? "hourly" : "yearly" };
    }
  }
  return null;
}

function extractLeverSalary(posting: LeverPosting): SalaryRange | null {
  const comp = posting.salaryRange ?? posting.compensation;
  if (!comp) return null;
  const { min, max, currency = "USD", interval = "" } = comp;
  if (!min && !max) return null;
  const fmt = (n: number) =>
    currency === "USD" ? `$${n.toLocaleString("en-US")}` : `${currency} ${n.toLocaleString("en-US")}`;
  const amount = min && max ? `${fmt(min)}–${fmt(max)}` : fmt((min ?? max)!);
  const isHourly = /hour/i.test(interval);
  return { amount, type: isHourly ? "hourly" : "yearly" };
}

// --- Greenhouse ---

async function fetchGreenhouse(slug: string): Promise<{ company: string; jobs: JobPosting[] } | null> {
  const [boardRes, jobsRes] = await Promise.all([
    fetch(`https://boards-api.greenhouse.io/v1/boards/${slug}`),
    fetch(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`),
  ]);

  if (!boardRes.ok || !jobsRes.ok) return null;

  const board = (await boardRes.json()) as GreenhouseBoard;
  const data = (await jobsRes.json()) as GreenhouseJobsResponse;

  return {
    company: board.name,
    jobs: data.jobs.map((job) => ({
      company: board.name,
      title: job.title,
      datePosted: job.updated_at,
      applyUrl: job.absolute_url,
      source: "greenhouse",
      salary: extractGreenhouseSalary(job.metadata),
    })),
  };
}

// --- Lever ---

async function fetchLever(slug: string): Promise<{ company: string; jobs: JobPosting[] } | null> {
  const res = await fetch(`https://api.lever.co/v0/postings/${slug}?mode=json`);
  if (!res.ok) return null;

  const postings = (await res.json()) as LeverPosting[];
  const company = slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  return {
    company,
    jobs: postings.map((posting) => ({
      company,
      title: posting.text,
      datePosted: new Date(posting.createdAt).toISOString(),
      applyUrl: posting.applyUrl ?? posting.hostedUrl,
      source: "lever",
      salary: extractLeverSalary(posting),
    })),
  };
}

// --- Ashby types ---

interface AshbyPosting {
  title: string;
  publishedDate: string;
  externalLink?: string;
  jobPostingUrls?: { url: string }[];
  compensationTierSummary?: string;
}

interface AshbyBoardResponse {
  results?: {
    jobPostings?: AshbyPosting[];
    organization?: { name?: string };
  };
}

async function fetchAshby(slug: string): Promise<{ company: string; jobs: JobPosting[] } | null> {
  const res = await fetch("https://api.ashbyhq.com/posting-public/job-board", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizationHostedJobsPageName: slug }),
  });
  if (!res.ok) return null;

  const data = (await res.json()) as AshbyBoardResponse;
  const postings = data.results?.jobPostings;
  if (!Array.isArray(postings)) return null;

  const company = data.results?.organization?.name
    ?? slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  return {
    company,
    jobs: postings.map((p) => {
      const applyUrl = p.externalLink ?? p.jobPostingUrls?.[0]?.url ?? `https://jobs.ashbyhq.com/${slug}`;
      let salary: SalaryRange | null = null;
      if (p.compensationTierSummary) {
        const isHourly = /hour/i.test(p.compensationTierSummary);
        salary = { amount: p.compensationTierSummary, type: isHourly ? "hourly" : "yearly" };
      }
      return {
        company,
        title: p.title,
        datePosted: p.publishedDate,
        applyUrl,
        source: "ashby" as const,
        salary,
      };
    }),
  };
}

export async function fetchJobsForSlugs(slugs: string[]): Promise<CompanyResult[]> {
  return Promise.all(
    slugs.map(async (slug): Promise<CompanyResult> => {
      let ghResult: Awaited<ReturnType<typeof fetchGreenhouse>> = null;
      let leverResult: Awaited<ReturnType<typeof fetchLever>> = null;
      let ashbyResult: Awaited<ReturnType<typeof fetchAshby>> = null;

      try {
        ghResult = await fetchGreenhouse(slug);
      } catch {}

      if (ghResult !== null) {
        return { slug, company: ghResult.company, platform: "greenhouse", jobs: ghResult.jobs };
      }

      try {
        leverResult = await fetchLever(slug);
      } catch {}

      if (leverResult !== null) {
        return { slug, company: leverResult.company, platform: "lever", jobs: leverResult.jobs };
      }

      try {
        ashbyResult = await fetchAshby(slug);
      } catch {}

      if (ashbyResult !== null) {
        return { slug, company: ashbyResult.company, platform: "ashby", jobs: ashbyResult.jobs };
      }

      return {
        slug,
        company: null,
        platform: "not_found",
        jobs: [],
        error: `No Greenhouse, Lever, or Ashby board found for slug "${slug}"`,
      };
    })
  );
}

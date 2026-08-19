// --- Shared Groq client ---
//
// Every chat model Groq still serves is a reasoning model: it burns tokens on an
// internal reasoning pass before emitting the answer, and those tokens are billed
// against the same completion budget as the answer itself. A budget sized for the
// older non-reasoning models (llama-3.x) gets swallowed whole by that pass, so the
// model never reaches the closing brace and Groq rejects the call with
// HTTP 400 `json_validate_failed` — "max completion tokens reached before
// generating a valid document" — rather than returning partial JSON.
//
// Two things keep that from happening: `reasoning_effort: "low"`, which keeps the
// reasoning pass short, and a completion budget with room for reasoning *and*
// payload. Reasoning models also want `max_completion_tokens`; `max_tokens` is the
// legacy spelling.
//
// Model lives here so a decommission is a one-line change instead of a hunt.

export const GROQ_MODEL = "openai/gpt-oss-120b";

const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";

export interface GroqMessage {
  role: "system" | "user";
  content: string;
}

export interface GroqJSONOptions {
  apiKey: string;
  messages: GroqMessage[];
  /** Budget for reasoning + answer combined. Unused tokens are never billed. */
  maxCompletionTokens: number;
  /** Shows up in logs so a failure points at the feature that made the call. */
  label: string;
}

/**
 * Calls Groq in JSON mode and parses the result.
 * Returns null on transport failure, a non-200, or unparseable content —
 * every one of which is logged with the response body so the cause is visible
 * in `wrangler tail` instead of collapsing into a bare 500.
 */
export async function groqJSON<T>(opts: GroqJSONOptions): Promise<T | null> {
  const { apiKey, messages, maxCompletionTokens, label } = opts;

  if (!apiKey) {
    console.error(`[groq:${label}] GROQ_API_KEY is not set`);
    return null;
  }

  let res: Response;
  try {
    res = await fetch(GROQ_ENDPOINT, {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: GROQ_MODEL,
        max_completion_tokens: maxCompletionTokens,
        reasoning_effort: "low",
        response_format: { type: "json_object" },
        messages,
      }),
    });
  } catch (err) {
    console.error(`[groq:${label}] fetch threw:`, err);
    return null;
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "<unreadable>");
    console.error(`[groq:${label}] non-200 from Groq:`, res.status, body);
    return null;
  }

  let content: string;
  try {
    const envelope = (await res.json()) as {
      choices: { message: { content: string }; finish_reason?: string }[];
    };
    const choice = envelope.choices[0];
    if (choice?.finish_reason === "length") {
      // Budget ran out mid-answer; whatever came back is truncated JSON.
      console.error(
        `[groq:${label}] truncated at ${maxCompletionTokens} completion tokens — raise the budget`
      );
      return null;
    }
    content = choice?.message.content ?? "";
  } catch (err) {
    console.error(`[groq:${label}] malformed response envelope:`, err);
    return null;
  }

  try {
    return JSON.parse(content) as T;
  } catch (err) {
    console.error(`[groq:${label}] content was not valid JSON:`, err, content.slice(0, 300));
    return null;
  }
}

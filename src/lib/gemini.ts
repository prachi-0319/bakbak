export const GEMINI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta";

// Confirmed live via GET /v1beta/models on 2026-12-29 (~1.0s latency, HTTP 200).
// Note: gemini-2.5-flash returns 404 for new users; gemini-3.8-flash takes 15-44s.
export const GEMINI_MODEL = "gemini-3.5-flash-lite";

export function getGeminiApiKey(): string | null {
  const raw = process.env.GEMINI_API_KEY?.trim();
  if (!raw || raw === "your_gemini_api_key_here") {
    return null;
  }
  return raw;
}

export function isGeminiKeyConfigured(): boolean {
  return getGeminiApiKey() !== null;
}

interface GeminiJsonOptions {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxOutputTokens?: number;
}

export async function generateGeminiJson<T>({
  systemPrompt,
  userPrompt,
  temperature = 0.6,
  maxOutputTokens = 512,
}: GeminiJsonOptions): Promise<
  { ok: true; data: T; raw: string } | { ok: false; status: number; message: string }
> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      message: "GEMINI_API_KEY is not set on the server.",
    };
  }

  let response: Response;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  try {
    response = await fetch(
      `${GEMINI_BASE_URL}/models/${GEMINI_MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemPrompt }],
          },
          generationConfig: {
            responseMimeType: "application/json",
            temperature,
            maxOutputTokens,
          },
          contents: [
            {
              role: "user",
              parts: [{ text: userPrompt }],
            },
          ],
        }),
      }
    );
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      message: isAbort
        ? "Gemini API request timed out."
        : "Could not reach Gemini API.",
    };
  } finally {
    clearTimeout(timeoutId);
  }

  const payload = (await response.json().catch(() => null)) as
    | {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
        }>;
        error?: { message?: string };
      }
    | null;

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      message:
        payload?.error?.message ??
        `Gemini request failed with status ${response.status}.`,
    };
  }

  const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  if (!text.trim()) {
    return {
      ok: false,
      status: 502,
      message: "Gemini returned an empty response.",
    };
  }

  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  try {
    return { ok: true, data: JSON.parse(cleaned) as T, raw: cleaned };
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return {
          ok: true,
          data: JSON.parse(cleaned.slice(start, end + 1)) as T,
          raw: cleaned,
        };
      } catch {
        // fall through
      }
    }
    return {
      ok: false,
      status: 502,
      message: "Gemini returned invalid JSON.",
    };
  }
}

/**
 * Checks whether a line of dialogue leaks any of the target words,
 * including common inflected forms (-s, -es, -ed, -ing, -ly, -er, -ness, etc.).
 */
export function findLeakedTargetWords(
  text: string,
  targetWords: ReadonlyArray<string>
): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, " ");
  const tokens = normalized.split(/\s+/).filter(Boolean);

  const leaked: string[] = [];
  for (const rawWord of targetWords) {
    const word = rawWord.trim().toLowerCase();
    if (!word) continue;

    // Strip final silent 'e' or 'y' for stemming (e.g. alleviate -> alleviat, pragmatic -> pragmati).
    const base =
      word.length > 5 && (word.endsWith("e") || word.endsWith("y"))
        ? word.slice(0, -1)
        : word;

    const hit = tokens.some((tok) => {
      if (tok === word) return true;
      if (tok.startsWith(word)) {
        const suffix = tok.slice(word.length);
        return /^(s|es|ed|d|ing|ly|er|ers|est|ness|ity|ment|ally|ize|ised|ized|al)$/.test(
          suffix
        );
      }
      if (base.length >= 5 && tok.startsWith(base)) {
        const suffix = tok.slice(base.length);
        return /^(e|es|ed|ing|ion|ions|ive|al|ally|i|ies|ied|ily|iness|ity|or|er|ers)$/.test(
          suffix
        );
      }
      return false;
    });

    if (hit) leaked.push(rawWord);
  }

  return leaked;
}

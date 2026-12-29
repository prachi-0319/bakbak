import { GEMINI_MODEL, generateGeminiJson, isGeminiKeyConfigured } from "@/lib/gemini";
import {
  extractSarvamError,
  getSarvamApiKey,
  isSarvamKeyConfigured,
  SARVAM_BASE_URL,
  SARVAM_MODELS,
} from "@/lib/sarvam";

interface SceneJsonOptions {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
}

export type SceneJsonResult<T> =
  | { ok: true; data: T; model: string; fallbackUsed: boolean }
  | { ok: false; status: number; message: string; keyMissing: boolean };

function parseLooseJson<T>(raw: string): T | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (!cleaned) return null;

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function generateSarvamSceneJson<T>({
  systemPrompt,
  userPrompt,
  temperature = 0.3,
  maxTokens = 320,
}: SceneJsonOptions): Promise<
  { ok: true; data: T } | { ok: false; status: number; message: string }
> {
  const apiKey = getSarvamApiKey();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      message: "SARVAM_API_KEY is not set on the server.",
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  let response: Response;
  try {
    response = await fetch(`${SARVAM_BASE_URL}/v2/chat/completions`, {
      method: "POST",
      headers: {
        "api-subscription-key": apiKey,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: SARVAM_MODELS.sceneChat,
        temperature,
        max_tokens: maxTokens,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      message: isAbort
        ? "Sarvam scene model timed out."
        : "Could not reach api.sarvam.ai.",
    };
  } finally {
    clearTimeout(timeoutId);
  }

  const parsed = (await response.json().catch(() => null)) as
    | Record<string, unknown>
    | null;

  if (!response.ok) {
    const err = extractSarvamError(
      parsed,
      `Sarvam scene chat failed with status ${response.status}.`
    );
    return { ok: false, status: response.status, message: err.message };
  }

  const choices = Array.isArray(parsed?.choices) ? parsed.choices : [];
  const firstChoice =
    choices[0] && typeof choices[0] === "object"
      ? (choices[0] as Record<string, unknown>)
      : null;
  const message =
    firstChoice?.message && typeof firstChoice.message === "object"
      ? (firstChoice.message as Record<string, unknown>)
      : null;
  const content = typeof message?.content === "string" ? message.content : "";

  const data = parseLooseJson<T>(content);
  if (!data) {
    return {
      ok: false,
      status: 502,
      message: "Sarvam scene model returned invalid JSON.",
    };
  }

  return { ok: true, data };
}

/**
 * Primary: sarvam-105b-conversations (won 3-probe benchmark: 3/3 valid JSON under 2s, avg ~381ms).
 * Fallback: gemini-3.5-flash-lite (3/3 accuracy, 0/3 leaks, avg ~1912ms).
 */
export async function generateSceneJsonWithFallback<T>(
  options: SceneJsonOptions & { preferFallback?: boolean }
): Promise<SceneJsonResult<T>> {
  const sarvamOk = isSarvamKeyConfigured();
  const geminiOk = isGeminiKeyConfigured();

  if (!sarvamOk && !geminiOk) {
    return {
      ok: false,
      status: 503,
      message: "Neither SARVAM_API_KEY nor GEMINI_API_KEY is set on the server.",
      keyMissing: true,
    };
  }

  if (options.preferFallback && geminiOk) {
    const g = await generateGeminiJson<T>({
      systemPrompt: options.systemPrompt,
      userPrompt: options.userPrompt,
      temperature: options.temperature ?? 0.3,
      maxOutputTokens: options.maxTokens ?? 320,
    });
    if (g.ok) {
      return { ok: true, data: g.data, model: GEMINI_MODEL, fallbackUsed: true };
    }
    if (sarvamOk) {
      const s = await generateSarvamSceneJson<T>(options);
      if (s.ok) {
        return {
          ok: true,
          data: s.data,
          model: SARVAM_MODELS.sceneChat,
          fallbackUsed: false,
        };
      }
      return { ok: false, status: s.status, message: s.message, keyMissing: false };
    }
    return { ok: false, status: g.status, message: g.message, keyMissing: false };
  }

  if (sarvamOk) {
    const s = await generateSarvamSceneJson<T>(options);
    if (s.ok) {
      return {
        ok: true,
        data: s.data,
        model: SARVAM_MODELS.sceneChat,
        fallbackUsed: false,
      };
    }
    if (!geminiOk) {
      return { ok: false, status: s.status, message: s.message, keyMissing: false };
    }
  }

  const g = await generateGeminiJson<T>({
    systemPrompt: options.systemPrompt,
    userPrompt: options.userPrompt,
    temperature: options.temperature ?? 0.3,
    maxOutputTokens: options.maxTokens ?? 320,
  });
  if (g.ok) {
    return { ok: true, data: g.data, model: GEMINI_MODEL, fallbackUsed: true };
  }

  return { ok: false, status: g.status, message: g.message, keyMissing: false };
}

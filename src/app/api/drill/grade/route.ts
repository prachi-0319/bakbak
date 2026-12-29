import { NextResponse } from "next/server";
import {
  extractSarvamError,
  getSarvamApiKey,
  SARVAM_BASE_URL,
  SARVAM_MODELS,
} from "@/lib/sarvam";
import { isNoAnswerTranscript } from "@/lib/words";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Verdict = "correct" | "close" | "wrong" | "retry";

export interface GradeResult {
  retry: boolean;
  verdict: Verdict | null;
  feedback: string;
  pronunciation_ok: boolean;
}

const SYSTEM_PROMPT = [
  "You are grading a player's spoken definition of a vocabulary word in a quick voice game.",
  "Return ONLY a single raw JSON object with these exact three keys:",
  '- "verdict": one of "correct", "close", "wrong", or "retry"',
  '- "feedback": one short, warm, spoken sentence addressed to the player using "you" (under 18 words, no quotes or markdown)',
  '- "pronunciation_ok": boolean indicating whether the player pronounced the target word acceptably',
  'Use "retry" if the player gave no real attempt at a meaning (silence, hesitation, filler, "I don\'t know", "not sure", or asking to repeat).',
  'Be generous: if the player is even partially right or captures the gist, return "correct" or default to "close". Only return "wrong" when the player clearly attempted a definition that is unrelated, opposite, or nonsensical.',
  "For pronunciation_ok: if the player did not attempt to say the target word in their answer, set pronunciation_ok to true. Only set it to false if the transcript shows a garbled or clearly mispronounced attempt at the target word itself.",
  "Output raw JSON only. No markdown fences, no extra text.",
].join("\n");

function parseGradeJson(raw: string): GradeResult | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;

  const rawVerdict =
    typeof obj.verdict === "string" ? obj.verdict.trim().toLowerCase() : "";

  if (rawVerdict === "retry") {
    return {
      retry: true,
      verdict: null,
      feedback:
        typeof obj.feedback === "string" && obj.feedback.trim()
          ? obj.feedback.trim()
          : "No answer caught — take another shot whenever you're ready.",
      pronunciation_ok: true,
    };
  }

  const verdict: Verdict =
    rawVerdict === "correct" || rawVerdict === "close" || rawVerdict === "wrong"
      ? rawVerdict
      : "close";

  const feedback =
    typeof obj.feedback === "string" && obj.feedback.trim()
      ? obj.feedback.trim()
      : verdict === "wrong"
        ? "Not quite this time—take a quick look at the meaning below."
        : "Good instinct—you got the core idea.";

  const pronunciation_ok =
    typeof obj.pronunciation_ok === "boolean" ? obj.pronunciation_ok : true;

  return { retry: false, verdict, feedback, pronunciation_ok };
}

export async function POST(request: Request) {
  const apiKey = getSarvamApiKey();
  if (!apiKey) {
    return NextResponse.json(
      {
        error: "key_not_set",
        message: "SARVAM_API_KEY is not set on the server.",
      },
      { status: 503 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "invalid_json", message: "Expected JSON body." },
      { status: 400 }
    );
  }

  const record =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const word = typeof record.word === "string" ? record.word.trim() : "";
  const definition =
    typeof record.definition === "string" ? record.definition.trim() : "";
  const transcript =
    typeof record.transcript === "string" ? record.transcript.trim() : "";

  if (!word || !definition) {
    return NextResponse.json(
      { error: "missing_word", message: "Missing word or true definition." },
      { status: 400 }
    );
  }

  // Silence, empty recordings, fillers, and "I don't know" never count as a miss.
  if (isNoAnswerTranscript(transcript)) {
    return NextResponse.json<GradeResult>({
      retry: true,
      verdict: null,
      feedback: transcript
        ? "No rush — take another shot whenever you're ready."
        : "Didn't catch anything — try again whenever you're ready.",
      pronunciation_ok: true,
    });
  }

  let sarvamResponse: Response;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  try {
    sarvamResponse = await fetch(`${SARVAM_BASE_URL}/v2/chat/completions`, {
      method: "POST",
      headers: {
        "api-subscription-key": apiKey,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: SARVAM_MODELS.chat,
        temperature: 0.2,
        max_tokens: 512,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: `Target word: ${word}\nTrue definition: ${definition}\nPlayer transcript: ${transcript}`,
          },
        ],
      }),
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return NextResponse.json(
      {
        error: isAbort ? "timeout" : "network_error",
        message: isAbort
          ? "Grading timed out. Please try again."
          : "Could not reach api.sarvam.ai.",
      },
      { status: isAbort ? 504 : 502 }
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const parsed = (await sarvamResponse.json().catch(() => null)) as
    | Record<string, unknown>
    | null;

  if (!sarvamResponse.ok) {
    const err = extractSarvamError(
      parsed,
      `Sarvam chat failed with status ${sarvamResponse.status}.`
    );
    return NextResponse.json(
      {
        error: err.code ?? "sarvam_chat_error",
        message: err.message,
        requestId: err.requestId,
      },
      { status: sarvamResponse.status }
    );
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

  const grade = parseGradeJson(content);
  if (!grade) {
    return NextResponse.json(
      {
        error: "invalid_model_json",
        message: "The grading model returned an unexpected format.",
      },
      { status: 502 }
    );
  }

  return NextResponse.json({
    ...grade,
    model: SARVAM_MODELS.chat,
  });
}

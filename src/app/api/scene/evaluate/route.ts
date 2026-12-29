import { NextResponse } from "next/server";
import { getSarvamApiKey, SARVAM_BASE_URL } from "@/lib/sarvam";
import { isNoAnswerTranscript, normalizeSpeechText } from "@/lib/words";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EVAL_MODEL = "sarvam-105b-conversations";

const SYSTEM_PROMPT = [
  "You judge a single spoken turn in a vocabulary roleplay game.",
  "Return ONLY one raw JSON object with these exact keys:",
  '- "used_correctly": boolean (true if the player used the targetWord or a natural form of it like -s/-ed/-ing/-ly sensibly in their reply; be generous)',
  '- "pronunciation_ok": boolean (false ONLY if the transcript shows a garbled attempt at the targetWord; otherwise true)',
  '- "next_turn": integer (turn + 1 if used_correctly is true, else turn)',
  '- "note": one very short encouraging sentence (under 14 words)',
  "Output raw JSON only. No markdown, no extra text.",
].join("\n");

function wordStemMatch(transcript: string, targetWord: string): boolean {
  const norm = normalizeSpeechText(transcript);
  const target = normalizeSpeechText(targetWord);
  if (!norm || !target) return false;
  const stem = target.length > 5 ? target.slice(0, target.length - 1) : target;
  const words = norm.split(" ");
  return words.some((w) => w === target || w.startsWith(stem));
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
  const turn = typeof record.turn === "number" && Number.isFinite(record.turn) ? record.turn : 1;
  const totalTurns =
    typeof record.totalTurns === "number" && Number.isFinite(record.totalTurns)
      ? record.totalTurns
      : 8;
  const missesOnTurn =
    typeof record.missesOnTurn === "number" && Number.isFinite(record.missesOnTurn)
      ? record.missesOnTurn
      : 0;
  const targetWord =
    typeof record.targetWord === "string" ? record.targetWord.trim() : "";
  const definition =
    typeof record.definition === "string" ? record.definition.trim() : "";
  const characterLine =
    typeof record.characterLine === "string" ? record.characterLine.trim() : "";
  const transcript =
    typeof record.transcript === "string" ? record.transcript.trim() : "";

  if (!targetWord) {
    return NextResponse.json(
      { error: "missing_target", message: "Missing targetWord." },
      { status: 400 }
    );
  }

  // First empty/silence/IDK hesitation never penalizes or dead-ends.
  if (isNoAnswerTranscript(transcript)) {
    if (missesOnTurn >= 1) {
      // Second empty hesitation also covers and advances so the scene never gets stuck.
      return NextResponse.json({
        retry: false,
        used_correctly: false,
        pronunciation_ok: true,
        covered: true,
        next_turn: Math.min(turn + 1, totalTurns + 1),
        note: "No worries — moving on.",
        model: EVAL_MODEL,
      });
    }
    return NextResponse.json({
      retry: true,
      used_correctly: false,
      pronunciation_ok: true,
      covered: false,
      next_turn: turn,
      note: transcript
        ? "Take a breath and try using the word when you're ready."
        : "Didn't catch your reply — hold to try again.",
      model: EVAL_MODEL,
    });
  }

  let usedCorrectly = false;
  let pronunciationOk = true;
  let note = "";

  try {
    const sarvamResponse = await fetch(`${SARVAM_BASE_URL}/v2/chat/completions`, {
      method: "POST",
      headers: {
        "api-subscription-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: EVAL_MODEL,
        temperature: 0.1,
        max_tokens: 300,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              `Turn: ${turn} of ${totalTurns}`,
              `Target word: ${targetWord} (${definition})`,
              `Character said: ${characterLine}`,
              `Player replied: ${transcript}`,
            ].join("\n"),
          },
        ],
      }),
    });

    const parsed = (await sarvamResponse.json().catch(() => null)) as
      | Record<string, unknown>
      | null;

    if (sarvamResponse.ok) {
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
      const cleaned = content
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "")
        .trim();
      const obj = JSON.parse(cleaned) as Record<string, unknown>;

      usedCorrectly = obj.used_correctly === true;
      pronunciationOk =
        typeof obj.pronunciation_ok === "boolean" ? obj.pronunciation_ok : true;
      note = typeof obj.note === "string" ? obj.note.trim() : "";
    } else {
      usedCorrectly = wordStemMatch(transcript, targetWord);
    }
  } catch {
    // Graceful fallback ensures the scene can never dead-end on a transient API issue.
    usedCorrectly = wordStemMatch(transcript, targetWord);
  }

  // Enforce the two-miss rule strictly on the server so a scene can never stall.
  if (usedCorrectly) {
    return NextResponse.json({
      retry: false,
      used_correctly: true,
      pronunciation_ok: pronunciationOk,
      covered: false,
      next_turn: Math.min(turn + 1, totalTurns + 1),
      note: note || `Nice use of "${targetWord}".`,
      model: EVAL_MODEL,
    });
  }

  const nextMissCount = missesOnTurn + 1;
  if (nextMissCount >= 2) {
    return NextResponse.json({
      retry: false,
      used_correctly: false,
      pronunciation_ok: pronunciationOk,
      covered: true,
      next_turn: Math.min(turn + 1, totalTurns + 1),
      note: "Moving on — no stress.",
      model: EVAL_MODEL,
    });
  }

  return NextResponse.json({
    retry: false,
    used_correctly: false,
    pronunciation_ok: pronunciationOk,
    covered: false,
    next_turn: turn,
    note: note || `Try working "${targetWord}" into your reply once more.`,
    model: EVAL_MODEL,
  });
}

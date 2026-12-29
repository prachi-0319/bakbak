import { NextResponse } from "next/server";
import {
  extractSarvamError,
  getSarvamApiKey,
  SARVAM_BASE_URL,
} from "@/lib/sarvam";
import {
  buildTurnWordPlan,
  getSceneTemplateById,
  SCENE_TEMPLATES,
  type SceneTemplate,
  type SceneTurn,
} from "@/lib/scenes";
import type { WordEntry } from "@/lib/words";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SCENE_MODEL = "sarvam-105b-conversations";

const SYSTEM_PROMPT = [
  "You write crisp, natural spoken dialogue for a voice vocabulary game.",
  "Write REAL spoken sentences a human would actually say out loud. Never output placeholders or ellipses.",
  "Output ONLY one valid JSON object with these exact keys:",
  '- "opening": 1 short sentence setting the moment (under 18 words)',
  '- "turns": an array of EXACTLY 8 objects, each with these exact keys:',
  '  - "turn": integer 1 through 8',
  '  - "line": 1 to 2 natural, punchy spoken sentences from the character (under 24 words) that invite the player to respond using the assigned targetWord',
  '  - "targetWord": the exact assigned lowercase target word for that turn',
  '  - "coverLine": 1 short statement (under 14 words) that wraps up the beat for the player and moves on (NEVER ask the player to try again)',
  "Do not write stage directions, speaker prefixes, markdown fences, or commentary.",
].join("\n");

function isRealText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < 6) return false;
  if (/^\.+$/.test(trimmed)) return false;
  return true;
}

function buildFallbackLine(template: SceneTemplate, turn: number, targetWord: string): string {
  const slot = template.wordSlots[turn - 1] ?? "Continue the conversation";
  return `Let's talk about ${slot.toLowerCase()}. What would you say to describe it?`;
}

function buildFallbackCover(targetWord: string): string {
  return `Fair enough—let's call it ${targetWord} and move right along.`;
}

function parseAndNormalizeScene(
  raw: string,
  template: SceneTemplate,
  wordPlan: string[]
): { opening: string; turns: SceneTurn[] } | null {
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
  const rawTurns = Array.isArray(obj.turns) ? obj.turns : [];
  if (rawTurns.length < 4) return null;

  const opening = isRealText(obj.opening)
    ? obj.opening.trim()
    : template.setting;

  const turns: SceneTurn[] = [];
  for (let i = 0; i < 8; i += 1) {
    const rawTurn =
      rawTurns[i] && typeof rawTurns[i] === "object"
        ? (rawTurns[i] as Record<string, unknown>)
        : {};
    const assignedWord = wordPlan[i] ?? wordPlan[0];
    const line = isRealText(rawTurn.line)
      ? rawTurn.line.trim()
      : buildFallbackLine(template, i + 1, assignedWord);
    const coverLine = isRealText(rawTurn.coverLine)
      ? rawTurn.coverLine.trim()
      : buildFallbackCover(assignedWord);

    turns.push({
      turn: i + 1,
      line,
      targetWord: assignedWord,
      coverLine,
    });
  }

  return { opening, turns };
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
  const templateId =
    typeof record.templateId === "string" ? record.templateId.trim() : "";
  const template = getSceneTemplateById(templateId) ?? SCENE_TEMPLATES[0];

  const rawWords = Array.isArray(record.words) ? record.words : [];
  const words: WordEntry[] = rawWords
    .filter((w): w is Record<string, unknown> => Boolean(w) && typeof w === "object")
    .map((w) => ({
      id: typeof w.id === "string" ? w.id : String(w.word ?? "").toLowerCase(),
      word: typeof w.word === "string" ? w.word.trim() : "",
      devanagari: typeof w.devanagari === "string" ? w.devanagari.trim() : "",
      definition: typeof w.definition === "string" ? w.definition.trim() : "",
      example: typeof w.example === "string" ? w.example.trim() : "",
    }))
    .filter((w) => w.word.length > 0)
    .slice(0, 6);

  if (words.length === 0) {
    return NextResponse.json(
      { error: "missing_words", message: "Provide six words to build a scene." },
      { status: 400 }
    );
  }

  const wordPlan = buildTurnWordPlan(words);
  const wordDefs = new Map(words.map((w) => [w.word.toLowerCase(), w.definition]));
  const planText = wordPlan
    .map((word, idx) => {
      const slot = template.wordSlots[idx] ?? "Follow-up turn";
      const def = wordDefs.get(word) ?? "";
      return `Turn ${idx + 1} (${slot}) -> targetWord: "${word}"${def ? ` (meaning: ${def})` : ""}`;
    })
    .join("\n");

  const userPrompt = [
    `Scene: ${template.title}`,
    `Setting: ${template.setting}`,
    `Character: ${template.character}, ${template.role}`,
    `What they want: ${template.wants}`,
    `Tone: ${template.tone}`,
    "",
    "Assigned 8 turns:",
    planText,
  ].join("\n");

  let normalized: { opening: string; turns: SceneTurn[] } | null = null;
  let lastError: string | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let sarvamResponse: Response;
    try {
      sarvamResponse = await fetch(`${SARVAM_BASE_URL}/v2/chat/completions`, {
        method: "POST",
        headers: {
          "api-subscription-key": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: SCENE_MODEL,
          temperature: attempt === 0 ? 0.45 : 0.2,
          max_tokens: 2048,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
          ],
        }),
      });
    } catch {
      lastError = "Could not reach api.sarvam.ai.";
      continue;
    }

    const parsed = (await sarvamResponse.json().catch(() => null)) as
      | Record<string, unknown>
      | null;

    if (!sarvamResponse.ok) {
      const err = extractSarvamError(
        parsed,
        `Sarvam scene generation failed (${sarvamResponse.status}).`
      );
      return NextResponse.json(
        {
          error: err.code ?? "sarvam_scene_error",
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

    normalized = parseAndNormalizeScene(content, template, wordPlan);
    if (normalized) break;
    lastError = "Scene generator returned an unexpected JSON format.";
  }

  if (!normalized) {
    return NextResponse.json(
      {
        error: "scene_generation_failed",
        message: lastError ?? "Could not generate the scene. Please try again.",
      },
      { status: 502 }
    );
  }

  return NextResponse.json({
    template,
    opening: normalized.opening,
    turns: normalized.turns,
    model: SCENE_MODEL,
  });
}

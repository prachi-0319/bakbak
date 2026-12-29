import { NextResponse } from "next/server";
import { findLeakedTargetWords, GEMINI_MODEL } from "@/lib/gemini";
import { SARVAM_MODELS } from "@/lib/sarvam";
import { generateSceneJsonWithFallback } from "@/lib/sceneLlm";
import { getSceneTemplateById, SCENE_TEMPLATES } from "@/lib/scenes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const START_SYSTEM_PROMPT = [
  "You are opening a short, realistic spoken scene for a voice vocabulary game.",
  "Write in character. Stay vivid, natural, and brisk.",
  "Return ONLY a single JSON object with these exact keys:",
  '- "opening": one short line (under 18 words) setting the immediate moment and stake.',
  '- "firstQuestion": the character\'s first spoken line (1-2 short sentences, under 24 words) ending in a real question about the scene that invites the player to reply.',
  "Hard rules:",
  "- NEVER use ANY of the forbidden words in opening or firstQuestion, in ANY form (no plurals, verb tenses, or adverbs).",
  "- Do NOT ask the player to define a word or hint at a vocabulary word.",
  "- Give the character something concrete they want right now.",
  "- Plain spoken English only. No stage directions, no markdown, no emojis.",
].join("\n");

interface StartModelOutput {
  opening?: string;
  firstQuestion?: string;
}

export async function POST(request: Request) {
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
  const words = rawWords
    .filter((w): w is Record<string, unknown> => Boolean(w) && typeof w === "object")
    .map((w) => ({
      word: typeof w.word === "string" ? w.word.trim() : "",
      definition: typeof w.definition === "string" ? w.definition.trim() : "",
    }))
    .filter((w) => w.word.length > 0)
    .slice(0, 8);

  if (words.length === 0) {
    return NextResponse.json(
      { error: "missing_words", message: "Provide between 2 and 8 target words." },
      { status: 400 }
    );
  }

  const wordList = words.map((w) => w.word);
  const firstTarget = words[0];

  const baseUserPrompt = [
    `Scene: ${template.title}`,
    `Setting: ${template.setting}`,
    `Character: ${template.character}, ${template.role}`,
    `What ${template.character} wants: ${template.wants}`,
    `Tone: ${template.tone}`,
    `Forbidden words (NEVER say any of these in any form): ${wordList.join(", ")}`,
    `Situation cue (for framing the question naturally, without saying the word): ${firstTarget.definition}`,
  ].join("\n");

  let opening = "";
  let firstQuestion = "";
  let usedModel: string = SARVAM_MODELS.sceneChat;
  let fallbackUsed = false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const extra =
      attempt === 0
        ? ""
        : `\n\nWARNING: Your previous draft used a forbidden word. Rewrite BOTH fields without ANY of: ${wordList.join(", ")}.`;

    const res = await generateSceneJsonWithFallback<StartModelOutput>({
      systemPrompt: START_SYSTEM_PROMPT,
      userPrompt: baseUserPrompt + extra,
      temperature: attempt === 0 ? 0.45 : 0.25,
      maxTokens: 256,
      preferFallback: attempt === 1,
    });

    if (!res.ok) {
      if (attempt === 0 && res.keyMissing) {
        return NextResponse.json(
          { error: "scene_keys_not_set", message: res.message },
          { status: 503 }
        );
      }
      continue;
    }

    usedModel = res.model;
    fallbackUsed = res.fallbackUsed;

    const candOpening =
      typeof res.data.opening === "string" ? res.data.opening.trim().slice(0, 220) : "";
    const candQuestion =
      typeof res.data.firstQuestion === "string"
        ? res.data.firstQuestion.trim().slice(0, 240)
        : "";

    if (!candOpening || !candQuestion) continue;

    const leaked = findLeakedTargetWords(
      `${candOpening} ${candQuestion}`,
      wordList
    );
    if (leaked.length === 0) {
      opening = candOpening;
      firstQuestion = candQuestion;
      break;
    }
  }

  // Neutral word-free fallback if both attempts leak or fail.
  if (!opening || !firstQuestion) {
    opening = template.setting;
    firstQuestion = `We are short on time here. What is your honest take on what is happening right in front of us?`;
    fallbackUsed = true;
    usedModel = `fallback(${usedModel || GEMINI_MODEL})`;
  }

  return NextResponse.json({
    template,
    opening,
    firstQuestion,
    targetWord: firstTarget.word,
    model: usedModel,
    fallbackUsed,
  });
}

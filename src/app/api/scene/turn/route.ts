import { NextResponse } from "next/server";
import { findLeakedTargetWords, GEMINI_MODEL } from "@/lib/gemini";
import { SARVAM_MODELS } from "@/lib/sarvam";
import { generateSceneJsonWithFallback } from "@/lib/sceneLlm";
import { getSceneTemplateById, SCENE_TEMPLATES } from "@/lib/scenes";
import { TURN_SYSTEM_PROMPT } from "@/lib/turnPrompt";
import { matchTargetWordInTranscript } from "@/lib/wordMatch";
import { isNoAnswerTranscript } from "@/lib/words";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type TurnVerdict =
  | "landed"
  | "wrong_use"
  | "no_word"
  | "not_an_answer"
  | "gibberish";

const VALID_VERDICTS = new Set<TurnVerdict>([
  "landed",
  "wrong_use",
  "no_word",
  "not_an_answer",
  "gibberish",
]);

interface Exchange {
  speaker: "character" | "player";
  text: string;
}

interface TurnModelResponse {
  verdict?: string;
  reaction?: string;
  nextQuestion?: string;
}

function normalizeForRepeatCheck(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isRepeatedLine(candidate: string, recentLines: string[]): boolean {
  const norm = normalizeForRepeatCheck(candidate);
  if (!norm) return true;
  return recentLines.some((line) => {
    const prev = normalizeForRepeatCheck(line);
    return prev === norm || (prev.length > 20 && norm.includes(prev));
  });
}

function neutralFallbackReaction(verdict: TurnVerdict, character: string): string {
  if (verdict === "landed") return "Fair enough — now we are getting somewhere.";
  if (verdict === "not_an_answer") {
    return "That is a word, not an answer. I asked you a straight question.";
  }
  if (verdict === "wrong_use") {
    return "Wait — that does not sound like what you think it means.";
  }
  if (verdict === "gibberish") {
    return `${character} blinks and leans closer. I did not catch any of that.`;
  }
  return "You danced right around what I wanted to hear.";
}

function neutralFallbackQuestion(
  verdict: TurnVerdict,
  templateTitle: string,
  recentLines: string[]
): string {
  const pool =
    verdict === "landed"
      ? [
          "So what happens next if we actually go through with this?",
          "Before we wrap up, what is the single thing you care about most here?",
          "Tell me plainly — are you in, or are you still hesitating?",
          "And how would you handle this if tomorrow were even worse?",
        ]
      : [
          "Give me a real answer this time — where do you actually stand?",
          "I do not have all day; what is your honest call right now?",
          "Let us try again. What would you actually say to me face to face?",
          `In a real ${templateTitle.toLowerCase()}, how would you respond to that?`,
        ];

  for (const line of pool) {
    if (!isRepeatedLine(line, recentLines)) return line;
  }
  return "Tell me straight — what are you actually going to do about it?";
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

  const rawWords = Array.isArray(record.sixWords) ? record.sixWords : [];
  const sixWords = rawWords
    .filter((w): w is Record<string, unknown> => Boolean(w) && typeof w === "object")
    .map((w) => ({
      word: typeof w.word === "string" ? w.word.trim() : "",
      definition: typeof w.definition === "string" ? w.definition.trim() : "",
    }))
    .filter((w) => w.word.length > 0)
    .slice(0, 8);

  const landedWords = Array.isArray(record.landedWords)
    ? record.landedWords.filter((w): w is string => typeof w === "string")
    : [];
  const currentTarget =
    typeof record.currentTarget === "string" ? record.currentTarget.trim() : "";
  const nextTargetHint =
    typeof record.nextTarget === "string" ? record.nextTarget.trim() : "";
  const lastQuestion =
    typeof record.lastQuestion === "string" ? record.lastQuestion.trim() : "";
  const lastThreeLines = Array.isArray(record.lastThreeLines)
    ? record.lastThreeLines
        .filter((l): l is string => typeof l === "string" && l.trim().length > 0)
        .slice(-3)
    : [];
  const lastFourExchanges: Exchange[] = Array.isArray(record.lastFourExchanges)
    ? record.lastFourExchanges
        .filter(
          (e): e is Exchange =>
            Boolean(e) &&
            typeof e === "object" &&
            ((e as Exchange).speaker === "character" ||
              (e as Exchange).speaker === "player") &&
            typeof (e as Exchange).text === "string"
        )
        .slice(-4)
    : [];
  const transcript =
    typeof record.transcript === "string" ? record.transcript.trim() : "";
  const stalledTurns =
    typeof record.stalledTurns === "number" && Number.isFinite(record.stalledTurns)
      ? Math.max(0, Math.floor(record.stalledTurns))
      : 0;

  if (!currentTarget || sixWords.length === 0) {
    return NextResponse.json(
      { error: "missing_context", message: "Missing target word or word list." },
      { status: 400 }
    );
  }

  const allWordStrings = sixWords.map((w) => w.word);
  const currentDef =
    sixWords.find((w) => w.word.toLowerCase() === currentTarget.toLowerCase())
      ?.definition ?? "";
  const remainingWords = allWordStrings.filter(
    (w) => !landedWords.some((lw) => lw.toLowerCase() === w.toLowerCase())
  );

  const exchangeText =
    lastFourExchanges.length > 0
      ? lastFourExchanges
          .map((e) =>
            e.speaker === "character"
              ? `${template.character}: ${e.text}`
              : `Player: ${e.text}`
          )
          .join("\n")
      : "(opening turn)";

  const recentLinesText =
    lastThreeLines.length > 0
      ? lastThreeLines.map((l, idx) => `${idx + 1}. ${l}`).join("\n")
      : "(none yet)";

  const { wordPresent, matchedToken } = matchTargetWordInTranscript(
    transcript,
    currentTarget
  );
  const noAnswer = isNoAnswerTranscript(transcript);

  const baseUserPrompt = [
    `Scene: ${template.title} — ${template.setting}`,
    `Character: ${template.character}, ${template.role}`,
    `What ${template.character} wants: ${template.wants}`,
    `Tone: ${template.tone}`,
    `Stalled turns so far: ${stalledTurns}${stalledTurns >= 2 ? " (push HARDER to close the deal / get a straight answer)" : ""}`,
    "",
    `All ${sixWords.length} vocabulary words (FORBIDDEN for ${template.character} to ever say in ANY form):`,
    sixWords.map((w) => `- ${w.word}: ${w.definition}`).join("\n"),
    "",
    `Already landed (do not reuse as targets): ${landedWords.length ? landedWords.join(", ") : "none yet"}`,
    `Remaining unlanded words: ${remainingWords.join(", ")}`,
    `Current target word being judged RIGHT NOW: ${currentTarget} (${currentDef})`,
    `Deterministic stem check — wordPresent: ${wordPresent ? `TRUE (matched "${matchedToken}")` : "FALSE"}`,
    nextTargetHint && nextTargetHint !== currentTarget
      ? `If verdict is "landed", frame nextQuestion naturally around a moment inviting: ${nextTargetHint} (without saying it!)`
      : `If verdict is "landed" and no words remain, ask a short wrap-up line still avoiding all ${sixWords.length} forbidden words.`,
    "",
    `Last 4 exchanges:\n${exchangeText}`,
    "",
    `${template.character}'s last question: ${lastQuestion}`,
    "",
    `Last 3 lines ${template.character} already spoke (do NOT repeat):\n${recentLinesText}`,
    "",
    `Player's latest spoken reply: ${transcript || "(silence / nothing heard)"}`,
  ].join("\n");

  let verdict: TurnVerdict = !wordPresent
    ? noAnswer
      ? "gibberish"
      : "no_word"
    : "wrong_use";
  let reaction = "";
  let nextQuestion = "";
  let regenerated = false;
  let usedModel: string = SARVAM_MODELS.sceneChat;
  let fallbackUsed = false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await generateSceneJsonWithFallback<TurnModelResponse>({
      systemPrompt: TURN_SYSTEM_PROMPT,
      userPrompt:
        attempt === 0
          ? baseUserPrompt
          : `${baseUserPrompt}\n\nWARNING: Your previous draft leaked a forbidden word, repeated an earlier line, or disagreed with wordPresent=${wordPresent}. ${wordPresent ? `Since wordPresent is TRUE (matched "${matchedToken}"), you MUST judge meaning-in-context and return "landed", "not_an_answer", or "wrong_use" — never "no_word" or "gibberish".` : `Since wordPresent is FALSE, return "no_word" or "gibberish".`} Rewrite reaction and nextQuestion strictly without ANY of these words (${allWordStrings.join(", ")}) and without repeating any of the last 3 lines.`,
      temperature: attempt === 0 ? 0.3 : 0.25,
      maxTokens: 320,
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

    const rawVerdict =
      typeof res.data.verdict === "string"
        ? (res.data.verdict.trim().toLowerCase() as TurnVerdict)
        : wordPresent
          ? "not_an_answer"
          : noAnswer
            ? "gibberish"
            : "no_word";

    const candidateVerdict = VALID_VERDICTS.has(rawVerdict)
      ? rawVerdict
      : wordPresent
        ? "not_an_answer"
        : noAnswer
          ? "gibberish"
          : "no_word";

    // Deterministic enforcement of wordPresent:
    // - If wordPresent is FALSE, never allow landed / wrong_use / not_an_answer.
    // - If wordPresent is TRUE, model disagreed with deterministic stem check -> regenerate once via fallback.
    let verdictMismatch = false;
    if (!wordPresent) {
      verdict = noAnswer || candidateVerdict === "gibberish" ? "gibberish" : "no_word";
    } else if (candidateVerdict === "no_word" || candidateVerdict === "gibberish") {
      verdict = "not_an_answer";
      verdictMismatch = true;
    } else {
      verdict = candidateVerdict;
    }

    const candReaction =
      typeof res.data.reaction === "string"
        ? res.data.reaction.trim().slice(0, 220)
        : "";
    const candQuestion =
      typeof res.data.nextQuestion === "string"
        ? res.data.nextQuestion.trim().slice(0, 240)
        : "";

    const leaked = findLeakedTargetWords(
      `${candReaction} ${candQuestion}`,
      allWordStrings
    );
    const repeated =
      candQuestion.length > 0 && isRepeatedLine(candQuestion, lastThreeLines);

    if (
      candReaction &&
      candQuestion &&
      leaked.length === 0 &&
      !repeated &&
      !verdictMismatch
    ) {
      reaction = candReaction;
      nextQuestion = candQuestion;
      break;
    }

    if (attempt === 0) {
      regenerated = true;
    }
  }

  // Neutral word-free fallback if both attempts leak a target word, repeat, or fail.
  if (!reaction) {
    reaction = neutralFallbackReaction(verdict, template.character);
    if (!usedModel.startsWith("fallback")) {
      fallbackUsed = true;
      usedModel = `fallback(${usedModel || GEMINI_MODEL})`;
    }
  }
  if (!nextQuestion) {
    nextQuestion = neutralFallbackQuestion(
      verdict,
      template.title,
      lastThreeLines
    );
    if (!usedModel.startsWith("fallback")) {
      fallbackUsed = true;
      usedModel = `fallback(${usedModel || GEMINI_MODEL})`;
    }
  }

  return NextResponse.json({
    verdict,
    wordPresent,
    matchedToken,
    reaction,
    nextQuestion,
    regenerated,
    model: usedModel,
    fallbackUsed,
  });
}

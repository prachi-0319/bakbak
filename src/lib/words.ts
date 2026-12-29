import rawWords from "@/data/words.json";

export interface WordEntry {
  id: string;
  word: string;
  devanagari: string;
  definition: string;
  example: string;
}

export interface WordProgress {
  attempts: number;
  correctCount: number;
  closeCount?: number;
  lastSeen: number;
}

export type ProgressMap = Record<string, WordProgress>;

export type WordBucket = "solid" | "shaky" | "never";

export const WORDS: ReadonlyArray<WordEntry> = rawWords as WordEntry[];

const STORAGE_KEY = "bakbak_progress_v1";
const GUIDE_KEY = "bakbak_show_guide_v1";

const FILLER_ONLY_REGEX = /^(?:um+|uh+|uhm+|hm+|er+|ah+|eh+|oh+|mm+|hmm+|shh+|well|like|so|okay|ok)+$/i;

const NO_ANSWER_PHRASES = new Set([
  "i dont know",
  "i do not know",
  "dont know",
  "idk",
  "dunno",
  "no idea",
  "i have no idea",
  "not sure",
  "im not sure",
  "i am not sure",
  "pass",
  "skip",
  "next",
  "wait",
  "hold on",
  "one second",
  "one moment",
  "sorry",
  "nothing",
  "blank",
  "i blanked",
  "forgot",
  "i forgot",
  "cant remember",
  "i cant remember",
  "cannot remember",
  "i cannot remember",
  "pata nahi",
  "nahi pata",
  "mujhe nahi pata",
  "repeat",
  "say again",
  "say that again",
  "what",
  "huh",
  "hello",
  "test",
  "testing",
]);

export function normalizeSpeechText(input: string): string {
  return input
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isNoAnswerTranscript(transcript: string): boolean {
  const normalized = normalizeSpeechText(transcript);
  if (!normalized) return true;
  if (NO_ANSWER_PHRASES.has(normalized)) return true;

  const tokens = normalized.split(" ").filter(Boolean);
  if (tokens.length === 0) return true;
  if (tokens.every((token) => FILLER_ONLY_REGEX.test(token))) return true;

  return false;
}

export function classifyWord(progress?: WordProgress): WordBucket {
  if (!progress || progress.attempts === 0) return "never";
  const credit = progress.correctCount + (progress.closeCount ?? 0) * 0.5;
  if (credit >= 2 && credit / progress.attempts >= 0.7) {
    return "solid";
  }
  return "shaky";
}

export function loadProgress(): ProgressMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as ProgressMap;
  } catch {
    return {};
  }
}

export function saveProgress(progress: ProgressMap): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(progress));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

export function recordWordAttempt(
  wordId: string,
  verdict: "correct" | "close" | "wrong"
): ProgressMap {
  const current = loadProgress();
  const prev = current[wordId] ?? {
    attempts: 0,
    correctCount: 0,
    closeCount: 0,
    lastSeen: 0,
  };
  const next: ProgressMap = {
    ...current,
    [wordId]: {
      attempts: prev.attempts + 1,
      correctCount: prev.correctCount + (verdict === "correct" ? 1 : 0),
      closeCount: (prev.closeCount ?? 0) + (verdict === "close" ? 1 : 0),
      lastSeen: Date.now(),
    },
  };
  saveProgress(next);
  return next;
}

export function loadShowGuidePreference(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(GUIDE_KEY);
    if (raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

export function saveShowGuidePreference(show: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(GUIDE_KEY, show ? "true" : "false");
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function pickSixWords(progress: ProgressMap): WordEntry[] {
  const shaky: WordEntry[] = [];
  const never: WordEntry[] = [];
  const solid: WordEntry[] = [];

  for (const entry of WORDS) {
    const bucket = classifyWord(progress[entry.id]);
    if (bucket === "shaky") shaky.push(entry);
    else if (bucket === "never") never.push(entry);
    else solid.push(entry);
  }

  const ordered = [
    ...shuffle(shaky),
    ...shuffle(never),
    ...shuffle(solid),
  ];

  return ordered.slice(0, 6);
}

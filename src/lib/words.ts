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
  lastSeen: number;
}

export type ProgressMap = Record<string, WordProgress>;

export type WordBucket = "solid" | "shaky" | "never";

export const WORDS: ReadonlyArray<WordEntry> = rawWords as WordEntry[];

const STORAGE_KEY = "bakbak_progress_v1";

export function classifyWord(progress?: WordProgress): WordBucket {
  if (!progress || progress.attempts === 0) return "never";
  if (progress.correctCount >= 2 && progress.correctCount / progress.attempts >= 0.7) {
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
  const prev = current[wordId] ?? { attempts: 0, correctCount: 0, lastSeen: 0 };
  const next: ProgressMap = {
    ...current,
    [wordId]: {
      attempts: prev.attempts + 1,
      correctCount: prev.correctCount + (verdict === "correct" ? 1 : 0),
      lastSeen: Date.now(),
    },
  };
  saveProgress(next);
  return next;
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

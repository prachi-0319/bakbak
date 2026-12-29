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
  missCount?: number;
  lastSeen: number;
}

export type ProgressMap = Record<string, WordProgress>;

export type WordBucket = "solid" | "shaky" | "never";

export const WORDS: ReadonlyArray<WordEntry> = rawWords as WordEntry[];

export const MIN_WORD_COUNT = 2;
export const MAX_WORD_COUNT = 8;
export const DEFAULT_WORD_COUNT = 6;

export const LEGACY_STORAGE_KEY = "bakbak_progress_v1";
export const STORAGE_KEY = "bakbak_progress_v2";
const GUIDE_KEY = "bakbak_show_guide_v1";
const WORD_COUNT_KEY = "bakbak_word_count_v1";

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

export function normalizeProgressEntry(raw: Partial<WordProgress>): WordProgress {
  const attempts = Math.max(0, Number(raw.attempts) || 0);
  const correctCount = Math.max(0, Number(raw.correctCount) || 0);
  const closeCount = Math.max(0, Number(raw.closeCount) || 0);
  const inferredMisses = Math.max(0, attempts - correctCount - closeCount);
  const missCount =
    typeof raw.missCount === "number" && Number.isFinite(raw.missCount)
      ? Math.max(0, raw.missCount)
      : inferredMisses;
  const lastSeen = Math.max(0, Number(raw.lastSeen) || 0);
  return { attempts, correctCount, closeCount, missCount, lastSeen };
}

export function migrateProgressMap(raw: unknown): ProgressMap {
  if (!raw || typeof raw !== "object") return {};
  const out: ProgressMap = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (entry && typeof entry === "object") {
      out[id] = normalizeProgressEntry(entry as Partial<WordProgress>);
    }
  }
  return out;
}

export function loadProgress(): ProgressMap {
  if (typeof window === "undefined") return {};
  try {
    const rawV2 = window.localStorage.getItem(STORAGE_KEY);
    if (rawV2) {
      return migrateProgressMap(JSON.parse(rawV2) as unknown);
    }

    // One-time migration from bakbak_progress_v1 without wiping the legacy key.
    const rawV1 = window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (rawV1) {
      const migrated = migrateProgressMap(JSON.parse(rawV1) as unknown);
      saveProgress(migrated);
      return migrated;
    }

    return {};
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
    missCount: 0,
    lastSeen: 0,
  };
  const next: ProgressMap = {
    ...current,
    [wordId]: {
      attempts: prev.attempts + 1,
      correctCount: prev.correctCount + (verdict === "correct" ? 1 : 0),
      closeCount: (prev.closeCount ?? 0) + (verdict === "close" ? 1 : 0),
      missCount: (prev.missCount ?? 0) + (verdict === "wrong" ? 1 : 0),
      lastSeen: Date.now(),
    },
  };
  saveProgress(next);
  return next;
}

export function recordSceneWordOutcome(
  wordId: string,
  outcome: "landed" | "missed"
): ProgressMap {
  const current = loadProgress();
  const prev = current[wordId] ?? {
    attempts: 0,
    correctCount: 0,
    closeCount: 0,
    missCount: 0,
    lastSeen: 0,
  };
  const next: ProgressMap = {
    ...current,
    [wordId]: {
      attempts: prev.attempts + 1,
      correctCount: prev.correctCount + (outcome === "landed" ? 1 : 0),
      closeCount: prev.closeCount ?? 0,
      missCount: (prev.missCount ?? 0) + (outcome === "missed" ? 1 : 0),
      lastSeen: Date.now(),
    },
  };
  saveProgress(next);
  return next;
}

export function getMissCount(progress?: WordProgress): number {
  if (!progress) return 0;
  if (typeof progress.missCount === "number" && Number.isFinite(progress.missCount)) {
    return progress.missCount;
  }
  return Math.max(0, progress.attempts - progress.correctCount - (progress.closeCount ?? 0));
}

export function formatLastSeen(timestamp?: number): string {
  if (!timestamp || timestamp <= 0) return "Never";
  try {
    return new Date(timestamp).toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
    });
  } catch {
    return "Seen";
  }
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

export function clampWordCount(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WORD_COUNT;
  return Math.max(MIN_WORD_COUNT, Math.min(MAX_WORD_COUNT, Math.round(value)));
}

export function loadWordCountPreference(): number {
  if (typeof window === "undefined") return DEFAULT_WORD_COUNT;
  try {
    const raw = window.localStorage.getItem(WORD_COUNT_KEY);
    if (!raw) return DEFAULT_WORD_COUNT;
    return clampWordCount(Number(raw));
  } catch {
    return DEFAULT_WORD_COUNT;
  }
}

export function saveWordCountPreference(count: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WORD_COUNT_KEY, String(clampWordCount(count)));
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

export function pickWords(progress: ProgressMap, count: number): WordEntry[] {
  const safeCount = clampWordCount(count);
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

  return ordered.slice(0, safeCount);
}

export function pickSixWords(progress: ProgressMap): WordEntry[] {
  return pickWords(progress, 6);
}

/** Deterministic selection of the shakiest words (most misses, lowest credit ratio first). */
export function pickShakiestWords(progress: ProgressMap, count: number): WordEntry[] {
  const safeCount = clampWordCount(count);
  const shaky: WordEntry[] = [];
  const never: WordEntry[] = [];
  const solid: WordEntry[] = [];

  for (const entry of WORDS) {
    const bucket = classifyWord(progress[entry.id]);
    if (bucket === "shaky") shaky.push(entry);
    else if (bucket === "never") never.push(entry);
    else solid.push(entry);
  }

  shaky.sort((a, b) => {
    const pa = progress[a.id];
    const pb = progress[b.id];
    const missDiff = getMissCount(pb) - getMissCount(pa);
    if (missDiff !== 0) return missDiff;
    const ratioA = pa && pa.attempts > 0 ? pa.correctCount / pa.attempts : 0;
    const ratioB = pb && pb.attempts > 0 ? pb.correctCount / pb.attempts : 0;
    if (ratioA !== ratioB) return ratioA - ratioB;
    return (pb?.lastSeen ?? 0) - (pa?.lastSeen ?? 0);
  });

  return [...shaky, ...shuffle(never), ...shuffle(solid)].slice(0, safeCount);
}

export function pickShakiestSixWords(progress: ProgressMap): WordEntry[] {
  return pickShakiestWords(progress, 6);
}

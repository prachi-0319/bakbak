import rawScenes from "@/data/scenes.json";
import type { WordEntry } from "@/lib/words";

export interface SceneTemplate {
  id: string;
  title: string;
  setting: string;
  character: string;
  role: string;
  speaker: string;
  wants: string;
  stake?: string;
  tone: string;
  wordSlots: string[];
}

export interface SceneTurn {
  turn: number;
  line: string;
  targetWord: string;
  coverLine: string;
}

export interface GeneratedScene {
  template: SceneTemplate;
  opening: string;
  turns: SceneTurn[];
}

export interface SceneWordResult {
  word: string;
  used: boolean;
  missed: boolean;
  mispronounced: boolean;
  stalledMs: number;
}

export const SCENE_TEMPLATES: ReadonlyArray<SceneTemplate> =
  rawScenes as SceneTemplate[];

const LAST_SCENE_KEY = "bakbak_last_scene_v1";

export function getSceneTemplateById(id: string): SceneTemplate | null {
  return SCENE_TEMPLATES.find((t) => t.id === id) ?? null;
}

export function getSceneBackdropPath(templateId: string): string {
  if (templateId === "market") return "/scenes/market.jpg";
  if (templateId === "job-interview") return "/scenes/interview.jpg";
  if (templateId === "landlord") return "/scenes/landlord.jpg";
  if (templateId === "doctor") return "/scenes/clinic.jpg";
  if (templateId === "phone-call") return "/scenes/phone.jpg";
  return "/scenes/interview.jpg";
}

export function computeStakeLine(
  templateId: string,
  landedCount: number,
  totalWords: number,
  lost = false
): string {
  const safeTotal = Math.max(totalWords, 1);
  const ratio = Math.min(1, Math.max(0, landedCount / safeTotal));

  if (templateId === "market") {
    const price = Math.round((3200 - ratio * (3200 - 1400)) / 100) * 100;
    const formatted = price.toLocaleString("en-IN");
    return lost
      ? `Lamp price: ₹${formatted} · no deal`
      : `Lamp price: ₹${formatted}`;
  }

  if (templateId === "job-interview") {
    if (lost) return "Meera's verdict: Pass";
    if (landedCount >= safeTotal) return "Meera's verdict: Offer";
    if (landedCount >= Math.ceil(safeTotal * 0.65)) return "Meera's verdict: Strong yes";
    if (landedCount >= Math.ceil(safeTotal * 0.3)) return "Meera's verdict: Considering";
    return "Meera's verdict: Skeptical";
  }

  if (templateId === "landlord") {
    if (lost) return "Repair status: Walked away";
    if (landedCount >= Math.max(safeTotal - 1, 1)) return "Repair status: Signed";
    if (landedCount >= Math.ceil(safeTotal * 0.3)) return "Repair status: Plumber Friday";
    return "Repair status: Stalling";
  }

  if (templateId === "doctor") {
    if (lost) return "Plan status: Unresolved";
    if (landedCount >= Math.max(safeTotal - 1, 1)) return "Plan status: Clear plan";
    if (landedCount >= Math.ceil(safeTotal * 0.3)) return "Plan status: Root cause found";
    return "Plan status: Unclear";
  }

  if (templateId === "phone-call") {
    if (lost) return "Refund status: Ticket closed";
    if (landedCount >= Math.max(safeTotal - 1, 1)) return "Refund status: Full refund";
    if (landedCount >= Math.ceil(safeTotal * 0.3)) return "Refund status: Partial credit";
    return "Refund status: Voucher only";
  }

  return `${landedCount} of ${safeTotal} landed`;
}

export type SceneRank = "S" | "A" | "B" | "C";

export function computeSceneRank(
  landedCount: number,
  totalWords: number,
  standing: number,
  lost: boolean
): SceneRank {
  if (lost || standing <= 0) return "C";
  const safeTotal = Math.max(totalWords, 1);
  if (landedCount >= safeTotal && standing >= 80) return "S";
  if (landedCount >= Math.max(safeTotal - 1, 1)) return "A";
  if (landedCount >= Math.ceil(safeTotal * 0.5)) return "B";
  return "C";
}

export function computeSceneOutcomeLine(
  templateId: string,
  landedCount: number,
  totalWords: number,
  lost: boolean
): string {
  const safeTotal = Math.max(totalWords, 1);
  const fullWin = !lost && landedCount >= safeTotal;
  const strongWin = !lost && landedCount >= Math.max(safeTotal - 1, 1);
  const partialWin = !lost && landedCount / safeTotal >= 0.35;

  if (lost) return "Thanks for your time.";

  if (templateId === "market") {
    const price = Math.round((3200 - Math.min(1, landedCount / safeTotal) * 1800) / 100) * 100;
    return strongWin
      ? `You walked out with the lamp for ₹${price.toLocaleString("en-IN")}.`
      : `Price stalled at ₹${price.toLocaleString("en-IN")}.`;
  }
  if (templateId === "job-interview") {
    return fullWin
      ? "Meera made the offer."
      : strongWin
        ? "Strong yes from Meera."
        : "Meera is still deciding.";
  }
  if (templateId === "landlord") {
    return strongWin
      ? "Kavya signed the repair slip."
      : partialWin
        ? "Plumber pencilled in for Friday."
        : "Kavya walked back upstairs.";
  }
  if (templateId === "doctor") {
    return strongWin
      ? "Clear recovery plan in hand."
      : partialWin
        ? "Dr. Roopa narrowed the cause."
        : "Still unclear — follow up next week.";
  }
  if (templateId === "phone-call") {
    return strongWin
      ? "Full refund approved."
      : partialWin
        ? "Partial credit offered."
        : "Voucher only — ticket stayed open.";
  }
  return fullWin ? "You held the room." : "Scene complete.";
}

export function pickNextTemplate(): SceneTemplate {
  if (typeof window === "undefined") return SCENE_TEMPLATES[0];
  try {
    const lastId = window.localStorage.getItem(LAST_SCENE_KEY);
    if (!lastId) {
      return SCENE_TEMPLATES[0];
    }
    const lastIndex = SCENE_TEMPLATES.findIndex((t) => t.id === lastId);
    const nextIndex =
      lastIndex === -1 ? 0 : (lastIndex + 1) % SCENE_TEMPLATES.length;
    return SCENE_TEMPLATES[nextIndex];
  } catch {
    return SCENE_TEMPLATES[0];
  }
}

export function markTemplateUsed(id: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_SCENE_KEY, id);
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

export function buildTurnWordPlan(words: WordEntry[]): string[] {
  const unique = words.map((w) => w.word.toLowerCase());
  while (unique.length < 6) {
    unique.push(unique[unique.length % Math.max(unique.length, 1)] ?? "candid");
  }
  const firstSix = unique.slice(0, 6);
  // 8 turns: all 6 unique words once, then revisit 2 words for the closing turns.
  return [...firstSix, firstSix[0], firstSix[3]];
}

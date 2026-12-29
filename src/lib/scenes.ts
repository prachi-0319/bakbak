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

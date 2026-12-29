import { NextResponse } from "next/server";
import { GEMINI_MODEL, isGeminiKeyConfigured } from "@/lib/gemini";
import { isSarvamKeyConfigured, SARVAM_MODELS } from "@/lib/sarvam";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    configured: isSarvamKeyConfigured(),
    geminiConfigured: isGeminiKeyConfigured(),
    models: {
      ...SARVAM_MODELS,
      sceneFallback: GEMINI_MODEL,
    },
  });
}

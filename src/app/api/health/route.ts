import { NextResponse } from "next/server";
import { isSarvamKeyConfigured, SARVAM_MODELS } from "@/lib/sarvam";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    configured: isSarvamKeyConfigured(),
    models: SARVAM_MODELS,
  });
}

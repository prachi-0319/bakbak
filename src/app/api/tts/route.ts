import { NextResponse } from "next/server";
import {
  extractSarvamError,
  getSarvamApiKey,
  SARVAM_BASE_URL,
  SARVAM_MODELS,
} from "@/lib/sarvam";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_SPEAKER = "simran_en_customer";
const MAX_TEXT_LENGTH = 500;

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
  const text = typeof record.text === "string" ? record.text.trim() : "";
  const languageCode =
    typeof record.language_code === "string" && record.language_code.trim()
      ? record.language_code.trim()
      : "en-IN";
  const speaker =
    typeof record.speaker === "string" && record.speaker.trim()
      ? record.speaker.trim()
      : DEFAULT_SPEAKER;

  if (!text) {
    return NextResponse.json(
      { error: "missing_text", message: "No text provided for speech synthesis." },
      { status: 400 }
    );
  }

  if (text.length > MAX_TEXT_LENGTH) {
    return NextResponse.json(
      { error: "text_too_long", message: "Text exceeds maximum length." },
      { status: 400 }
    );
  }

  let sarvamResponse: Response;
  try {
    sarvamResponse = await fetch(`${SARVAM_BASE_URL}/text-to-speech`, {
      method: "POST",
      headers: {
        "api-subscription-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        language_code: languageCode,
        model: SARVAM_MODELS.tts,
        speaker,
        output_audio_codec: "mp3",
      }),
    });
  } catch {
    return NextResponse.json(
      { error: "network_error", message: "Could not reach api.sarvam.ai." },
      { status: 502 }
    );
  }

  const parsed = (await sarvamResponse.json().catch(() => null)) as
    | Record<string, unknown>
    | null;

  if (!sarvamResponse.ok) {
    const err = extractSarvamError(
      parsed,
      `Sarvam TTS failed with status ${sarvamResponse.status}.`
    );
    return NextResponse.json(
      {
        error: err.code ?? "sarvam_tts_error",
        message: err.message,
        requestId: err.requestId,
      },
      { status: sarvamResponse.status }
    );
  }

  const audios = Array.isArray(parsed?.audios) ? parsed.audios : [];
  const base64Audio = typeof audios[0] === "string" ? audios[0] : "";

  if (!base64Audio) {
    return NextResponse.json(
      { error: "empty_audio", message: "Sarvam TTS returned no audio data." },
      { status: 502 }
    );
  }

  const audioBuffer = Buffer.from(base64Audio, "base64");

  return new NextResponse(audioBuffer, {
    status: 200,
    headers: {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(audioBuffer.byteLength),
      "Cache-Control": "no-store",
      "X-Sarvam-Model": SARVAM_MODELS.tts,
    },
  });
}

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

  const pace =
    typeof record.pace === "number" &&
    Number.isFinite(record.pace) &&
    record.pace >= 0.5 &&
    record.pace <= 2.0
      ? record.pace
      : undefined;
  const pitch =
    typeof record.pitch === "number" &&
    Number.isFinite(record.pitch) &&
    record.pitch >= -0.5 &&
    record.pitch <= 0.5
      ? record.pitch
      : undefined;
  const loudness =
    typeof record.loudness === "number" &&
    Number.isFinite(record.loudness) &&
    record.loudness >= 0.1 &&
    record.loudness <= 2.0
      ? record.loudness
      : undefined;

  const ttsBody: Record<string, unknown> = {
    text,
    language_code: languageCode,
    model: SARVAM_MODELS.tts,
    speaker,
    output_audio_codec: "mp3",
  };
  if (pace !== undefined) ttsBody.pace = pace;
  if (pitch !== undefined) ttsBody.pitch = pitch;
  if (loudness !== undefined) ttsBody.loudness = loudness;

  let sarvamResponse: Response;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  try {
    sarvamResponse = await fetch(`${SARVAM_BASE_URL}/text-to-speech`, {
      method: "POST",
      headers: {
        "api-subscription-key": apiKey,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify(ttsBody),
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return NextResponse.json(
      {
        error: isAbort ? "timeout" : "network_error",
        message: isAbort
          ? "Speech synthesis timed out."
          : "Could not reach api.sarvam.ai.",
      },
      { status: isAbort ? 504 : 502 }
    );
  } finally {
    clearTimeout(timeoutId);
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

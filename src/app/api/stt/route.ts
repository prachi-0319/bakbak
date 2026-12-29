import { NextResponse } from "next/server";
import {
  extractSarvamError,
  getSarvamApiKey,
  SARVAM_BASE_URL,
  SARVAM_MODELS,
} from "@/lib/sarvam";
import { extensionForMime, stripMimeParams } from "@/lib/audio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB safety cap (Sarvam REST limit is 30s)

const ALLOWED_MIME_TYPES = new Set([
  "audio/webm",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/opus",
  "audio/wav",
  "audio/wave",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3",
  "audio/aac",
  "audio/flac",
  "video/webm",
  "video/mp4",
]);

function normalizeAudioMime(rawMime: string, filename: string): string {
  const clean = stripMimeParams(rawMime);
  if (clean === "video/webm") return "audio/webm";
  if (clean === "video/mp4") return "audio/mp4";
  if (clean && ALLOWED_MIME_TYPES.has(clean)) return clean;

  const lowerName = filename.toLowerCase();
  if (lowerName.endsWith(".mp4") || lowerName.endsWith(".m4a")) return "audio/mp4";
  if (lowerName.endsWith(".ogg") || lowerName.endsWith(".opus")) return "audio/ogg";
  if (lowerName.endsWith(".wav")) return "audio/wav";
  if (lowerName.endsWith(".mp3")) return "audio/mpeg";
  if (lowerName.endsWith(".aac")) return "audio/aac";
  return "audio/webm";
}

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

  let incomingForm: FormData;
  try {
    incomingForm = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "invalid_form_data", message: "Expected multipart form data." },
      { status: 400 }
    );
  }

  const audioEntry = incomingForm.get("file");
  if (!(audioEntry instanceof File)) {
    return NextResponse.json(
      { error: "missing_file", message: "No audio file received." },
      { status: 400 }
    );
  }

  if (audioEntry.size === 0) {
    return NextResponse.json(
      { error: "empty_file", message: "Audio recording was empty." },
      { status: 400 }
    );
  }

  if (audioEntry.size > MAX_AUDIO_BYTES) {
    return NextResponse.json(
      {
        error: "file_too_large",
        message: "Audio file is too large. Keep recordings under 30 seconds.",
      },
      { status: 413 }
    );
  }

  const buffer = await audioEntry.arrayBuffer();
  const cleanMime = normalizeAudioMime(audioEntry.type, audioEntry.name);
  const ext = extensionForMime(cleanMime);
  const filename = `recording.${ext}`;

  const sarvamForm = new FormData();
  sarvamForm.append("file", new Blob([buffer], { type: cleanMime }), filename);
  sarvamForm.append("model", SARVAM_MODELS.stt);
  sarvamForm.append("mode", "transcribe");

  const requestedLang = incomingForm.get("language_code");
  const safeLang =
    typeof requestedLang === "string" &&
    /^(unknown|[a-z]{2,3}-IN)$/i.test(requestedLang.trim())
      ? requestedLang.trim()
      : "unknown";
  sarvamForm.append("language_code", safeLang);

  let sarvamResponse: Response;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 20000);
  try {
    sarvamResponse = await fetch(`${SARVAM_BASE_URL}/speech-to-text`, {
      method: "POST",
      headers: {
        "api-subscription-key": apiKey,
      },
      signal: controller.signal,
      body: sarvamForm,
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return NextResponse.json(
      {
        error: isAbort ? "timeout" : "network_error",
        message: isAbort
          ? "Transcription timed out. Please try again."
          : "Could not reach api.sarvam.ai.",
      },
      { status: isAbort ? 504 : 502 }
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const rawText = await sarvamResponse.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  if (!sarvamResponse.ok) {
    const err = extractSarvamError(
      parsed,
      `Sarvam STT failed with status ${sarvamResponse.status}.`
    );
    return NextResponse.json(
      {
        error: err.code ?? "sarvam_error",
        message: err.message,
        requestId: err.requestId,
        format: cleanMime,
        bytes: audioEntry.size,
      },
      { status: sarvamResponse.status }
    );
  }

  return NextResponse.json({
    transcript: typeof parsed?.transcript === "string" ? parsed.transcript : "",
    languageCode:
      typeof parsed?.language_code === "string" ? parsed.language_code : null,
    languageProbability:
      typeof parsed?.language_probability === "number"
        ? parsed.language_probability
        : null,
    requestId: typeof parsed?.request_id === "string" ? parsed.request_id : null,
    model: SARVAM_MODELS.stt,
    format: cleanMime,
    filename,
    bytes: audioEntry.size,
  });
}

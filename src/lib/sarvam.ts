export const SARVAM_BASE_URL = "https://api.sarvam.ai";

export const SARVAM_MODELS = {
  stt: "saaras:v4",
  tts: "bulbul:v4-flash",
  chat: "sarvam-105b",
  sceneChat: "sarvam-105b-conversations",
} as const;

export function getSarvamApiKey(): string | null {
  const raw = process.env.SARVAM_API_KEY?.trim();
  if (!raw || raw === "your_sarvam_api_key_here") {
    return null;
  }
  return raw;
}

export function isSarvamKeyConfigured(): boolean {
  return getSarvamApiKey() !== null;
}

export function extractSarvamError(payload: unknown, fallback: string): {
  message: string;
  code?: string;
  requestId?: string;
} {
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    const err = record.error;
    if (err && typeof err === "object") {
      const errObj = err as Record<string, unknown>;
      return {
        message:
          typeof errObj.message === "string" && errObj.message.trim()
            ? errObj.message
            : fallback,
        code: typeof errObj.code === "string" ? errObj.code : undefined,
        requestId:
          typeof errObj.request_id === "string" ? errObj.request_id : undefined,
      };
    }
    if (typeof record.message === "string" && record.message.trim()) {
      return { message: record.message };
    }
  }
  return { message: fallback };
}

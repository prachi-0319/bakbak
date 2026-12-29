export interface RecordingFormat {
  recorderMimeType: string;
  cleanMimeType: string;
  extension: string;
}

const MIME_CANDIDATES: ReadonlyArray<string> = [
  "audio/webm;codecs=opus",
  "audio/mp4",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
];

export function stripMimeParams(raw: string): string {
  return raw.split(";")[0]?.trim().toLowerCase() || "";
}

export function extensionForMime(mime: string): string {
  const clean = stripMimeParams(mime);
  if (clean === "audio/mp4" || clean === "audio/m4a" || clean === "audio/x-m4a") {
    return "mp4";
  }
  if (clean === "audio/ogg" || clean === "audio/opus") {
    return "ogg";
  }
  if (clean === "audio/wav" || clean === "audio/wave" || clean === "audio/x-wav") {
    return "wav";
  }
  if (clean === "audio/mpeg" || clean === "audio/mp3") {
    return "mp3";
  }
  if (clean === "audio/aac") {
    return "aac";
  }
  if (clean === "audio/webm") {
    return "webm";
  }
  return "webm";
}

export function selectRecordingFormat(): RecordingFormat | null {
  if (typeof window === "undefined" || typeof MediaRecorder === "undefined") {
    return null;
  }

  for (const candidate of MIME_CANDIDATES) {
    if (
      typeof MediaRecorder.isTypeSupported === "function" &&
      MediaRecorder.isTypeSupported(candidate)
    ) {
      const cleanMimeType = stripMimeParams(candidate);
      return {
        recorderMimeType: candidate,
        cleanMimeType,
        extension: extensionForMime(cleanMimeType),
      };
    }
  }

  return {
    recorderMimeType: "",
    cleanMimeType: "audio/webm",
    extension: "webm",
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatSeconds(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

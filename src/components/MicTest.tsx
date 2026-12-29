"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  extensionForMime,
  formatBytes,
  formatSeconds,
  selectRecordingFormat,
  stripMimeParams,
} from "@/lib/audio";

type MicState =
  | "idle"
  | "requesting"
  | "recording"
  | "transcribing";

interface SttResult {
  transcript: string;
  languageCode: string | null;
  format: string;
  bytes: number;
  model: string;
  requestId: string | null;
}

const MAX_RECORDING_SECONDS = 28; // Stay safely under Sarvam's 30s REST limit.
const MIN_AUDIO_BYTES = 500;

interface MicTestProps {
  apiKeyConfigured: boolean;
}

function describeMicError(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) {
    const name = String((err as { name: unknown }).name);
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "Microphone permission was denied. Allow microphone access in your browser settings, then try again.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No microphone was found on this device.";
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return "The microphone is busy or unavailable. Close other apps using it and try again.";
    }
    if (name === "SecurityError") {
      return "Microphone access requires HTTPS (or localhost).";
    }
    if (name === "AbortError") {
      return "Microphone request was interrupted. Tap again to retry.";
    }
  }
  return "Could not access the microphone. Check browser permissions and try again.";
}

export function MicTest({ apiKeyConfigured }: MicTestProps) {
  const [state, setState] = useState<MicState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [result, setResult] = useState<SttResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyMissing, setKeyMissing] = useState(!apiKeyConfigured);
  const [resultKey, setResultKey] = useState(0);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const autoStopRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const clearTimers = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (autoStopRef.current !== null) {
      window.clearTimeout(autoStopRef.current);
      autoStopRef.current = null;
    }
  }, []);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimers();
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // Ignore teardown errors on unmount.
        }
      }
      stopStream();
    };
  }, [clearTimers, stopStream]);

  const sendRecording = useCallback(async (blob: Blob, rawMime: string) => {
    const cleanMime = stripMimeParams(rawMime || blob.type) || "audio/webm";
    const ext = extensionForMime(cleanMime);
    const filename = `recording.${ext}`;

    if (blob.size < MIN_AUDIO_BYTES) {
      if (mountedRef.current) {
        setError("Recording was too short. Tap, speak a full sentence, then tap to stop.");
        setState("idle");
      }
      return;
    }

    const formData = new FormData();
    formData.append("file", new File([blob], filename, { type: cleanMime }));

    try {
      const response = await fetch("/api/stt", {
        method: "POST",
        body: formData,
      });

      const payload = (await response.json().catch(() => null)) as
        | Record<string, unknown>
        | null;

      if (!mountedRef.current) return;

      if (!response.ok) {
        if (payload?.error === "key_not_set") {
          setKeyMissing(true);
        }
        const message =
          typeof payload?.message === "string"
            ? payload.message
            : `Transcription failed (HTTP ${response.status}).`;
        const detail = `${message} (sent ${cleanMime}, ${formatBytes(blob.size)})`;
        setError(detail);
        setState("idle");
        return;
      }

      const transcript =
        typeof payload?.transcript === "string" ? payload.transcript.trim() : "";

      setResult({
        transcript,
        languageCode:
          typeof payload?.languageCode === "string"
            ? payload.languageCode
            : null,
        format: typeof payload?.format === "string" ? payload.format : cleanMime,
        bytes: typeof payload?.bytes === "number" ? payload.bytes : blob.size,
        model:
          typeof payload?.model === "string" ? payload.model : "saaras:v4",
        requestId:
          typeof payload?.requestId === "string" ? payload.requestId : null,
      });
      setResultKey((k) => k + 1);
      setError(null);
      setState("idle");
    } catch {
      if (mountedRef.current) {
        setError("Network error while sending audio. Check your connection and try again.");
        setState("idle");
      }
    }
  }, []);

  const stopRecording = useCallback(() => {
    clearTimers();
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      setState("transcribing");
      recorder.stop();
    } else {
      stopStream();
      setState("idle");
    }
  }, [clearTimers, stopStream]);

  const startRecording = useCallback(async () => {
    setError(null);

    if (typeof window === "undefined") return;

    if (!window.isSecureContext) {
      setError("Microphone access requires HTTPS (or localhost). Open this page over HTTPS on your phone.");
      return;
    }

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      setError("This browser does not support microphone recording.");
      return;
    }

    const format = selectRecordingFormat();
    if (!format) {
      setError("This browser does not support MediaRecorder audio capture.");
      return;
    }

    setState("requesting");

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      if (mountedRef.current) {
        setError(describeMicError(err));
        setState("idle");
      }
      return;
    }

    if (!mountedRef.current) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      return;
    }

    streamRef.current = stream;
    chunksRef.current = [];

    let recorder: MediaRecorder;
    try {
      recorder = format.recorderMimeType
        ? new MediaRecorder(stream, { mimeType: format.recorderMimeType })
        : new MediaRecorder(stream);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch {
        stopStream();
        setError("Could not initialize audio recorder on this device.");
        setState("idle");
        return;
      }
    }

    const chosenMime = recorder.mimeType || format.recorderMimeType || format.cleanMimeType;
    mediaRecorderRef.current = recorder;

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        chunksRef.current.push(event.data);
      }
    };

    recorder.onerror = () => {
      clearTimers();
      stopStream();
      mediaRecorderRef.current = null;
      if (mountedRef.current) {
        setError("Recording stopped unexpectedly. Please try again.");
        setState("idle");
      }
    };

    recorder.onstop = () => {
      clearTimers();
      const recordedMime = recorder.mimeType || chosenMime || "audio/webm";
      const blob = new Blob(chunksRef.current, { type: recordedMime });
      chunksRef.current = [];
      mediaRecorderRef.current = null;
      stopStream();

      if (mountedRef.current) {
        setState("transcribing");
        void sendRecording(blob, recordedMime);
      }
    };

    try {
      // No timeslice so Safari/iOS writes a single valid container with complete headers.
      recorder.start();
    } catch {
      clearTimers();
      stopStream();
      mediaRecorderRef.current = null;
      setError("Could not start recording. Please try again.");
      setState("idle");
      return;
    }

    setElapsed(0);
    setState("recording");

    const startedAt = Date.now();
    timerRef.current = window.setInterval(() => {
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      setElapsed(secs);
    }, 250);

    autoStopRef.current = window.setTimeout(() => {
      stopRecording();
    }, MAX_RECORDING_SECONDS * 1000);
  }, [clearTimers, sendRecording, stopRecording, stopStream]);

  const handlePress = () => {
    if (keyMissing || state === "requesting" || state === "transcribing") {
      return;
    }
    if (state === "recording") {
      stopRecording();
    } else {
      void startRecording();
    }
  };

  const buttonLabel = keyMissing
    ? "Key not set"
    : state === "requesting"
      ? "Allow mic"
      : state === "recording"
        ? "Tap to stop"
        : state === "transcribing"
          ? "Transcribing"
          : "Tap to speak";

  const statusText = keyMissing
    ? ""
    : state === "requesting"
      ? "Waiting for microphone permission."
      : state === "recording"
        ? `Listening · ${formatSeconds(elapsed)} / 0:${MAX_RECORDING_SECONDS}`
        : state === "transcribing"
          ? "Sending audio to Sarvam saaras:v4."
          : result
            ? "Tap to record again."
            : "Tap once to start, tap again to stop.";

  return (
    <main className="shell">
      <header className="topbar">
        <h1 className="brand">BAKBAK</h1>
        <span className="step-label">Mic check</span>
      </header>

      <section className="stage" aria-live="polite">
        {keyMissing ? (
          <div className="key-notice fade-in" role="alert">
            <strong>Key not set.</strong> Add <code>SARVAM_API_KEY</code> to{" "}
            <code>.env</code> (or Vercel environment variables) and reload to
            enable transcription.
          </div>
        ) : null}

        {error ? (
          <p className="error-text fade-in" role="alert">
            {error}
          </p>
        ) : null}

        {result ? (
          <div key={resultKey} className="transcript-block fade-in">
            {result.transcript ? (
              <p className="transcript-text">{result.transcript}</p>
            ) : (
              <p className="transcript-empty">No speech detected.</p>
            )}
            <p className="meta-line">
              {result.format} · {formatBytes(result.bytes)}
              {result.languageCode ? ` · ${result.languageCode}` : ""} ·{" "}
              {result.model}
            </p>
          </div>
        ) : keyMissing ? null : (
          <p className="prompt-hint fade-in">
            Say a sentence out loud to verify your microphone and Sarvam speech
            to text.
          </p>
        )}
      </section>

      <div className="controls">
        <button
          type="button"
          className="mic-button"
          data-recording={state === "recording"}
          aria-pressed={state === "recording"}
          disabled={keyMissing || state === "requesting" || state === "transcribing"}
          onClick={handlePress}
        >
          {buttonLabel}
        </button>
        <p className="status-line">{statusText}</p>
      </div>
    </main>
  );
}

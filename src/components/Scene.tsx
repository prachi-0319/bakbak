"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  extensionForMime,
  formatSeconds,
  selectRecordingFormat,
  stripMimeParams,
} from "@/lib/audio";
import {
  markTemplateUsed,
  pickNextTemplate,
  type GeneratedScene,
  type SceneTemplate,
  type SceneWordResult,
} from "@/lib/scenes";
import { playLandedSound, playMissSound, unlockSfx } from "@/lib/sfx";
import {
  isNoAnswerTranscript,
  loadShowGuidePreference,
  type WordEntry,
} from "@/lib/words";

type ScenePhase =
  | "loading"
  | "ready"
  | "error"
  | "requesting"
  | "recording"
  | "checking"
  | "playing"
  | "done"
  | "lost";

const MAX_RECORDING_SECONDS = 28;
const MAX_RECORDING_MS = MAX_RECORDING_SECONDS * 1000;
const MIN_AUDIO_BYTES = 500;
const HOLD_THRESHOLD_MS = 350;

const INITIAL_STANDING = 50;
const STANDING_GAIN_HIT = 15;
const STANDING_LOSS_MISS_1 = 15;
const STANDING_LOSS_MISS_2 = 20;

const SILENT_AUDIO_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

interface SceneProps {
  apiKeyConfigured: boolean;
  words: WordEntry[];
  onRestart: () => void;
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
  }
  return "Could not access the microphone. Check browser permissions and try again.";
}

function isStreamLive(stream: MediaStream | null): stream is MediaStream {
  if (!stream) return false;
  const tracks = stream.getAudioTracks();
  return tracks.length > 0 && tracks.some((t) => t.readyState === "live");
}

function computeMood(
  character: string,
  standing: number,
  lastOutcome: "neutral" | "hit" | "miss" | "lost"
): string {
  if (lastOutcome === "lost" || standing <= 0) {
    return `${character} ended the conversation`;
  }
  if (lastOutcome === "hit") {
    return standing >= 75
      ? `${character} is impressed`
      : `${character} is warming up`;
  }
  if (lastOutcome === "miss") {
    return standing <= 25
      ? `${character} is losing patience`
      : `${character} is skeptical`;
  }
  if (standing <= 25) return `${character} is losing patience`;
  if (standing >= 75) return `${character} is impressed`;
  return `${character} is listening`;
}

export function Scene({ apiKeyConfigured, words, onRestart }: SceneProps) {
  const [template, setTemplate] = useState<SceneTemplate | null>(null);
  const [scene, setScene] = useState<GeneratedScene | null>(null);
  const [phase, setPhase] = useState<ScenePhase>("loading");
  const [prepStatus, setPrepStatus] = useState("Writing the scene…");
  const [audioReadyCount, setAudioReadyCount] = useState(0);
  const [turnIndex, setTurnIndex] = useState(0);
  const [missesOnTurn, setMissesOnTurn] = useState(0);
  const [standing, setStanding] = useState(INITIAL_STANDING);
  const [lastOutcome, setLastOutcome] = useState<
    "neutral" | "hit" | "miss" | "lost"
  >("neutral");
  const [turnNote, setTurnNote] = useState<string | null>(null);
  const [lastCoverLine, setLastCoverLine] = useState<string | null>(null);
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [remainingMs, setRemainingMs] = useState(MAX_RECORDING_MS);
  const [error, setError] = useState<string | null>(null);
  const [keyMissing, setKeyMissing] = useState(!apiKeyConfigured);
  const [isPlayingLine, setIsPlayingLine] = useState(false);
  const [turnKey, setTurnKey] = useState(0);
  const [showGuide, setShowGuide] = useState(true);
  const [results, setResults] = useState<Record<string, SceneWordResult>>({});

  const audioMapRef = useRef<Map<number, string>>(new Map());
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUnlockedRef = useRef(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const streamPromiseRef = useRef<Promise<MediaStream | null> | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const autoStopRef = useRef<number | null>(null);
  const timedOutRef = useRef(false);
  const mountedRef = useRef(true);
  const pointerDownRef = useRef(false);
  const pressStartedAtRef = useRef(0);
  const recordStartedAtRef = useRef(0);
  const turnOpenedAtRef = useRef<number>(Date.now());
  const initStartedRef = useRef(false);

  const wordMapRef = useRef<Map<string, WordEntry>>(new Map());
  useEffect(() => {
    const map = new Map<string, WordEntry>();
    for (const w of words) map.set(w.word.toLowerCase(), w);
    wordMapRef.current = map;
  }, [words]);

  // Switch the page surface to the cooler flat scene tone while mounted.
  useEffect(() => {
    document.documentElement.dataset.surface = "scene";
    const meta = document.querySelector('meta[name="theme-color"]');
    const prevTheme = meta?.getAttribute("content");
    meta?.setAttribute("content", "#edf1f2");
    setShowGuide(loadShowGuidePreference());

    return () => {
      delete document.documentElement.dataset.surface;
      if (meta && prevTheme) meta.setAttribute("content", prevTheme);
    };
  }, []);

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

  const stopWarmStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    streamPromiseRef.current = null;
  }, []);

  const revokeAudioMap = useCallback(() => {
    for (const url of audioMapRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    audioMapRef.current.clear();
  }, []);

  // Keep the microphone stream warm for the whole scene so holding starts recording instantly.
  const ensureWarmStream = useCallback(async (): Promise<MediaStream> => {
    if (isStreamLive(streamRef.current)) {
      return streamRef.current;
    }
    if (streamPromiseRef.current) {
      const pending = await streamPromiseRef.current;
      if (isStreamLive(pending)) return pending;
    }

    const request = navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      .then((stream) => {
        if (!mountedRef.current) {
          for (const track of stream.getTracks()) track.stop();
          return null;
        }
        streamRef.current = stream;
        return stream;
      })
      .catch(() => null)
      .finally(() => {
        streamPromiseRef.current = null;
      });

    streamPromiseRef.current = request;
    const acquired = await request;
    if (!isStreamLive(acquired)) {
      throw new DOMException("Microphone unavailable", "NotAllowedError");
    }
    return acquired;
  }, []);

  const prewarmMicQuietly = useCallback(() => {
    if (
      typeof window === "undefined" ||
      !window.isSecureContext ||
      !navigator.mediaDevices?.getUserMedia ||
      isStreamLive(streamRef.current) ||
      streamPromiseRef.current
    ) {
      return;
    }
    void ensureWarmStream().catch(() => {
      // Quiet prewarm: if blocked before gesture, we'll request cleanly on hold.
    });
  }, [ensureWarmStream]);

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
      stopWarmStream();
      if (audioRef.current) audioRef.current.pause();
      revokeAudioMap();
    };
  }, [clearTimers, revokeAudioMap, stopWarmStream]);

  const ensureAudioElement = useCallback((): HTMLAudioElement => {
    if (!audioRef.current) {
      const el = new Audio();
      el.preload = "auto";
      el.addEventListener("ended", () => {
        if (mountedRef.current) setIsPlayingLine(false);
      });
      el.addEventListener("error", () => {
        if (mountedRef.current) setIsPlayingLine(false);
      });
      audioRef.current = el;
    }
    return audioRef.current;
  }, []);

  const unlockAudio = useCallback(() => {
    unlockSfx();
    if (audioUnlockedRef.current || typeof window === "undefined") return;
    const el = ensureAudioElement();
    el.src = SILENT_AUDIO_DATA_URI;
    el.muted = true;
    const p = el.play();
    if (p && typeof p.then === "function") {
      p.then(() => {
        el.pause();
        el.currentTime = 0;
        el.muted = false;
        audioUnlockedRef.current = true;
      }).catch(() => {
        el.muted = false;
      });
    } else {
      el.muted = false;
      audioUnlockedRef.current = true;
    }
  }, [ensureAudioElement]);

  const playTurnAudio = useCallback(
    async (turnNumber: number) => {
      const url = audioMapRef.current.get(turnNumber);
      if (!url) return;
      const el = ensureAudioElement();
      el.pause();
      el.currentTime = 0;
      el.muted = false;
      el.src = url;
      setIsPlayingLine(true);
      try {
        await el.play();
      } catch {
        if (mountedRef.current) setIsPlayingLine(false);
      }
    },
    [ensureAudioElement]
  );

  const fetchLineAudioWithRetry = useCallback(
    async (text: string, speaker: string): Promise<string> => {
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const response = await fetch("/api/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              text,
              speaker,
              language_code: "en-IN",
            }),
          });

          if (!response.ok) {
            const payload = (await response.json().catch(() => null)) as
              | Record<string, unknown>
              | null;
            if (payload?.error === "key_not_set") {
              throw new Error("key_not_set");
            }
            const msg =
              typeof payload?.message === "string"
                ? payload.message
                : `Voice generation failed (HTTP ${response.status}).`;
            throw new Error(msg);
          }

          const blob = await response.blob();
          return URL.createObjectURL(blob);
        } catch (err) {
          lastErr =
            err instanceof Error ? err : new Error("Voice generation failed.");
          if (lastErr.message === "key_not_set") throw lastErr;
        }
      }
      throw lastErr ?? new Error("Could not prepare voice audio.");
    },
    []
  );

  const prepareScene = useCallback(async () => {
    if (!apiKeyConfigured) {
      setKeyMissing(true);
      setPhase("error");
      return;
    }

    // Warm the microphone right as the scene loads.
    prewarmMicQuietly();

    revokeAudioMap();
    setPhase("loading");
    setError(null);
    setAudioReadyCount(0);
    setTurnIndex(0);
    setMissesOnTurn(0);
    setStanding(INITIAL_STANDING);
    setLastOutcome("neutral");
    setTurnNote(null);
    setLastCoverLine(null);
    setLastTranscript(null);
    setRemainingMs(MAX_RECORDING_MS);
    setResults({});

    const chosenTemplate = pickNextTemplate();
    setTemplate(chosenTemplate);
    setPrepStatus(`Setting up ${chosenTemplate.title.toLowerCase()}…`);

    let generated: GeneratedScene;
    try {
      const genRes = await fetch("/api/scene/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          templateId: chosenTemplate.id,
          words,
        }),
      });
      const payload = (await genRes.json().catch(() => null)) as
        | Record<string, unknown>
        | null;

      if (!mountedRef.current) return;

      if (!genRes.ok) {
        if (payload?.error === "key_not_set") setKeyMissing(true);
        const msg =
          typeof payload?.message === "string"
            ? payload.message
            : `Scene setup failed (HTTP ${genRes.status}).`;
        throw new Error(msg);
      }

      generated = {
        template: (payload?.template as SceneTemplate) ?? chosenTemplate,
        opening:
          typeof payload?.opening === "string"
            ? payload.opening
            : chosenTemplate.setting,
        turns: Array.isArray(payload?.turns)
          ? (payload.turns as GeneratedScene["turns"])
          : [],
      };

      if (generated.turns.length !== 8) {
        throw new Error("Scene did not return all 8 turns.");
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(
          err instanceof Error ? err.message : "Could not generate the scene."
        );
        setPhase("error");
      }
      return;
    }

    setScene(generated);
    setPrepStatus("Preparing voices · 0 of 8");

    // Pre-generate ALL 8 lines in two batches of 4 before entering the scene.
    // No voice is generated live during the scene.
    try {
      let ready = 0;
      const batches = [generated.turns.slice(0, 4), generated.turns.slice(4, 8)];

      for (const batch of batches) {
        await Promise.all(
          batch.map(async (turn) => {
            const url = await fetchLineAudioWithRetry(
              turn.line,
              generated.template.speaker
            );
            if (!mountedRef.current) {
              URL.revokeObjectURL(url);
              return;
            }
            audioMapRef.current.set(turn.turn, url);
            ready += 1;
            setAudioReadyCount(ready);
            setPrepStatus(`Preparing voices · ${ready} of 8`);
          })
        );
      }

      if (!mountedRef.current) return;
      markTemplateUsed(generated.template.id);
      setPhase("ready");
    } catch (err) {
      if (mountedRef.current) {
        if (err instanceof Error && err.message === "key_not_set") {
          setKeyMissing(true);
        }
        setError(
          err instanceof Error
            ? err.message
            : "Could not prepare all character voices."
        );
        setPhase("error");
      }
    }
  }, [
    apiKeyConfigured,
    fetchLineAudioWithRetry,
    prewarmMicQuietly,
    revokeAudioMap,
    words,
  ]);

  useEffect(() => {
    if (initStartedRef.current) return;
    initStartedRef.current = true;
    void prepareScene();
  }, [prepareScene]);

  const applyMiss = useCallback(
    (reason: string, transcript: string | null, pronunciationOk: boolean) => {
      if (!scene) return;
      const currentTurn = scene.turns[turnIndex];
      if (!currentTurn) return;

      playMissSound();

      const isSecondMiss = missesOnTurn + 1 >= 2;
      const delta = isSecondMiss ? STANDING_LOSS_MISS_2 : STANDING_LOSS_MISS_1;
      const nextStanding = Math.max(0, standing - delta);
      const elapsedMs = Math.max(0, Date.now() - turnOpenedAtRef.current);

      setStanding(nextStanding);
      setLastTranscript(transcript);
      setError(null);

      // Real loss if standing reaches 0 before turn 8.
      if (nextStanding <= 0) {
        const targetKey = currentTurn.targetWord.toLowerCase();
        setResults((prev) => {
          const existing = prev[targetKey];
          return {
            ...prev,
            [targetKey]: {
              word: currentTurn.targetWord,
              used: existing ? existing.used : false,
              missed: true,
              mispronounced: existing
                ? existing.mispronounced || !pronunciationOk
                : !pronunciationOk,
              stalledMs: (existing?.stalledMs ?? 0) + elapsedMs,
            },
          };
        });
        setLastOutcome("lost");
        setLastCoverLine(null);
        setTurnNote(null);
        stopWarmStream();
        setPhase("lost");
        return;
      }

      setLastOutcome("miss");

      // Two misses on a turn: character covers and moves on.
      if (isSecondMiss) {
        const targetKey = currentTurn.targetWord.toLowerCase();
        setResults((prev) => {
          const existing = prev[targetKey];
          return {
            ...prev,
            [targetKey]: {
              word: currentTurn.targetWord,
              used: existing ? existing.used : false,
              missed: existing ? existing.missed : true,
              mispronounced: existing
                ? existing.mispronounced || !pronunciationOk
                : !pronunciationOk,
              stalledMs: (existing?.stalledMs ?? 0) + elapsedMs,
            },
          };
        });

        const nextIdx = turnIndex + 1;
        if (nextIdx >= scene.turns.length) {
          setLastCoverLine(currentTurn.coverLine);
          setTurnNote(null);
          stopWarmStream();
          setPhase("done");
          return;
        }

        setLastCoverLine(currentTurn.coverLine);
        setTurnNote(null);
        setMissesOnTurn(0);
        setTurnIndex(nextIdx);
        setTurnKey((k) => k + 1);
        turnOpenedAtRef.current = Date.now();
        setPhase("playing");
        void playTurnAudio(scene.turns[nextIdx].turn);
        return;
      }

      // First miss: stay on the same turn.
      setMissesOnTurn((m) => m + 1);
      setTurnNote(reason);
      setPhase("playing");
    },
    [missesOnTurn, playTurnAudio, scene, standing, stopWarmStream, turnIndex]
  );

  const handleBeginScene = () => {
    if (!scene) return;
    unlockAudio();
    prewarmMicQuietly();
    setTurnIndex(0);
    setMissesOnTurn(0);
    setStanding(INITIAL_STANDING);
    setLastOutcome("neutral");
    setTurnNote(null);
    setLastCoverLine(null);
    setTurnKey((k) => k + 1);
    turnOpenedAtRef.current = Date.now();
    setPhase("playing");
    void playTurnAudio(scene.turns[0].turn);
  };

  const evaluateTurn = useCallback(
    async (blob: Blob, rawMime: string, wasTimeout: boolean) => {
      if (!scene) return;
      const currentTurn = scene.turns[turnIndex];
      if (!currentTurn) return;

      // Running out the 28-second clock always counts as a real miss.
      if (wasTimeout) {
        if (mountedRef.current) {
          applyMiss(
            `Time ran out — try using "${currentTurn.targetWord}" before the bar empties.`,
            null,
            true
          );
        }
        return;
      }

      const cleanMime = stripMimeParams(rawMime || blob.type) || "audio/webm";
      const ext = extensionForMime(cleanMime);
      const filename = `recording.${ext}`;

      if (blob.size < MIN_AUDIO_BYTES) {
        if (mountedRef.current) {
          setTurnNote("Didn't catch your line — hold to try again.");
          setPhase("playing");
        }
        return;
      }

      try {
        // 1. Speech to text (saaras:v4)
        const formData = new FormData();
        formData.append("file", new File([blob], filename, { type: cleanMime }));

        const sttRes = await fetch("/api/stt", {
          method: "POST",
          body: formData,
        });
        const sttPayload = (await sttRes.json().catch(() => null)) as
          | Record<string, unknown>
          | null;

        if (!mountedRef.current) return;

        if (!sttRes.ok) {
          if (sttPayload?.error === "key_not_set") setKeyMissing(true);
          const msg =
            typeof sttPayload?.message === "string"
              ? sttPayload.message
              : `Transcription failed (HTTP ${sttRes.status}).`;
          setError(msg);
          setPhase("playing");
          return;
        }

        const transcript =
          typeof sttPayload?.transcript === "string"
            ? sttPayload.transcript.trim()
            : "";

        // First empty/silence/IDK gets a penalty-free retry on the same turn.
        if (isNoAnswerTranscript(transcript) && missesOnTurn === 0) {
          setError(null);
          setLastTranscript(null);
          setTurnNote(
            transcript
              ? "Take a breath — try using the word when you're ready."
              : "Didn't catch anything — hold to try again."
          );
          setPhase("playing");
          return;
        }

        const wordEntry = wordMapRef.current.get(
          currentTurn.targetWord.toLowerCase()
        );

        // 2. Evaluate turn (sarvam-105b-conversations, strict JSON + two-miss rule)
        const evalRes = await fetch("/api/scene/evaluate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            turn: currentTurn.turn,
            totalTurns: scene.turns.length,
            missesOnTurn,
            targetWord: currentTurn.targetWord,
            definition: wordEntry?.definition ?? "",
            characterLine: currentTurn.line,
            transcript,
          }),
        });
        const evalPayload = (await evalRes.json().catch(() => null)) as
          | Record<string, unknown>
          | null;

        if (!mountedRef.current) return;

        if (evalPayload?.retry === true) {
          setError(null);
          setLastTranscript(null);
          setTurnNote(
            typeof evalPayload.note === "string"
              ? evalPayload.note
              : "Didn't catch your line — hold to try again."
          );
          setPhase("playing");
          return;
        }

        const usedCorrectly = evalPayload?.used_correctly === true;
        const pronunciationOk =
          typeof evalPayload?.pronunciation_ok === "boolean"
            ? evalPayload.pronunciation_ok
            : true;
        const note =
          typeof evalPayload?.note === "string" ? evalPayload.note.trim() : "";

        if (usedCorrectly) {
          playLandedSound();
          const nextStanding = Math.min(100, standing + STANDING_GAIN_HIT);
          const elapsedMs = Math.max(0, Date.now() - turnOpenedAtRef.current);

          setStanding(nextStanding);
          setLastOutcome("hit");
          setLastTranscript(transcript || null);
          setError(null);

          const targetKey = currentTurn.targetWord.toLowerCase();
          setResults((prev) => {
            const existing = prev[targetKey];
            return {
              ...prev,
              [targetKey]: {
                word: currentTurn.targetWord,
                used: true,
                missed: false,
                mispronounced: existing
                  ? existing.mispronounced || !pronunciationOk
                  : !pronunciationOk,
                stalledMs: (existing?.stalledMs ?? 0) + elapsedMs,
              },
            };
          });

          const nextIdx = turnIndex + 1;
          if (nextIdx >= scene.turns.length) {
            setLastCoverLine(null);
            setTurnNote(null);
            stopWarmStream();
            setPhase("done");
            return;
          }

          setLastCoverLine(null);
          setTurnNote(null);
          setMissesOnTurn(0);
          setTurnIndex(nextIdx);
          setTurnKey((k) => k + 1);
          turnOpenedAtRef.current = Date.now();
          setPhase("playing");
          void playTurnAudio(scene.turns[nextIdx].turn);
          return;
        }

        // Missed turn: lower standing, play dull note, enforce two-miss & zero-standing loss.
        applyMiss(
          note || `Try working "${currentTurn.targetWord}" into your reply once more.`,
          transcript || null,
          pronunciationOk
        );
      } catch {
        if (mountedRef.current) {
          setError("Network error while checking your reply. Please try again.");
          setPhase("playing");
        }
      }
    },
    [
      applyMiss,
      missesOnTurn,
      playTurnAudio,
      scene,
      standing,
      stopWarmStream,
      turnIndex,
    ]
  );

  const stopRecording = useCallback((wasTimeout = false) => {
    clearTimers();
    timedOutRef.current = wasTimeout;
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      setPhase("checking");
      recorder.stop();
    } else {
      setPhase("playing");
    }
  }, [clearTimers]);

  const startRecording = useCallback(async () => {
    setError(null);
    timedOutRef.current = false;
    if (audioRef.current) {
      audioRef.current.pause();
      setIsPlayingLine(false);
    }
    unlockAudio();

    if (typeof window === "undefined") return;
    if (!window.isSecureContext) {
      setError("Microphone access requires HTTPS (or localhost).");
      return;
    }
    if (
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      setError("This browser does not support microphone recording.");
      return;
    }

    const format = selectRecordingFormat();
    if (!format) {
      setError("This browser does not support MediaRecorder audio capture.");
      return;
    }

    let stream: MediaStream;
    if (isStreamLive(streamRef.current)) {
      // Warm stream path: zero permission wait, recording starts immediately.
      stream = streamRef.current;
    } else {
      setPhase("requesting");
      try {
        stream = await ensureWarmStream();
      } catch (err) {
        if (mountedRef.current) {
          setError(describeMicError(err));
          setPhase("playing");
        }
        return;
      }
    }

    if (!mountedRef.current) return;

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
        setError("Could not initialize audio recorder on this device.");
        setPhase("playing");
        return;
      }
    }

    const chosenMime =
      recorder.mimeType || format.recorderMimeType || format.cleanMimeType;
    mediaRecorderRef.current = recorder;

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
    };

    recorder.onerror = () => {
      clearTimers();
      mediaRecorderRef.current = null;
      if (mountedRef.current) {
        setError("Recording stopped unexpectedly. Please try again.");
        setPhase("playing");
      }
    };

    recorder.onstop = () => {
      clearTimers();
      const wasTimeout = timedOutRef.current;
      timedOutRef.current = false;
      const recordedMime = recorder.mimeType || chosenMime || "audio/webm";
      const blob = new Blob(chunksRef.current, { type: recordedMime });
      chunksRef.current = [];
      mediaRecorderRef.current = null;

      // Keep streamRef warm during the scene; only stop tracks on end/unmount.
      if (mountedRef.current) {
        setPhase("checking");
        void evaluateTurn(blob, recordedMime, wasTimeout);
      }
    };

    try {
      // No timeslice so iOS Safari writes a single valid container with complete headers.
      recorder.start();
    } catch {
      clearTimers();
      mediaRecorderRef.current = null;
      setError("Could not start recording. Please try again.");
      setPhase("playing");
      return;
    }

    const startedAt = Date.now();
    recordStartedAtRef.current = startedAt;
    setRemainingMs(MAX_RECORDING_MS);
    setPhase("recording");

    timerRef.current = window.setInterval(() => {
      const left = Math.max(0, MAX_RECORDING_MS - (Date.now() - startedAt));
      setRemainingMs(left);
    }, 80);

    autoStopRef.current = window.setTimeout(() => {
      stopRecording(true);
    }, MAX_RECORDING_MS);
  }, [clearTimers, ensureWarmStream, evaluateTurn, stopRecording, unlockAudio]);

  const handleMicPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (keyMissing || phase === "requesting" || phase === "checking") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;

    if (phase === "recording") {
      stopRecording(false);
      return;
    }

    pointerDownRef.current = true;
    pressStartedAtRef.current = Date.now();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore pointer capture failures.
    }
    void startRecording();
  };

  const handleMicPointerRelease = () => {
    if (!pointerDownRef.current) return;
    pointerDownRef.current = false;

    if (phase !== "recording") return;
    const heldMs = Date.now() - recordStartedAtRef.current;
    if (heldMs >= HOLD_THRESHOLD_MS) {
      stopRecording(false);
    }
  };

  const handleMicClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.detail !== 0) return;
    if (keyMissing || phase === "requesting" || phase === "checking") return;
    if (phase === "recording") {
      stopRecording(false);
    } else {
      void startRecording();
    }
  };

  const activeTemplate = scene?.template ?? template;
  const currentTurn = scene?.turns[turnIndex] ?? null;
  const currentWordEntry = currentTurn
    ? wordMapRef.current.get(currentTurn.targetWord.toLowerCase()) ?? null
    : null;

  const progressFraction =
    phase === "loading"
      ? audioReadyCount / 8
      : phase === "ready"
        ? 0
        : phase === "done"
          ? 1
          : Math.min(1, turnIndex / 8);

  const topLabel =
    phase === "loading" || phase === "ready" || phase === "error"
      ? activeTemplate?.title ?? "Scene"
      : phase === "done"
        ? `${activeTemplate?.title ?? "Scene"} · 8 of 8`
        : phase === "lost"
          ? `${activeTemplate?.title ?? "Scene"} · ${turnIndex + 1} of 8`
          : `${activeTemplate?.title ?? "Scene"} · ${turnIndex + 1} of 8`;

  const usedCount = words.filter(
    (w) => results[w.word.toLowerCase()]?.used
  ).length;
  const remainingSecs = Math.ceil(remainingMs / 1000);
  const timerPercent = Math.max(
    0,
    Math.min(100, (remainingMs / MAX_RECORDING_MS) * 100)
  );
  const isLowStanding = standing <= 25;
  const moodLine = activeTemplate
    ? computeMood(activeTemplate.character, standing, lastOutcome)
    : "Listening";

  const showHud =
    phase === "playing" ||
    phase === "requesting" ||
    phase === "recording" ||
    phase === "checking" ||
    phase === "done" ||
    phase === "lost";

  const statusText =
    phase === "loading"
      ? prepStatus
      : phase === "ready"
        ? "All 8 voice lines are ready."
        : phase === "requesting"
          ? "Opening microphone…"
          : phase === "recording"
            ? `${formatSeconds(remainingSecs)} left`
            : phase === "checking"
              ? "Listening back…"
              : phase === "done" || phase === "lost"
                ? `${usedCount} of ${words.length} words used.`
                : "Hold to answer out loud, release to send.";

  return (
    <>
      <div className="progress-track" aria-hidden="true">
        <div
          className="progress-fill"
          style={{ width: `${Math.round(progressFraction * 100)}%` }}
        />
      </div>

      <main className="shell">
        <div>
          <header className="topbar">
            <h1 className="brand">BAKBAK</h1>
            <span className="step-label">{topLabel}</span>
          </header>

          {showHud && activeTemplate ? (
            <div className="scene-hud">
              <div className="standing-row">
                <p className="mood-text" data-low={isLowStanding}>
                  {moodLine}
                </p>
                <div
                  className="standing-meter"
                  aria-label={`Standing ${standing} out of 100`}
                >
                  <div className="standing-track">
                    <div
                      className="standing-fill"
                      data-low={isLowStanding}
                      style={{ width: `${standing}%` }}
                    />
                  </div>
                  <span className="standing-value">{standing}</span>
                </div>
              </div>

              <div className="word-scoreboard" aria-label="Target words">
                {words.map((w) => {
                  const key = w.word.toLowerCase();
                  const rec = results[key];
                  const isActive =
                    !rec?.used &&
                    phase !== "done" &&
                    phase !== "lost" &&
                    currentTurn?.targetWord.toLowerCase() === key;
                  const state = rec?.used
                    ? "used"
                    : isActive
                      ? "active"
                      : rec?.missed
                        ? "missed"
                        : "pending";
                  return (
                    <span
                      key={w.id}
                      className="word-chip"
                      data-state={state}
                    >
                      {w.word}
                    </span>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        <section className="stage" aria-live="polite">
          {keyMissing ? (
            <div className="key-notice fade-in" role="alert">
              <strong>Key not set.</strong> Add <code>SARVAM_API_KEY</code> to{" "}
              <code>.env</code> (or Vercel environment variables) and reload.
            </div>
          ) : null}

          {error ? (
            <p className="error-text fade-in" role="alert">
              {error}
            </p>
          ) : null}

          {phase === "loading" ? (
            <div className="transcript-block fade-in">
              <p className="character-label">
                {template
                  ? `${template.character} · ${template.role}`
                  : "Preparing"}
              </p>
              <p className="transcript-text">
                {template ? template.setting : "Opening the room…"}
              </p>
              <p className="prompt-hint">{prepStatus}</p>
            </div>
          ) : phase === "ready" && scene ? (
            <div className="transcript-block fade-in">
              <p className="character-label">
                {scene.template.character} · {scene.template.role}
              </p>
              <p className="transcript-text">{scene.opening}</p>
              <p className="prompt-hint">
                Eight spoken turns. Keep standing above zero and fill the words
                above.
              </p>
            </div>
          ) : phase === "lost" && scene ? (
            <div className="transcript-block fade-in">
              <p className="character-label">
                {scene.template.character} · {scene.template.role}
              </p>
              <p className="transcript-text">Thanks for your time.</p>
              <p className="prompt-hint">
                Standing dropped to zero before turn 8. {usedCount} of{" "}
                {words.length} words used.
              </p>
            </div>
          ) : phase === "done" && scene ? (
            <div className="transcript-block fade-in">
              <p className="character-label">{scene.template.title}</p>
              {lastCoverLine ? (
                <p className="cover-line">{lastCoverLine}</p>
              ) : null}
              <p className="transcript-text">
                {usedCount >= 4 ? "You held the room." : "You made it through."}
              </p>
              <p className="prompt-hint">
                {usedCount} of {words.length} words used · Standing {standing}.
              </p>
            </div>
          ) : currentTurn && scene ? (
            <div key={turnKey} className="transcript-block fade-in">
              <p className="character-label">
                {scene.template.character} · {scene.template.role}
              </p>

              {lastCoverLine ? (
                <p className="cover-line fade-in">{lastCoverLine}</p>
              ) : null}

              <p className="transcript-text">{currentTurn.line}</p>

              <div className="word-actions">
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => void playTurnAudio(currentTurn.turn)}
                  disabled={phase === "recording" || phase === "checking"}
                >
                  {isPlayingLine ? "Playing…" : "Replay line"}
                </button>
                {showGuide && currentWordEntry?.devanagari ? (
                  <span className="target-cue">
                    <strong>{currentTurn.targetWord}</strong>
                    <span className="target-devanagari" lang="hi">
                      {currentWordEntry.devanagari}
                    </span>
                  </span>
                ) : null}
              </div>

              {turnNote ? (
                <p className="key-notice fade-in" role="status">
                  {turnNote}
                  {missesOnTurn === 1 ? " (1 try left on this turn)" : ""}
                </p>
              ) : null}

              {lastTranscript && missesOnTurn === 1 ? (
                <p className="note-line">
                  Heard: &ldquo;{lastTranscript}&rdquo;
                </p>
              ) : null}
            </div>
          ) : null}
        </section>

        <div className="controls">
          {phase === "recording" ? (
            <div className="timer-track" aria-hidden="true">
              <div
                className="timer-fill"
                style={{ width: `${timerPercent}%` }}
              />
            </div>
          ) : null}

          {phase === "error" ? (
            <button
              type="button"
              className="mic-button"
              onClick={() => void prepareScene()}
            >
              Try again
            </button>
          ) : phase === "loading" ? (
            <button type="button" className="mic-button" disabled>
              Preparing…
            </button>
          ) : phase === "ready" ? (
            <button
              type="button"
              className="mic-button"
              onClick={handleBeginScene}
            >
              Begin scene
            </button>
          ) : phase === "done" || phase === "lost" ? (
            <button type="button" className="mic-button" onClick={onRestart}>
              Start a new run
            </button>
          ) : (
            <button
              type="button"
              className="mic-button"
              data-recording={phase === "recording"}
              aria-pressed={phase === "recording"}
              disabled={phase === "requesting" || phase === "checking"}
              onPointerDown={handleMicPointerDown}
              onPointerUp={handleMicPointerRelease}
              onPointerCancel={handleMicPointerRelease}
              onContextMenu={(e) => e.preventDefault()}
              onClick={handleMicClick}
            >
              {phase === "requesting"
                ? "Opening mic"
                : phase === "recording"
                  ? "Release to send"
                  : phase === "checking"
                    ? "Checking…"
                    : turnNote
                      ? "Try again"
                      : "Hold to reply"}
            </button>
          )}
          <p className="status-line">{statusText}</p>
        </div>
      </main>
    </>
  );
}

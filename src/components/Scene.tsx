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
  | "done";

const MAX_RECORDING_SECONDS = 28;
const MIN_AUDIO_BYTES = 500;
const HOLD_THRESHOLD_MS = 350;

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

export function Scene({ apiKeyConfigured, words, onRestart }: SceneProps) {
  const [template, setTemplate] = useState<SceneTemplate | null>(null);
  const [scene, setScene] = useState<GeneratedScene | null>(null);
  const [phase, setPhase] = useState<ScenePhase>("loading");
  const [prepStatus, setPrepStatus] = useState("Writing the scene…");
  const [audioReadyCount, setAudioReadyCount] = useState(0);
  const [turnIndex, setTurnIndex] = useState(0);
  const [missesOnTurn, setMissesOnTurn] = useState(0);
  const [turnNote, setTurnNote] = useState<string | null>(null);
  const [lastCoverLine, setLastCoverLine] = useState<string | null>(null);
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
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
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const autoStopRef = useRef<number | null>(null);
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

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
  }, []);

  const revokeAudioMap = useCallback(() => {
    for (const url of audioMapRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    audioMapRef.current.clear();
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
      if (audioRef.current) audioRef.current.pause();
      revokeAudioMap();
    };
  }, [clearTimers, revokeAudioMap, stopStream]);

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
          lastErr = err instanceof Error ? err : new Error("Voice generation failed.");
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

    revokeAudioMap();
    setPhase("loading");
    setError(null);
    setAudioReadyCount(0);
    setTurnIndex(0);
    setMissesOnTurn(0);
    setTurnNote(null);
    setLastCoverLine(null);
    setLastTranscript(null);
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
  }, [apiKeyConfigured, fetchLineAudioWithRetry, revokeAudioMap, words]);

  useEffect(() => {
    if (initStartedRef.current) return;
    initStartedRef.current = true;
    void prepareScene();
  }, [prepareScene]);

  const handleBeginScene = () => {
    if (!scene) return;
    unlockAudio();
    setTurnIndex(0);
    setMissesOnTurn(0);
    setTurnNote(null);
    setLastCoverLine(null);
    setTurnKey((k) => k + 1);
    turnOpenedAtRef.current = Date.now();
    setPhase("playing");
    void playTurnAudio(scene.turns[0].turn);
  };

  const evaluateTurn = useCallback(
    async (blob: Blob, rawMime: string) => {
      if (!scene) return;
      const currentTurn = scene.turns[turnIndex];
      if (!currentTurn) return;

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
        const covered = evalPayload?.covered === true;
        const note =
          typeof evalPayload?.note === "string" ? evalPayload.note.trim() : "";
        const nextTurnNumber =
          typeof evalPayload?.next_turn === "number"
            ? evalPayload.next_turn
            : usedCorrectly || covered
              ? currentTurn.turn + 1
              : currentTurn.turn;

        setLastTranscript(transcript || null);
        setError(null);

        const elapsedMs = Math.max(0, Date.now() - turnOpenedAtRef.current);

        // Advance to next turn (used correctly OR two-miss cover).
        if (nextTurnNumber > currentTurn.turn) {
          const targetKey = currentTurn.targetWord.toLowerCase();
          setResults((prev) => {
            const existing = prev[targetKey];
            return {
              ...prev,
              [targetKey]: {
                word: currentTurn.targetWord,
                used: existing ? existing.used || usedCorrectly : usedCorrectly,
                missed: existing
                  ? existing.missed && !usedCorrectly
                  : !usedCorrectly,
                mispronounced: existing
                  ? existing.mispronounced || !pronunciationOk
                  : !pronunciationOk,
                stalledMs: (existing?.stalledMs ?? 0) + elapsedMs,
              },
            };
          });

          const nextIdx = nextTurnNumber - 1;
          if (nextIdx >= scene.turns.length) {
            setLastCoverLine(covered ? currentTurn.coverLine : null);
            setTurnNote(note || null);
            setPhase("done");
            return;
          }

          setLastCoverLine(covered ? currentTurn.coverLine : null);
          setTurnNote(null);
          setMissesOnTurn(0);
          setTurnIndex(nextIdx);
          setTurnKey((k) => k + 1);
          turnOpenedAtRef.current = Date.now();
          setPhase("playing");
          void playTurnAudio(scene.turns[nextIdx].turn);
          return;
        }

        // First miss: stay on the same turn with a gentle nudge.
        setMissesOnTurn((m) => m + 1);
        setTurnNote(
          note || `Try working "${currentTurn.targetWord}" into your reply once more.`
        );
        setPhase("playing");
      } catch {
        if (mountedRef.current) {
          setError("Network error while checking your reply. Please try again.");
          setPhase("playing");
        }
      }
    },
    [missesOnTurn, playTurnAudio, scene, turnIndex]
  );

  const stopRecording = useCallback(() => {
    clearTimers();
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      setPhase("checking");
      recorder.stop();
    } else {
      stopStream();
      setPhase("playing");
    }
  }, [clearTimers, stopStream]);

  const startRecording = useCallback(async () => {
    setError(null);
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
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      setError("This browser does not support microphone recording.");
      return;
    }

    const format = selectRecordingFormat();
    if (!format) {
      setError("This browser does not support MediaRecorder audio capture.");
      return;
    }

    setPhase("requesting");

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
        setPhase("playing");
      }
      return;
    }

    if (!mountedRef.current) {
      for (const track of stream.getTracks()) track.stop();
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
      stopStream();
      mediaRecorderRef.current = null;
      if (mountedRef.current) {
        setError("Recording stopped unexpectedly. Please try again.");
        setPhase("playing");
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
        setPhase("checking");
        void evaluateTurn(blob, recordedMime);
      }
    };

    try {
      // No timeslice so iOS Safari writes a single valid container with complete headers.
      recorder.start();
    } catch {
      clearTimers();
      stopStream();
      mediaRecorderRef.current = null;
      setError("Could not start recording. Please try again.");
      setPhase("playing");
      return;
    }

    recordStartedAtRef.current = Date.now();
    setElapsed(0);
    setPhase("recording");

    const startedAt = Date.now();
    timerRef.current = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 250);

    autoStopRef.current = window.setTimeout(() => {
      stopRecording();
    }, MAX_RECORDING_SECONDS * 1000);
  }, [clearTimers, evaluateTurn, stopRecording, stopStream, unlockAudio]);

  const handleMicPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (keyMissing || phase === "requesting" || phase === "checking") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;

    if (phase === "recording") {
      stopRecording();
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
      stopRecording();
    }
  };

  const handleMicClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.detail !== 0) return;
    if (keyMissing || phase === "requesting" || phase === "checking") return;
    if (phase === "recording") {
      stopRecording();
    } else {
      void startRecording();
    }
  };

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
      ? template?.title ?? "Scene"
      : phase === "done"
        ? `${scene?.template.title ?? "Scene"} · 8 of 8`
        : `${scene?.template.title ?? "Scene"} · ${turnIndex + 1} of 8`;

  const usedCount = words.filter(
    (w) => results[w.word.toLowerCase()]?.used
  ).length;
  const gotIt = usedCount >= 4;

  const statusText =
    phase === "loading"
      ? prepStatus
      : phase === "ready"
        ? "All 8 voice lines are ready."
        : phase === "requesting"
          ? "Waiting for microphone permission."
          : phase === "recording"
            ? `Listening · ${formatSeconds(elapsed)} / 0:${MAX_RECORDING_SECONDS}`
            : phase === "checking"
              ? "Listening back…"
              : phase === "done"
                ? "Detailed results and Your Words come in Steps 4 & 5."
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
        <header className="topbar">
          <h1 className="brand">BAKBAK</h1>
          <span className="step-label">{topLabel}</span>
        </header>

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
                {template ? `${template.character} · ${template.role}` : "Preparing"}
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
                Eight spoken turns. Use your six words out loud to win the scene.
              </p>
            </div>
          ) : phase === "done" && scene ? (
            <div className="transcript-block fade-in">
              <p className="character-label">{scene.template.title}</p>
              {lastCoverLine ? (
                <p className="cover-line">{lastCoverLine}</p>
              ) : null}
              <p className="transcript-text">
                {gotIt ? "You held the room." : "Not quite this time."}
              </p>
              <p className="prompt-hint">
                {usedCount} of {words.length} words used in the scene.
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
                <span className="target-cue">
                  Use: <strong>{currentTurn.targetWord}</strong>
                  {showGuide && currentWordEntry?.devanagari ? (
                    <span className="target-devanagari" lang="hi">
                      {currentWordEntry.devanagari}
                    </span>
                  ) : null}
                </span>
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
          ) : phase === "done" ? (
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
                ? "Allow mic"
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

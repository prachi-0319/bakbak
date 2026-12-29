"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  extensionForMime,
  formatSeconds,
  selectRecordingFormat,
  stripMimeParams,
} from "@/lib/audio";
import { fetchWithTimeout } from "@/lib/http";
import { getSceneBackdropPath, pickNextTemplate } from "@/lib/scenes";
import {
  clampWordCount,
  DEFAULT_WORD_COUNT,
  isNoAnswerTranscript,
  loadProgress,
  loadShowGuidePreference,
  pickWords,
  recordWordAttempt,
  saveShowGuidePreference,
  type WordEntry,
} from "@/lib/words";

type DrillPhase =
  | "ask"
  | "requesting"
  | "recording"
  | "checking"
  | "feedback"
  | "done";

type Verdict = "correct" | "close" | "wrong";

interface GradeFeedback {
  verdict: Verdict;
  feedback: string;
  pronunciation_ok: boolean;
  transcript: string;
  requeued: boolean;
}

interface WordOutcome {
  word: WordEntry;
  lastVerdict: Verdict;
  pronunciationOk: boolean;
  tries: number;
}

const MAX_RECORDING_SECONDS = 28;
const MIN_AUDIO_BYTES = 500;
const HOLD_THRESHOLD_MS = 350;

// Tiny valid silent WAV to unlock HTMLAudioElement playback inside iOS Safari gestures.
const SILENT_AUDIO_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

interface DrillProps {
  apiKeyConfigured: boolean;
  wordCount?: number;
  initialWords?: WordEntry[];
  onComplete?: (words: WordEntry[]) => void;
  onOpenWords?: () => void;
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
      return "Microphone request was interrupted. Try again.";
    }
  }
  return "Could not access the microphone. Check browser permissions and try again.";
}

function verdictLabel(verdict: Verdict): string {
  if (verdict === "correct") return "Correct";
  if (verdict === "close") return "Close";
  return "Wrong";
}

export function Drill({
  apiKeyConfigured,
  wordCount = DEFAULT_WORD_COUNT,
  initialWords,
  onComplete,
  onOpenWords,
}: DrillProps) {
  const targetCount = clampWordCount(
    initialWords && initialWords.length > 0 ? initialWords.length : wordCount
  );
  const [runWords, setRunWords] = useState<WordEntry[]>([]);
  const [queue, setQueue] = useState<WordEntry[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, WordOutcome>>({});
  const [finishedIds, setFinishedIds] = useState<string[]>([]);
  const [phase, setPhase] = useState<DrillPhase>("ask");
  const [elapsed, setElapsed] = useState(0);
  const [grade, setGrade] = useState<GradeFeedback | null>(null);
  const [retryNote, setRetryNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyMissing, setKeyMissing] = useState(!apiKeyConfigured);
  const [speakingTag, setSpeakingTag] = useState<string | null>(null);
  const [turnKey, setTurnKey] = useState(0);
  const [showGuide, setShowGuide] = useState(true);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const autoStopRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const pointerDownRef = useRef(false);
  const pressStartedAtRef = useRef(0);
  const recordStartedAtRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUnlockedRef = useRef(false);
  const ttsCacheRef = useRef<Map<string, string>>(new Map());
  const activeFeedbackUrlRef = useRef<string | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const ttsSeqRef = useRef(0);

  const currentWord = queue[0] ?? null;
  const isReviewTurn =
    currentWord !== null && finishedIds.includes(currentWord.id);

  const stopAudio = useCallback(() => {
    ttsSeqRef.current += 1;
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort();
      ttsAbortRef.current = null;
    }
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
      audio.removeAttribute("src");
      try {
        audio.load();
      } catch {
        // Ignore load errors during teardown.
      }
    }
    if (activeFeedbackUrlRef.current) {
      URL.revokeObjectURL(activeFeedbackUrlRef.current);
      activeFeedbackUrlRef.current = null;
    }
    setSpeakingTag(null);
  }, []);

  const initRun = useCallback(() => {
    stopAudio();
    const progress = loadProgress();
    const chosen =
      initialWords && initialWords.length > 0
        ? initialWords.slice(0, targetCount)
        : pickWords(progress, targetCount);
    setRunWords(chosen);
    setQueue(chosen);
    setOutcomes({});
    setFinishedIds([]);
    setGrade(null);
    setRetryNote(null);
    setError(null);
    setPhase("ask");
    setTurnKey((k) => k + 1);
  }, [initialWords, stopAudio, targetCount]);

  useEffect(() => {
    setShowGuide(loadShowGuidePreference());
    initRun();
    // Preload the next scene's backdrop photograph during the drill so nothing flashes.
    const nextTemplate = pickNextTemplate();
    const img = new window.Image();
    img.src = getSceneBackdropPath(nextTemplate.id);
  }, [initRun]);

  const toggleGuide = () => {
    setShowGuide((prev) => {
      const next = !prev;
      saveShowGuidePreference(next);
      return next;
    });
  };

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
    const cache = ttsCacheRef.current;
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
      ttsSeqRef.current += 1;
      if (ttsAbortRef.current) {
        ttsAbortRef.current.abort();
        ttsAbortRef.current = null;
      }
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute("src");
        try {
          audioRef.current.load();
        } catch {
          // Ignore teardown load errors.
        }
      }
      for (const url of cache.values()) {
        URL.revokeObjectURL(url);
      }
      cache.clear();
      if (activeFeedbackUrlRef.current) {
        URL.revokeObjectURL(activeFeedbackUrlRef.current);
        activeFeedbackUrlRef.current = null;
      }
    };
  }, [clearTimers, stopStream]);

  // Cancel any playing or in-flight audio whenever the active word or turn changes.
  useEffect(() => {
    return () => {
      stopAudio();
    };
  }, [currentWord?.id, turnKey, stopAudio]);

  const ensureAudioElement = useCallback((): HTMLAudioElement => {
    if (!audioRef.current) {
      const el = new Audio();
      el.preload = "auto";
      el.addEventListener("ended", () => {
        if (mountedRef.current) setSpeakingTag(null);
      });
      el.addEventListener("error", () => {
        if (mountedRef.current) setSpeakingTag(null);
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

  const fetchTtsUrl = useCallback(
    async (
      text: string,
      opts?: { cacheKey?: string; seq?: number; signal?: AbortSignal }
    ): Promise<string | null> => {
      const cacheKey = opts?.cacheKey;
      if (cacheKey && ttsCacheRef.current.has(cacheKey)) {
        return ttsCacheRef.current.get(cacheKey) ?? null;
      }

      const response = await fetchWithTimeout(
        "/api/tts",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: opts?.signal,
          body: JSON.stringify({ text, language_code: "en-IN" }),
        },
        15000
      );

      if (opts?.seq !== undefined && opts.seq !== ttsSeqRef.current) {
        return null;
      }

      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as
          | Record<string, unknown>
          | null;
        if (payload?.error === "key_not_set" && mountedRef.current) {
          setKeyMissing(true);
        }
        const message =
          typeof payload?.message === "string"
            ? payload.message
            : `Speech failed (HTTP ${response.status}).`;
        throw new Error(message);
      }

      const blob = await response.blob();
      if (opts?.seq !== undefined && opts.seq !== ttsSeqRef.current) {
        return null;
      }
      if (!mountedRef.current) {
        return null;
      }

      const url = URL.createObjectURL(blob);

      if (cacheKey) {
        ttsCacheRef.current.set(cacheKey, url);
      } else {
        if (activeFeedbackUrlRef.current) {
          URL.revokeObjectURL(activeFeedbackUrlRef.current);
        }
        activeFeedbackUrlRef.current = url;
      }

      return url;
    },
    []
  );

  const playUrl = useCallback(
    async (url: string, tag: string, seq?: number) => {
      if (seq !== undefined && seq !== ttsSeqRef.current) return;
      const el = ensureAudioElement();
      el.pause();
      el.currentTime = 0;
      el.muted = false;
      el.src = url;
      setSpeakingTag(tag);
      try {
        await el.play();
      } catch {
        // Mobile autoplay can still be blocked on Low Power Mode; replay button stays available.
        if (mountedRef.current && (seq === undefined || seq === ttsSeqRef.current)) {
          setSpeakingTag(null);
        }
      }
    },
    [ensureAudioElement]
  );

  const handleListenWord = useCallback(async () => {
    if (!currentWord || keyMissing) return;
    setError(null);
    unlockAudio();
    stopAudio();
    const seq = ttsSeqRef.current;
    const controller = new AbortController();
    ttsAbortRef.current = controller;
    try {
      setSpeakingTag("word");
      const url = await fetchTtsUrl(currentWord.word, {
        cacheKey: `word:${currentWord.id}`,
        seq,
        signal: controller.signal,
      });
      if (!url || !mountedRef.current || seq !== ttsSeqRef.current) return;
      await playUrl(url, "word", seq);
    } catch (err) {
      if (seq !== ttsSeqRef.current) return;
      if (mountedRef.current) {
        setSpeakingTag(null);
        setError(
          err instanceof Error ? err.message : "Could not play word audio."
        );
      }
    } finally {
      if (ttsAbortRef.current === controller) {
        ttsAbortRef.current = null;
      }
    }
  }, [currentWord, fetchTtsUrl, keyMissing, playUrl, stopAudio, unlockAudio]);

  const handleReplayFeedback = useCallback(async () => {
    if (!grade || keyMissing) return;
    setError(null);
    unlockAudio();
    const existingUrl = activeFeedbackUrlRef.current;
    if (existingUrl) {
      ttsSeqRef.current += 1;
      if (ttsAbortRef.current) {
        ttsAbortRef.current.abort();
        ttsAbortRef.current = null;
      }
      await playUrl(existingUrl, "feedback", ttsSeqRef.current);
      return;
    }
    stopAudio();
    const seq = ttsSeqRef.current;
    const controller = new AbortController();
    ttsAbortRef.current = controller;
    try {
      setSpeakingTag("feedback");
      const url = await fetchTtsUrl(grade.feedback, {
        seq,
        signal: controller.signal,
      });
      if (!url || !mountedRef.current || seq !== ttsSeqRef.current) return;
      await playUrl(url, "feedback", seq);
    } catch (err) {
      if (seq !== ttsSeqRef.current) return;
      if (mountedRef.current) {
        setSpeakingTag(null);
        setError(
          err instanceof Error ? err.message : "Could not play feedback audio."
        );
      }
    } finally {
      if (ttsAbortRef.current === controller) {
        ttsAbortRef.current = null;
      }
    }
  }, [fetchTtsUrl, grade, keyMissing, playUrl, stopAudio, unlockAudio]);

  const evaluateRecording = useCallback(
    async (blob: Blob, rawMime: string, word: WordEntry) => {
      const cleanMime = stripMimeParams(rawMime || blob.type) || "audio/webm";
      const ext = extensionForMime(cleanMime);
      const filename = `recording.${ext}`;

      if (blob.size < MIN_AUDIO_BYTES) {
        if (mountedRef.current) {
          setRetryNote("Didn't catch anything — no penalty. Try again when you're ready.");
          setPhase("ask");
        }
        return;
      }

      try {
        // 1. Speech to text (saaras:v4)
        const formData = new FormData();
        formData.append("file", new File([blob], filename, { type: cleanMime }));

        const sttRes = await fetchWithTimeout(
          "/api/stt",
          { method: "POST", body: formData },
          20000
        );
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
          setPhase("ask");
          return;
        }

        const transcript =
          typeof sttPayload?.transcript === "string"
            ? sttPayload.transcript.trim()
            : "";

        // Empty recording, silence, fillers, or "I don't know" never count as a miss.
        if (isNoAnswerTranscript(transcript)) {
          setError(null);
          setRetryNote(
            transcript
              ? "No rush — try again whenever you're ready. No penalty."
              : "Didn't catch an answer — try again whenever you're ready. No penalty."
          );
          setPhase("ask");
          return;
        }

        // 2. Grade definition (sarvam-105b, strict JSON)
        const gradeRes = await fetchWithTimeout(
          "/api/drill/grade",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              word: word.word,
              definition: word.definition,
              transcript,
            }),
          },
          18000
        );
        const gradePayload = (await gradeRes.json().catch(() => null)) as
          | Record<string, unknown>
          | null;

        if (!mountedRef.current) return;

        if (!gradeRes.ok) {
          if (gradePayload?.error === "key_not_set") setKeyMissing(true);
          const msg =
            typeof gradePayload?.message === "string"
              ? gradePayload.message
              : `Grading failed (HTTP ${gradeRes.status}).`;
          setError(msg);
          setPhase("ask");
          return;
        }

        // Model signalled no real attempt: keep player on the same word with no verdict or penalty.
        if (gradePayload?.retry === true || gradePayload?.verdict === "retry") {
          const msg =
            typeof gradePayload?.feedback === "string" && gradePayload.feedback.trim()
              ? gradePayload.feedback.trim()
              : "Didn't catch an answer — try again whenever you're ready.";
          setError(null);
          setRetryNote(msg);
          setPhase("ask");
          return;
        }

        const rawVerdict = gradePayload?.verdict;
        const verdict: Verdict =
          rawVerdict === "correct" ||
          rawVerdict === "close" ||
          rawVerdict === "wrong"
            ? rawVerdict
            : "close";
        const feedback =
          typeof gradePayload?.feedback === "string" && gradePayload.feedback.trim()
            ? gradePayload.feedback.trim()
            : "Good try—check the definition below.";
        const pronunciation_ok =
          typeof gradePayload?.pronunciation_ok === "boolean"
            ? gradePayload.pronunciation_ok
            : true;

        recordWordAttempt(word.id, verdict);

        const requeued = verdict === "wrong";
        setOutcomes((prev) => {
          const existing = prev[word.id];
          return {
            ...prev,
            [word.id]: {
              word,
              lastVerdict: verdict,
              pronunciationOk: existing
                ? existing.pronunciationOk && pronunciation_ok
                : pronunciation_ok,
              tries: (existing?.tries ?? 0) + 1,
            },
          };
        });

        setRetryNote(null);
        setGrade({
          verdict,
          feedback,
          pronunciation_ok,
          transcript,
          requeued,
        });
        setError(null);
        setPhase("feedback");

        // 3. Speak the feedback (bulbul:v4-flash) with sequence cancellation guard
        stopAudio();
        const ttsSeq = ttsSeqRef.current;
        const ttsController = new AbortController();
        ttsAbortRef.current = ttsController;
        try {
          const ttsUrl = await fetchTtsUrl(feedback, {
            seq: ttsSeq,
            signal: ttsController.signal,
          });
          if (ttsUrl && mountedRef.current && ttsSeq === ttsSeqRef.current) {
            await playUrl(ttsUrl, "feedback", ttsSeq);
          }
        } catch {
          // Non-fatal or aborted on Next/unmount: feedback text is already visible.
        } finally {
          if (ttsAbortRef.current === ttsController) {
            ttsAbortRef.current = null;
          }
        }
      } catch (err) {
        if (mountedRef.current) {
          const msg =
            err instanceof Error && err.name === "RequestTimeoutError"
              ? err.message
              : "Network error while checking your answer. Please try again.";
          setError(msg);
          setPhase("ask");
        }
      }
    },
    [fetchTtsUrl, playUrl, stopAudio]
  );

  const stopRecording = useCallback(() => {
    clearTimers();
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      setPhase("checking");
      recorder.stop();
    } else {
      stopStream();
      setPhase("ask");
    }
  }, [clearTimers, stopStream]);

  const startRecording = useCallback(async () => {
    if (!currentWord) return;
    setError(null);
    setRetryNote(null);
    stopAudio();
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
        setPhase("ask");
      }
      return;
    }

    if (!mountedRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    if (
      !pointerDownRef.current &&
      Date.now() - pressStartedAtRef.current > HOLD_THRESHOLD_MS
    ) {
      for (const track of stream.getTracks()) track.stop();
      setRetryNote("Microphone ready. Hold the button again and say the meaning.");
      setPhase("ask");
      return;
    }

    const activeWord = currentWord;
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
        setPhase("ask");
        return;
      }
    }

    const chosenMime =
      recorder.mimeType || format.recorderMimeType || format.cleanMimeType;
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
        setPhase("ask");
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
        void evaluateRecording(blob, recordedMime, activeWord);
      }
    };

    try {
      // No timeslice so iOS Safari writes a single valid MP4 container with complete headers.
      recorder.start();
    } catch {
      clearTimers();
      stopStream();
      mediaRecorderRef.current = null;
      setError("Could not start recording. Please try again.");
      setPhase("ask");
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
  }, [
    clearTimers,
    currentWord,
    evaluateRecording,
    stopAudio,
    stopRecording,
    stopStream,
    unlockAudio,
  ]);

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
      // Ignore pointer capture failures on unsupported browsers.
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

  const handleNext = () => {
    if (phase !== "feedback") return;
    stopAudio();

    if (!currentWord || !grade) return;

    const rest = queue.slice(1);
    const nextQueue = grade.requeued ? [...rest, currentWord] : rest;
    // Counter advances on EVERY word finished (right or wrong); denominator stays 6.
    const nextFinished = finishedIds.includes(currentWord.id)
      ? finishedIds
      : [...finishedIds, currentWord.id];

    setQueue(nextQueue);
    setFinishedIds(nextFinished);
    setGrade(null);
    setRetryNote(null);
    setError(null);
    setTurnKey((k) => k + 1);

    if (nextQueue.length === 0) {
      setPhase("done");
    } else {
      setPhase("ask");
    }
  };

  const totalInRun = Math.max(runWords.length || targetCount, 1);
  const progressFraction = Math.min(1, finishedIds.length / totalInRun);
  const topLabel =
    phase === "done"
      ? `${totalInRun} of ${totalInRun}`
      : `${Math.min(finishedIds.length + 1, totalInRun)} of ${totalInRun}`;

  const statusText = keyMissing
    ? ""
    : phase === "requesting"
      ? "Waiting for microphone permission."
      : phase === "recording"
        ? `Listening · ${formatSeconds(elapsed)} / 0:${MAX_RECORDING_SECONDS}`
        : phase === "checking"
          ? "Checking your answer."
          : phase === "feedback"
            ? ""
            : phase === "done"
              ? ""
              : retryNote
                ? "Hold to try again, release to check."
                : "Hold to speak, release to check.";

  const orderedOutcomes = runWords
    .map((w) => outcomes[w.id])
    .filter((o): o is WordOutcome => Boolean(o));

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
          <div className="topbar-right">
            {onOpenWords ? (
              <button
                type="button"
                className="header-link"
                onClick={() => {
                  stopAudio();
                  onOpenWords();
                }}
              >
                Your words
              </button>
            ) : null}
            <span className="step-label">{topLabel}</span>
          </div>
        </header>

        <section className="stage" aria-live="polite">
          {keyMissing ? (
            <div className="key-notice fade-in" role="alert">
              <strong>Key not set.</strong> Add <code>SARVAM_API_KEY</code> to{" "}
              <code>.env</code> (or Vercel environment variables) and reload to
              start the drill.
            </div>
          ) : null}

          {error ? (
            <p className="error-text fade-in" role="alert">
              {error}
            </p>
          ) : null}

          {phase === "done" ? (
            <div className="transcript-block fade-in">
              <p className="transcript-text">
                {totalInRun} words practiced.
              </p>
              <p className="prompt-hint">
                Now use them out loud in a spoken scene.
              </p>
              <ul className="summary-list">
                {orderedOutcomes.map((item) => (
                  <li key={item.word.id} className="summary-item">
                    <span className="summary-word">{item.word.word}</span>
                    <span className="summary-meta">
                      {verdictLabel(item.lastVerdict)}
                      {item.tries > 1 ? ` · ${item.tries} tries` : ""}
                      {!item.pronunciationOk ? " · check pronunciation" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : currentWord && !keyMissing ? (
            <div key={`${currentWord.id}-${turnKey}`} className="transcript-block fade-in">
              <div className="word-header">
                <div className="word-row">
                  <h2 className="word-text">{currentWord.word}</h2>
                  {showGuide ? (
                    <span className="word-devanagari" lang="hi">
                      {currentWord.devanagari}
                    </span>
                  ) : null}
                </div>
                <div className="word-actions">
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={() => void handleListenWord()}
                    disabled={phase === "recording" || phase === "checking"}
                  >
                    {speakingTag === "word" ? "Playing…" : "Listen"}
                  </button>
                  <button
                    type="button"
                    className="quiet-button"
                    aria-pressed={showGuide}
                    onClick={toggleGuide}
                  >
                    Pronunciation guide: {showGuide ? "On" : "Off"}
                  </button>
                </div>
              </div>

              {phase !== "feedback" ? (
                <>
                  <p className="prompt-hint">
                    {isReviewTurn ? "Let's try this one again — what does it mean?" : "What does it mean?"}
                  </p>
                  {retryNote ? (
                    <p className="key-notice fade-in" role="status">
                      {retryNote}
                    </p>
                  ) : null}
                </>
              ) : grade ? (
                <div className="feedback-block fade-in">
                  <div className="verdict-row">
                    <span
                      className="verdict-label"
                      data-verdict={grade.verdict}
                    >
                      {verdictLabel(grade.verdict)}
                    </span>
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => void handleReplayFeedback()}
                    >
                      {speakingTag === "feedback" ? "Playing…" : "Hear feedback"}
                    </button>
                  </div>

                  <p className="verdict-feedback">{grade.feedback}</p>

                  <div className="definition-block">
                    <p className="definition-text">{currentWord.definition}.</p>
                    <p className="example-text">{currentWord.example}</p>
                    {!grade.pronunciation_ok ? (
                      <p className="note-line">
                        Pronunciation check: tap Listen to hear{" "}
                        {currentWord.word} again.
                      </p>
                    ) : null}
                    {grade.transcript ? (
                      <p className="note-line">
                        Heard: &ldquo;{grade.transcript}&rdquo;
                      </p>
                    ) : null}
                    {grade.requeued ? (
                      <p className="note-line">
                        This word will return later in this run.
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>

        <div className="controls">
          {phase === "feedback" ? (
            <button
              type="button"
              className="mic-button"
              onClick={handleNext}
            >
              {queue.length === 1 && !grade?.requeued
                ? "Finish drill"
                : "Next word"}
            </button>
          ) : phase === "done" ? (
            <button
              type="button"
              className="mic-button"
              onClick={() => {
                if (onComplete) {
                  onComplete(runWords);
                } else {
                  initRun();
                }
              }}
            >
              {onComplete ? "Enter the scene" : "Start another drill"}
            </button>
          ) : (
            <button
              type="button"
              className="mic-button"
              data-recording={phase === "recording"}
              aria-pressed={phase === "recording"}
              disabled={
                keyMissing || phase === "requesting" || phase === "checking"
              }
              onPointerDown={handleMicPointerDown}
              onPointerUp={handleMicPointerRelease}
              onPointerCancel={handleMicPointerRelease}
              onContextMenu={(e) => e.preventDefault()}
              onClick={handleMicClick}
            >
              {keyMissing
                ? "Key not set"
                : phase === "requesting"
                  ? "Allow mic"
                  : phase === "recording"
                    ? "Release to send"
                    : phase === "checking"
                      ? "Checking…"
                      : retryNote
                        ? "Try again"
                        : "Hold to speak"}
            </button>
          )}
          <p className="status-line">{statusText}</p>
        </div>
      </main>
    </>
  );
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  extensionForMime,
  formatSeconds,
  selectRecordingFormat,
  stripMimeParams,
} from "@/lib/audio";
import { fetchWithTimeout } from "@/lib/http";
import {
  computeSceneOutcomeLine,
  computeSceneRank,
  computeStakeLine,
  getSceneBackdropPath,
  markTemplateUsed,
  pickNextTemplate,
  type SceneTemplate,
} from "@/lib/scenes";
import {
  duckAmbience,
  playLandedSound,
  playMissSound,
  resolveAmbienceKind,
  restoreAmbience,
  startAmbience,
  stopAmbience,
  unlockSfx,
} from "@/lib/sfx";
import {
  loadShowGuidePreference,
  recordSceneWordOutcome,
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

type TurnVerdict =
  | "landed"
  | "wrong_use"
  | "no_word"
  | "not_an_answer"
  | "gibberish";

interface Exchange {
  speaker: "character" | "player";
  text: string;
}

const MAX_RECORDING_SECONDS = 28;
const MAX_RECORDING_MS = MAX_RECORDING_SECONDS * 1000;
const MIN_AUDIO_BYTES = 500;
const HOLD_THRESHOLD_MS = 350;

const INITIAL_STANDING = 50;
const STANDING_GAIN_LANDED = 15;
const STANDING_LOSS_FIRST = 15;
const STANDING_LOSS_SECOND = 20;
const STANDING_LOSS_STUCK = 10;
const FREE_RETRIES_PER_WORD = 2;

const SILENT_AUDIO_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

interface SceneProps {
  apiKeyConfigured: boolean;
  words: WordEntry[];
  onRestart: () => void;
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

export function Scene({
  apiKeyConfigured,
  words,
  onRestart,
  onOpenWords,
}: SceneProps) {
  const [template, setTemplate] = useState<SceneTemplate | null>(null);
  const [opening, setOpening] = useState("");
  const [firstQuestion, setFirstQuestion] = useState("");
  const [reaction, setReaction] = useState<string | null>(null);
  const [currentQuestion, setCurrentQuestion] = useState("");
  const [landedWords, setLandedWords] = useState<string[]>([]);
  const [currentTarget, setCurrentTarget] = useState<string>(
    words[0]?.word ?? ""
  );
  const [stalledTurns, setStalledTurns] = useState(0);
  const [noWordMisses, setNoWordMisses] = useState(0);
  const [wordRetries, setWordRetries] = useState(0);
  const [skippedWords, setSkippedWords] = useState<string[]>([]);
  const [standing, setStanding] = useState(INITIAL_STANDING);
  const [lastDelta, setLastDelta] = useState<number | null>(null);
  const [lastOutcome, setLastOutcome] = useState<
    "neutral" | "hit" | "miss" | "lost"
  >("neutral");
  const [lastVerdict, setLastVerdict] = useState<TurnVerdict | null>(null);
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [phase, setPhase] = useState<ScenePhase>("loading");
  const [remainingMs, setRemainingMs] = useState(MAX_RECORDING_MS);
  const [error, setError] = useState<string | null>(null);
  const [keyMissing, setKeyMissing] = useState(!apiKeyConfigured);
  const [isPlayingLine, setIsPlayingLine] = useState(false);
  const [turnKey, setTurnKey] = useState(0);
  const [showGuide, setShowGuide] = useState(true);

  const exchangesRef = useRef<Exchange[]>([]);
  const spokenLinesRef = useRef<string[]>([]);
  const currentAudioUrlRef = useRef<string | null>(null);
  const audioUrlQuestionRef = useRef<string>("");
  const ttsAbortRef = useRef<AbortController | null>(null);
  const ttsSeqRef = useRef(0);
  const isSubmittingRef = useRef(false);
  const shortTapCountRef = useRef(0);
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
  const recordStartedAtRef = useRef(0);
  const initStartedRef = useRef(false);

  const wordMapRef = useRef<Map<string, WordEntry>>(new Map());
  useEffect(() => {
    const map = new Map<string, WordEntry>();
    for (const w of words) map.set(w.word.toLowerCase(), w);
    wordMapRef.current = map;
  }, [words]);

  useEffect(() => {
    document.documentElement.dataset.surface = "scene";
    const meta = document.querySelector('meta[name="theme-color"]');
    const prevTheme = meta?.getAttribute("content");
    meta?.setAttribute("content", "#edf1f2");
    setShowGuide(loadShowGuidePreference());

    return () => {
      delete document.documentElement.dataset.surface;
      delete document.documentElement.dataset.scene;
      if (meta && prevTheme) meta.setAttribute("content", prevTheme);
    };
  }, []);

  useEffect(() => {
    if (!template) return;
    document.documentElement.dataset.scene = template.id;
  }, [template]);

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

  const revokeCurrentAudio = useCallback(() => {
    if (currentAudioUrlRef.current) {
      URL.revokeObjectURL(currentAudioUrlRef.current);
      currentAudioUrlRef.current = null;
    }
    audioUrlQuestionRef.current = "";
  }, []);

  const cancelInFlightTts = useCallback(() => {
    ttsSeqRef.current += 1;
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort();
      ttsAbortRef.current = null;
    }
    if (audioRef.current) {
      audioRef.current.pause();
    }
    setIsPlayingLine(false);
  }, []);

  const ensureWarmStream = useCallback(async (): Promise<MediaStream> => {
    if (isStreamLive(streamRef.current)) return streamRef.current;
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
      // Quiet prewarm: fallback prompts on first hold.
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
          // Ignore teardown errors.
        }
      }
      stopWarmStream();
      stopAmbience();
      cancelInFlightTts();
      revokeCurrentAudio();
    };
  }, [cancelInFlightTts, clearTimers, revokeCurrentAudio, stopWarmStream]);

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

  const playUrl = useCallback(
    async (url: string) => {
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

  const speakLine = useCallback(
    async (
      text: string,
      speaker: string,
      opts?: { standingLevel?: number; forQuestion?: string }
    ) => {
      cancelInFlightTts();
      const seq = ttsSeqRef.current;
      const controller = new AbortController();
      ttsAbortRef.current = controller;

      // Subtle mood-driven prosody on bulbul:v4-flash (standing <=25 faster/tense, >=75 warmer/measured).
      const level = opts?.standingLevel ?? INITIAL_STANDING;
      const pace = level <= 25 ? 1.1 : level >= 75 ? 0.96 : 1.02;
      const pitch = level <= 25 ? 0.06 : level >= 75 ? -0.02 : 0;

      try {
        const res = await fetchWithTimeout(
          "/api/tts",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              text,
              speaker,
              language_code: "en-IN",
              pace,
              pitch,
            }),
          },
          15000
        );
        if (!res.ok || seq !== ttsSeqRef.current || !mountedRef.current) return;
        const blob = await res.blob();
        if (seq !== ttsSeqRef.current || !mountedRef.current) return;
        revokeCurrentAudio();
        const url = URL.createObjectURL(blob);
        currentAudioUrlRef.current = url;
        audioUrlQuestionRef.current = opts?.forQuestion ?? text;
        await playUrl(url);
      } catch {
        // Text is already visible on screen; replay button stays available.
      } finally {
        if (ttsAbortRef.current === controller) {
          ttsAbortRef.current = null;
        }
      }
    },
    [cancelInFlightTts, playUrl, revokeCurrentAudio]
  );

  const prepareScene = useCallback(async () => {
    if (!apiKeyConfigured) {
      setKeyMissing(true);
      setPhase("error");
      return;
    }

    prewarmMicQuietly();
    cancelInFlightTts();
    revokeCurrentAudio();
    setPhase("loading");
    setError(null);
    setReaction(null);
    setLandedWords([]);
    setSkippedWords([]);
    setStalledTurns(0);
    setNoWordMisses(0);
    setWordRetries(0);
    setStanding(INITIAL_STANDING);
    setLastDelta(null);
    setLastOutcome("neutral");
    setLastVerdict(null);
    setLastTranscript(null);
    setRemainingMs(MAX_RECORDING_MS);
    exchangesRef.current = [];
    spokenLinesRef.current = [];
    shortTapCountRef.current = 0;
    isSubmittingRef.current = false;

    if (words.length === 0) {
      setError("No target words were loaded for this scene.");
      setPhase("error");
      return;
    }

    const chosenTemplate = pickNextTemplate();
    setTemplate(chosenTemplate);

    try {
      const startRes = await fetchWithTimeout(
        "/api/scene/start",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            templateId: chosenTemplate.id,
            words: words.map((w) => ({ word: w.word, definition: w.definition })),
          }),
        },
        18000
      );
      const payload = (await startRes.json().catch(() => null)) as
        | Record<string, unknown>
        | null;

      if (!mountedRef.current) return;

      if (!startRes.ok) {
        if (
          payload?.error === "scene_keys_not_set" ||
          payload?.error === "gemini_key_not_set" ||
          payload?.error === "key_not_set"
        ) {
          setKeyMissing(true);
        }
        const msg =
          typeof payload?.message === "string"
            ? payload.message
            : `Scene setup failed (HTTP ${startRes.status}).`;
        throw new Error(msg);
      }

      const resolvedTemplate =
        (payload?.template as SceneTemplate) ?? chosenTemplate;
      const openText =
        typeof payload?.opening === "string"
          ? payload.opening
          : resolvedTemplate.setting;
      const qText =
        typeof payload?.firstQuestion === "string"
          ? payload.firstQuestion
          : "Tell me honestly, what do you make of this?";
      const target =
        typeof payload?.targetWord === "string"
          ? payload.targetWord
          : words[0]?.word ?? "";

      setTemplate(resolvedTemplate);
      setOpening(openText);
      setFirstQuestion(qText);
      setCurrentQuestion(qText);
      setCurrentTarget(target);

      // Pre-generate the opening line audio so Begin scene speaks instantaneously.
      try {
        const ttsRes = await fetchWithTimeout(
          "/api/tts",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              text: qText,
              speaker: resolvedTemplate.speaker,
              language_code: "en-IN",
              pace: 1.02,
            }),
          },
          15000
        );
        if (ttsRes.ok) {
          const blob = await ttsRes.blob();
          if (mountedRef.current) {
            revokeCurrentAudio();
            currentAudioUrlRef.current = URL.createObjectURL(blob);
            audioUrlQuestionRef.current = qText;
          }
        }
      } catch {
        // Non-fatal: still enters scene cleanly.
      }

      markTemplateUsed(resolvedTemplate.id);
      setPhase("ready");
    } catch (err) {
      if (mountedRef.current) {
        setError(
          err instanceof Error ? err.message : "Could not open the scene."
        );
        setPhase("error");
      }
    }
  }, [apiKeyConfigured, cancelInFlightTts, prewarmMicQuietly, revokeCurrentAudio, words]);

  useEffect(() => {
    if (initStartedRef.current) return;
    initStartedRef.current = true;
    void prepareScene();
  }, [prepareScene]);

  const handleBeginScene = () => {
    if (!template) return;
    unlockAudio();
    prewarmMicQuietly();
    startAmbience(resolveAmbienceKind(template.id));
    exchangesRef.current = [{ speaker: "character", text: firstQuestion }];
    spokenLinesRef.current = [firstQuestion];
    setTurnKey((k) => k + 1);
    setPhase("playing");
    if (currentAudioUrlRef.current && audioUrlQuestionRef.current === firstQuestion) {
      void playUrl(currentAudioUrlRef.current);
    } else {
      void speakLine(firstQuestion, template.speaker, {
        standingLevel: INITIAL_STANDING,
        forQuestion: firstQuestion,
      });
    }
  };

  const applyStandingLoss = useCallback(
    (verdict: TurnVerdict, nextReaction: string, nextQ: string) => {
      playMissSound();
      const delta =
        noWordMisses === 0 ? STANDING_LOSS_FIRST : STANDING_LOSS_SECOND;
      const nextStanding = Math.max(0, standing - delta);

      setStanding(nextStanding);
      setLastDelta(-delta);
      setNoWordMisses((n) => n + 1);
      setStalledTurns((s) => s + 1);
      setLastVerdict(verdict);
      setReaction(nextReaction);
      revokeCurrentAudio();

      if (nextStanding <= 0) {
        setLastOutcome("lost");
        stopWarmStream();
        stopAmbience();
        setPhase("lost");
        if (template) {
          void speakLine("Thanks for your time.", template.speaker, {
            standingLevel: 0,
            forQuestion: "Thanks for your time.",
          });
        }
        return;
      }

      setLastOutcome("miss");
      setCurrentQuestion(nextQ);
      setTurnKey((k) => k + 1);
      setPhase("playing");
      if (template) {
        void speakLine(`${nextReaction} ${nextQ}`.trim(), template.speaker, {
          standingLevel: nextStanding,
          forQuestion: nextQ,
        });
      }
    },
    [noWordMisses, revokeCurrentAudio, speakLine, standing, stopWarmStream, template]
  );

  const handleTurnSubmit = useCallback(
    async (blob: Blob, rawMime: string, wasTimeout: boolean) => {
      if (!template || isSubmittingRef.current) return;
      isSubmittingRef.current = true;

      try {
        if (wasTimeout) {
          shortTapCountRef.current = 0;
          if (mountedRef.current) {
            applyStandingLoss(
              "gibberish",
              "Time is up — I am waiting on a real answer.",
              currentQuestion
            );
          }
          return;
        }

        const cleanMime = stripMimeParams(rawMime || blob.type) || "audio/webm";
        const ext = extensionForMime(cleanMime);
        const filename = `recording.${ext}`;

        if (blob.size < MIN_AUDIO_BYTES) {
          if (shortTapCountRef.current === 0) {
            shortTapCountRef.current = 1;
            if (mountedRef.current) {
              setError("Hold the button a moment longer while speaking — no penalty.");
              setPhase("playing");
            }
            return;
          }
          shortTapCountRef.current = 0;
          if (mountedRef.current) {
            applyStandingLoss(
              "gibberish",
              "I didn't hear anything just now.",
              currentQuestion
            );
          }
          return;
        }

        shortTapCountRef.current = 0;

        // 1. Speech to text (Sarvam saaras:v4)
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
          setError(
            typeof sttPayload?.message === "string"
              ? sttPayload.message
              : `Transcription failed (HTTP ${sttRes.status}).`
          );
          setPhase("playing");
          return;
        }

        const transcript =
          typeof sttPayload?.transcript === "string"
            ? sttPayload.transcript.trim()
            : "";

        setLastTranscript(transcript || null);

        // Compute the next target word from the unlanded, non-skipped pool.
        const remainingAfterThis = words
          .map((w) => w.word)
          .filter(
            (w) =>
              w.toLowerCase() !== currentTarget.toLowerCase() &&
              !landedWords.some((lw) => lw.toLowerCase() === w.toLowerCase()) &&
              !skippedWords.some((sw) => sw.toLowerCase() === w.toLowerCase())
          );
        const nextTargetIfLanded = remainingAfterThis[0] ?? "";

        // 2. ONE turn call (sarvam-105b-conversations primary, gemini-3.5-flash-lite fallback)
        const turnRes = await fetchWithTimeout(
          "/api/scene/turn",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              templateId: template.id,
              sixWords: words.map((w) => ({
                word: w.word,
                definition: w.definition,
              })),
              landedWords,
              currentTarget,
              nextTarget: nextTargetIfLanded,
              lastFourExchanges: exchangesRef.current.slice(-4),
              lastQuestion: currentQuestion,
              lastThreeLines: spokenLinesRef.current.slice(-3),
              transcript,
              stalledTurns,
            }),
          },
          18000
        );
        const turnPayload = (await turnRes.json().catch(() => null)) as
          | Record<string, unknown>
          | null;

        if (!mountedRef.current) return;

        if (!turnRes.ok) {
          if (
            turnPayload?.error === "scene_keys_not_set" ||
            turnPayload?.error === "key_not_set"
          ) {
            setKeyMissing(true);
          }
          setError(
            typeof turnPayload?.message === "string"
              ? turnPayload.message
              : `Turn evaluation failed (HTTP ${turnRes.status}).`
          );
          setPhase("playing");
          return;
        }

        const verdict: TurnVerdict =
          turnPayload?.verdict === "landed" ||
          turnPayload?.verdict === "wrong_use" ||
          turnPayload?.verdict === "no_word" ||
          turnPayload?.verdict === "not_an_answer" ||
          turnPayload?.verdict === "gibberish"
            ? turnPayload.verdict
            : "no_word";
        const nextReaction =
          typeof turnPayload?.reaction === "string"
            ? turnPayload.reaction.trim()
            : "";
        const nextQ =
          typeof turnPayload?.nextQuestion === "string"
            ? turnPayload.nextQuestion.trim()
            : currentQuestion;

        exchangesRef.current = [
          ...exchangesRef.current,
          { speaker: "player" as const, text: transcript || "(silence)" },
          {
            speaker: "character" as const,
            text: `${nextReaction} ${nextQ}`.trim(),
          },
        ].slice(-8);
        spokenLinesRef.current = [...spokenLinesRef.current, nextQ].slice(-6);
        setError(null);
        revokeCurrentAudio();

        // ONLY "landed" advances the counter, fills the chip, drops it from the pool, and gives +15 standing.
        if (verdict === "landed") {
          playLandedSound();
          const currentEntry = wordMapRef.current.get(currentTarget.toLowerCase());
          if (currentEntry) {
            recordSceneWordOutcome(currentEntry.id, "landed");
          }
          const alreadyLanded = landedWords.some(
            (lw) => lw.toLowerCase() === currentTarget.toLowerCase()
          );
          const nextLanded = alreadyLanded
            ? landedWords
            : [...landedWords, currentTarget];
          const nextStanding = Math.min(100, standing + STANDING_GAIN_LANDED);

          setLandedWords(nextLanded);
          setStanding(nextStanding);
          setLastDelta(STANDING_GAIN_LANDED);
          setNoWordMisses(0);
          setWordRetries(0);
          setStalledTurns(0);
          setLastOutcome("hit");
          setLastVerdict("landed");
          setReaction(nextReaction);

          if (remainingAfterThis.length === 0 || nextLanded.length >= words.length) {
            stopWarmStream();
            stopAmbience();
            setPhase("done");
            void speakLine(`${nextReaction} Well played.`.trim(), template.speaker, {
              standingLevel: nextStanding,
              forQuestion: "You held the room.",
            });
            return;
          }

          setCurrentTarget(nextTargetIfLanded);
          setCurrentQuestion(nextQ);
          setTurnKey((k) => k + 1);
          setPhase("playing");
          void speakLine(`${nextReaction} ${nextQ}`.trim(), template.speaker, {
            standingLevel: nextStanding,
            forQuestion: nextQ,
          });
          return;
        }

        // "no_word" or "gibberish": no advance, -15 first time, -20 second.
        if (verdict === "no_word" || verdict === "gibberish") {
          applyStandingLoss(verdict, nextReaction, nextQ);
          return;
        }

        // "not_an_answer" or "wrong_use": two free retries on the word, then -10 standing and move on.
        playMissSound();
        setStalledTurns((s) => s + 1);
        setLastVerdict(verdict);
        setReaction(nextReaction);

        if (wordRetries < FREE_RETRIES_PER_WORD) {
          setWordRetries((r) => r + 1);
          setLastDelta(0);
          setLastOutcome("miss");
          setCurrentQuestion(nextQ);
          setTurnKey((k) => k + 1);
          setPhase("playing");
          void speakLine(`${nextReaction} ${nextQ}`.trim(), template.speaker, {
            standingLevel: standing,
            forQuestion: nextQ,
          });
          return;
        }

        // Third failed attempt on this word: -10 standing, do NOT fill the chip, move to the next word.
        const nextStanding = Math.max(0, standing - STANDING_LOSS_STUCK);
        setStanding(nextStanding);
        setLastDelta(-STANDING_LOSS_STUCK);
        setWordRetries(0);
        setNoWordMisses(0);

        if (nextStanding <= 0) {
          setLastOutcome("lost");
          stopWarmStream();
          stopAmbience();
          setPhase("lost");
          void speakLine("Thanks for your time.", template.speaker, {
            standingLevel: 0,
            forQuestion: "Thanks for your time.",
          });
          return;
        }

        const nextSkipped = skippedWords.some(
          (sw) => sw.toLowerCase() === currentTarget.toLowerCase()
        )
          ? skippedWords
          : [...skippedWords, currentTarget];
        setSkippedWords(nextSkipped);
        const skippedEntry = wordMapRef.current.get(currentTarget.toLowerCase());
        if (skippedEntry) {
          recordSceneWordOutcome(skippedEntry.id, "missed");
        }
        setLastOutcome("miss");

        if (!nextTargetIfLanded) {
          stopWarmStream();
          stopAmbience();
          setPhase("done");
          void speakLine(`${nextReaction} We are done here.`.trim(), template.speaker, {
            standingLevel: nextStanding,
            forQuestion: "Scene complete.",
          });
          return;
        }

        setCurrentTarget(nextTargetIfLanded);
        setCurrentQuestion(nextQ);
        setTurnKey((k) => k + 1);
        setPhase("playing");
        void speakLine(`${nextReaction} ${nextQ}`.trim(), template.speaker, {
          standingLevel: nextStanding,
          forQuestion: nextQ,
        });
      } catch (err) {
        if (mountedRef.current) {
          const msg =
            err instanceof Error && err.name === "RequestTimeoutError"
              ? err.message
              : "Network error while checking your reply. Please try again.";
          setError(msg);
          setPhase("playing");
        }
      } finally {
        isSubmittingRef.current = false;
      }
    },
    [
      applyStandingLoss,
      currentQuestion,
      currentTarget,
      landedWords,
      revokeCurrentAudio,
      skippedWords,
      speakLine,
      stalledTurns,
      standing,
      stopWarmStream,
      template,
      wordRetries,
      words,
    ]
  );

  const stopRecording = useCallback(
    (wasTimeout = false) => {
      clearTimers();
      timedOutRef.current = wasTimeout;
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        setPhase("checking");
        recorder.stop();
      } else {
        setPhase("playing");
      }
    },
    [clearTimers]
  );

  const startRecording = useCallback(async () => {
    setError(null);
    timedOutRef.current = false;
    cancelInFlightTts();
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
      restoreAmbience();
      mediaRecorderRef.current = null;
      if (mountedRef.current) {
        setError("Recording stopped unexpectedly. Please try again.");
        setPhase("playing");
      }
    };

    recorder.onstop = () => {
      clearTimers();
      restoreAmbience();
      const wasTimeout = timedOutRef.current;
      timedOutRef.current = false;
      const recordedMime = recorder.mimeType || chosenMime || "audio/webm";
      const blob = new Blob(chunksRef.current, { type: recordedMime });
      chunksRef.current = [];
      mediaRecorderRef.current = null;

      if (mountedRef.current) {
        setPhase("checking");
        void handleTurnSubmit(blob, recordedMime, wasTimeout);
      }
    };

    // Duck only once capability checks and recorder init succeed, immediately before capture.
    duckAmbience();
    try {
      recorder.start();
    } catch {
      clearTimers();
      restoreAmbience();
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
  }, [cancelInFlightTts, clearTimers, ensureWarmStream, handleTurnSubmit, stopRecording, unlockAudio]);

  const handleMicPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (keyMissing || phase === "requesting" || phase === "checking") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;

    if (phase === "recording") {
      stopRecording(false);
      return;
    }

    pointerDownRef.current = true;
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
    if (Date.now() - recordStartedAtRef.current >= HOLD_THRESHOLD_MS) {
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

  const currentWordEntry =
    wordMapRef.current.get(currentTarget.toLowerCase()) ?? null;
  const landedCount = landedWords.length;
  const progressFraction =
    phase === "done"
      ? 1
      : Math.min(1, landedCount / Math.max(words.length, 1));

  const topLabel =
    phase === "loading" || phase === "ready" || phase === "error"
      ? template?.title ?? "Scene"
      : `${template?.title ?? "Scene"} · ${landedCount} of ${words.length}`;

  const remainingSecs = Math.ceil(remainingMs / 1000);
  const timerPercent = Math.max(
    0,
    Math.min(100, (remainingMs / MAX_RECORDING_MS) * 100)
  );
  const isLowStanding = standing <= 25;
  const moodLine = template
    ? computeMood(template.character, standing, lastOutcome)
    : "Listening";
  const stakeLine = template
    ? computeStakeLine(template.id, landedCount, words.length, phase === "lost")
    : "";

  const showHud =
    phase === "playing" ||
    phase === "requesting" ||
    phase === "recording" ||
    phase === "checking";

  const statusText =
    phase === "loading"
      ? "Opening the room…"
      : phase === "ready"
        ? "Ready when you are."
        : phase === "requesting"
          ? "Opening microphone…"
          : phase === "recording"
            ? `${formatSeconds(remainingSecs)} left`
            : phase === "checking"
              ? "Listening back…"
              : phase === "done" || phase === "lost"
                ? `${landedCount} of ${words.length} words landed.`
                : "Hold to answer out loud, release to send.";

  const backdropVisible = Boolean(template) && phase !== "loading";
  const backdropUrl = template ? getSceneBackdropPath(template.id) : null;

  return (
    <>
      {backdropUrl ? (
        <div
          className="scene-backdrop"
          data-visible={backdropVisible}
          aria-hidden="true"
        >
          <div
            className="scene-backdrop-photo"
            style={{ backgroundImage: `url("${backdropUrl}")` }}
          />
          <div className="scene-backdrop-scrim" />
        </div>
      ) : null}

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
            <div className="topbar-right">
              {onOpenWords ? (
                <button
                  type="button"
                  className="header-link"
                  onClick={() => {
                    cancelInFlightTts();
                    stopAmbience();
                    onOpenWords();
                  }}
                >
                  Your words
                </button>
              ) : null}
              <span className="step-label">{topLabel}</span>
            </div>
          </header>

          {showHud && template ? (
            <div className="scene-hud">
              <div className="standing-row">
                <div className="mood-stack">
                  <p className="mood-text" data-low={isLowStanding}>
                    {moodLine}
                  </p>
                  <p className="stake-line">{stakeLine}</p>
                </div>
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
                  <span className="standing-value">
                    {standing}
                    {lastDelta !== null && lastDelta !== 0 ? (
                      <span
                        className="delta-tag"
                        data-negative={lastDelta < 0}
                      >
                        {lastDelta > 0 ? `+${lastDelta}` : lastDelta}
                      </span>
                    ) : null}
                  </span>
                </div>
              </div>

              <div className="word-scoreboard" aria-label="Target words">
                {words.map((w) => {
                  const isLanded = landedWords.some(
                    (lw) => lw.toLowerCase() === w.word.toLowerCase()
                  );
                  const isSkipped = skippedWords.some(
                    (sw) => sw.toLowerCase() === w.word.toLowerCase()
                  );
                  const isActive =
                    !isLanded &&
                    !isSkipped &&
                    currentTarget.toLowerCase() === w.word.toLowerCase();
                  const state = isLanded
                    ? "used"
                    : isActive
                      ? "active"
                      : isSkipped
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
              <strong>Key not set.</strong> Add <code>SARVAM_API_KEY</code> (and
              optionally <code>GEMINI_API_KEY</code> as fallback) to your
              environment and reload.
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
            </div>
          ) : phase === "ready" && template ? (
            <div className="transcript-block fade-in">
              <p className="character-label">
                {template.character} · {template.role}
              </p>
              <p className="transcript-text">{opening}</p>
              {template.stake ? (
                <p className="prompt-hint">{template.stake}</p>
              ) : null}
              <p className="note-line">
                Land all {words.length} words by answering in character. Keep standing above zero.
              </p>
            </div>
          ) : (phase === "lost" || phase === "done") && template ? (
            <div className="result-card fade-in" role="region" aria-label="Scene result">
              <div className="result-card-top">
                <div>
                  <p className="character-label">
                    {template.title} · {template.character}
                  </p>
                  <p className="stake-line">{stakeLine}</p>
                </div>
                <div
                  className="rank-badge"
                  data-lost={phase === "lost"}
                  aria-label={`Rank ${computeSceneRank(landedCount, words.length, standing, phase === "lost")}`}
                >
                  <span className="rank-label">Rank</span>
                  <span className="rank-letter">
                    {computeSceneRank(
                      landedCount,
                      words.length,
                      standing,
                      phase === "lost"
                    )}
                  </span>
                </div>
              </div>

              <p className="transcript-text result-outcome">
                {computeSceneOutcomeLine(
                  template.id,
                  landedCount,
                  words.length,
                  phase === "lost"
                )}
              </p>

              {reaction && phase === "done" ? (
                <p className="cover-line">{reaction}</p>
              ) : null}

              <div className="result-chips" aria-label="Word results">
                {words.map((w) => {
                  const isLanded = landedWords.some(
                    (lw) => lw.toLowerCase() === w.word.toLowerCase()
                  );
                  return (
                    <span
                      key={w.id}
                      className="word-chip"
                      data-state={isLanded ? "used" : "missed"}
                    >
                      {w.word}
                    </span>
                  );
                })}
              </div>

              <p className="result-stats">
                {landedCount} of {words.length} words landed · Standing {standing}
              </p>
            </div>
          ) : template ? (
            <div key={turnKey} className="transcript-block fade-in">
              <p className="character-label">
                {template.character} · {template.role}
              </p>

              {reaction ? (
                <p className="cover-line fade-in">{reaction}</p>
              ) : null}

              <p className="transcript-text">{currentQuestion}</p>

              <div className="word-actions">
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => {
                    if (
                      currentAudioUrlRef.current &&
                      audioUrlQuestionRef.current === currentQuestion
                    ) {
                      void playUrl(currentAudioUrlRef.current);
                    } else {
                      void speakLine(currentQuestion, template.speaker, {
                        standingLevel: standing,
                        forQuestion: currentQuestion,
                      });
                    }
                  }}
                  disabled={phase === "recording" || phase === "checking"}
                >
                  {isPlayingLine ? "Playing…" : "Replay line"}
                </button>
                {showGuide && currentWordEntry?.devanagari ? (
                  <span className="target-cue">
                    <strong>{currentTarget}</strong>
                    <span className="target-devanagari" lang="hi">
                      {currentWordEntry.devanagari}
                    </span>
                  </span>
                ) : null}
              </div>

              {lastVerdict && lastVerdict !== "landed" && lastTranscript ? (
                <p className="note-line">
                  Heard: &ldquo;{lastTranscript}&rdquo;
                </p>
              ) : null}
              {wordRetries > 0 &&
              (lastVerdict === "not_an_answer" || lastVerdict === "wrong_use") ? (
                <p className="note-line retry-hint">
                  {FREE_RETRIES_PER_WORD - wordRetries > 0
                    ? `${FREE_RETRIES_PER_WORD - wordRetries} free retry left on "${currentTarget}".`
                    : `Next miss on "${currentTarget}" costs -${STANDING_LOSS_STUCK} standing and moves on.`}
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
                    ? "Listening back…"
                    : lastVerdict && lastVerdict !== "landed"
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

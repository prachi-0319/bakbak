"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchWithTimeout } from "@/lib/http";
import {
  clampWordCount,
  classifyWord,
  DEFAULT_WORD_COUNT,
  formatLastSeen,
  getMissCount,
  loadProgress,
  pickShakiestWords,
  WORDS,
  type ProgressMap,
  type WordEntry,
} from "@/lib/words";

interface YourWordsProps {
  apiKeyConfigured: boolean;
  wordCount?: number;
  onBack: () => void;
  onPracticeShaky: (words: WordEntry[]) => void;
}

export function YourWords({
  apiKeyConfigured,
  wordCount = DEFAULT_WORD_COUNT,
  onBack,
  onPracticeShaky,
}: YourWordsProps) {
  const safeCount = clampWordCount(wordCount);
  const [progress, setProgress] = useState<ProgressMap>({});
  const [openId, setOpenId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const ttsSeqRef = useRef(0);
  const cacheRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    setProgress(loadProgress());
  }, []);

  const stopAudio = useCallback(() => {
    ttsSeqRef.current += 1;
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort();
      ttsAbortRef.current = null;
    }
    const el = audioRef.current;
    if (el) {
      el.pause();
      el.currentTime = 0;
      el.removeAttribute("src");
      try {
        el.load();
      } catch {
        // Ignore teardown errors.
      }
    }
    setPlayingId(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const cache = cacheRef.current;
    return () => {
      mountedRef.current = false;
      ttsSeqRef.current += 1;
      if (ttsAbortRef.current) {
        ttsAbortRef.current.abort();
        ttsAbortRef.current = null;
      }
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute("src");
      }
      for (const url of cache.values()) {
        URL.revokeObjectURL(url);
      }
      cache.clear();
    };
  }, []);

  const speakWord = useCallback(
    async (entry: WordEntry) => {
      if (!apiKeyConfigured) return;
      stopAudio();
      setError(null);
      const seq = ttsSeqRef.current;
      const controller = new AbortController();
      ttsAbortRef.current = controller;

      try {
        setPlayingId(entry.id);
        let url = cacheRef.current.get(entry.id);
        if (!url) {
          const res = await fetchWithTimeout(
            "/api/tts",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              signal: controller.signal,
              body: JSON.stringify({
                text: entry.word,
                language_code: "en-IN",
              }),
            },
            15000
          );
          if (!res.ok || seq !== ttsSeqRef.current || !mountedRef.current) {
            if (seq === ttsSeqRef.current && mountedRef.current) {
              setPlayingId(null);
            }
            return;
          }
          const blob = await res.blob();
          if (seq !== ttsSeqRef.current || !mountedRef.current) return;
          url = URL.createObjectURL(blob);
          cacheRef.current.set(entry.id, url);
        }

        if (!audioRef.current) {
          const el = new Audio();
          el.addEventListener("ended", () => {
            if (mountedRef.current) setPlayingId(null);
          });
          el.addEventListener("error", () => {
            if (mountedRef.current) setPlayingId(null);
          });
          audioRef.current = el;
        }
        const el = audioRef.current;
        el.pause();
        el.currentTime = 0;
        el.src = url;
        await el.play();
      } catch {
        if (seq === ttsSeqRef.current && mountedRef.current) {
          setPlayingId(null);
          setError("Could not play audio for that word.");
        }
      } finally {
        if (ttsAbortRef.current === controller) {
          ttsAbortRef.current = null;
        }
      }
    },
    [apiKeyConfigured, stopAudio]
  );

  const grouped = useMemo(() => {
    const solid: WordEntry[] = [];
    const shaky: WordEntry[] = [];
    const never: WordEntry[] = [];

    for (const w of WORDS) {
      const bucket = classifyWord(progress[w.id]);
      if (bucket === "solid") solid.push(w);
      else if (bucket === "shaky") shaky.push(w);
      else never.push(w);
    }

    shaky.sort((a, b) => getMissCount(progress[b.id]) - getMissCount(progress[a.id]));
    solid.sort((a, b) => (progress[b.id]?.lastSeen ?? 0) - (progress[a.id]?.lastSeen ?? 0));

    return { solid, shaky, never };
  }, [progress]);

  const handleRowClick = (entry: WordEntry) => {
    setOpenId((prev) => (prev === entry.id ? null : entry.id));
    void speakWord(entry);
  };

  const renderGroup = (
    title: string,
    items: WordEntry[],
    emptyHint: string
  ) => (
    <section className="vault-group" aria-label={title}>
      <div className="vault-group-header">
        <h2 className="character-label">{title}</h2>
        <span className="step-label">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p className="note-line vault-empty">{emptyHint}</p>
      ) : (
        <ul className="vault-list">
          {items.map((entry) => {
            const p = progress[entry.id];
            const isOpen = openId === entry.id;
            const misses = getMissCount(p);
            const right = p?.correctCount ?? 0;
            const lastSeenLabel = formatLastSeen(p?.lastSeen);

            return (
              <li key={entry.id} className="vault-item">
                <button
                  type="button"
                  className="vault-row-btn"
                  aria-expanded={isOpen}
                  onClick={() => handleRowClick(entry)}
                >
                  <span className="vault-word-line">
                    <span className="summary-word">{entry.word}</span>
                    {playingId === entry.id ? (
                      <span className="note-line">Playing…</span>
                    ) : null}
                  </span>
                  <span className="vault-meta">
                    {p && p.attempts > 0
                      ? `${right} right · ${misses} missed · ${lastSeenLabel}`
                      : "Not seen yet"}
                  </span>
                </button>
                {isOpen ? (
                  <div className="vault-detail fade-in">
                    <p className="definition-text">
                      {entry.definition}.{" "}
                      <span className="target-devanagari" lang="hi">
                        {entry.devanagari}
                      </span>
                    </p>
                    <p className="example-text">{entry.example}</p>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );

  return (
    <main className="shell vault-shell">
      <div>
        <header className="topbar">
          <h1 className="brand">BAKBAK</h1>
          <button
            type="button"
            className="header-link"
            onClick={() => {
              stopAudio();
              onBack();
            }}
          >
            Back
          </button>
        </header>

        <div className="vault-summary fade-in">
          <p className="transcript-text vault-headline">
            {grouped.solid.length} of {WORDS.length} solid
          </p>
          <p className="note-line">
            Tap any word to hear it and read its meaning. Stored locally on this
            device.
          </p>
          <button
            type="button"
            className="mic-button vault-cta"
            onClick={() => {
              stopAudio();
              onPracticeShaky(pickShakiestWords(progress, safeCount));
            }}
          >
            Practice {safeCount} shaky words
          </button>
          {error ? (
            <p className="error-text" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>

      <div className="vault-groups">
        {renderGroup(
          "Solid",
          grouped.solid,
          "No solid words yet — keep drilling and speaking them in scenes."
        )}
        {renderGroup(
          "Shaky",
          grouped.shaky,
          "No shaky words right now."
        )}
        {renderGroup(
          "Never used",
          grouped.never,
          "You have touched every word in the deck."
        )}
      </div>
    </main>
  );
}

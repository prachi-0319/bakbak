"use client";

import {
  clampWordCount,
  MAX_WORD_COUNT,
  MIN_WORD_COUNT,
} from "@/lib/words";

interface WordCountSetupProps {
  apiKeyConfigured: boolean;
  wordCount: number;
  onChange: (nextCount: number) => void;
  onStart: () => void;
  onOpenWords: () => void;
}

export function WordCountSetup({
  apiKeyConfigured,
  wordCount,
  onChange,
  onStart,
  onOpenWords,
}: WordCountSetupProps) {
  const safeCount = clampWordCount(wordCount);
  const canDecrease = safeCount > MIN_WORD_COUNT;
  const canIncrease = safeCount < MAX_WORD_COUNT;

  return (
    <main className="shell">
      <header className="topbar">
        <h1 className="brand">BAKBAK</h1>
        <button
          type="button"
          className="header-link"
          onClick={onOpenWords}
        >
          Your words
        </button>
      </header>

      <section className="stage setup-stage" aria-live="polite">
        {!apiKeyConfigured ? (
          <div className="key-notice fade-in" role="alert">
            <strong>Key not set.</strong> Add <code>SARVAM_API_KEY</code> to{" "}
            <code>.env</code> (or Vercel environment variables) and reload.
          </div>
        ) : null}

        <div className="setup-picker fade-in">
          <p className="character-label">Words this run</p>

          <div className="counter-row" role="group" aria-label="Number of words">
            <button
              type="button"
              className="counter-step"
              aria-label="Decrease word count"
              disabled={!canDecrease}
              onClick={() => onChange(clampWordCount(safeCount - 1))}
            >
              &minus;
            </button>

            <span
              className="counter-value"
              aria-live="polite"
              aria-atomic="true"
            >
              {safeCount}
            </span>

            <button
              type="button"
              className="counter-step"
              aria-label="Increase word count"
              disabled={!canIncrease}
              onClick={() => onChange(clampWordCount(safeCount + 1))}
            >
              +
            </button>
          </div>

          <p className="prompt-hint setup-copy">
            Drill them out loud, then use them in a spoken scene.
          </p>
          <p className="note-line">
            {MIN_WORD_COUNT} minimum &middot; {MAX_WORD_COUNT} maximum
          </p>
        </div>
      </section>

      <div className="controls">
        <button
          type="button"
          className="mic-button"
          disabled={!apiKeyConfigured}
          onClick={onStart}
        >
          {apiKeyConfigured ? `Start with ${safeCount} words` : "Key not set"}
        </button>
        <p className="status-line">Voice-first · No login required.</p>
      </div>
    </main>
  );
}

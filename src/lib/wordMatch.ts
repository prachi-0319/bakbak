export interface WordMatchResult {
  wordPresent: boolean;
  matchedToken: string | null;
}

const DIRECT_SUFFIXES =
  /^(?:s|es|ed|d|ing|ly|er|ers|est|ness|ity|ties|ment|ments|ally|ize|izes|ised|ized|izing|ise|al|ic|ical|ically|ation|ations|ive|ively|ous|ously|able|ible|y)?$/;

const STEM_SUFFIXES =
  /^(?:e|es|ed|d|ing|ion|ions|ive|ively|al|ally|i|ies|ied|ily|iness|ity|ty|ties|or|ors|er|ers|ation|ations|ize|ised|ized|izing|ous|ously|able|ible|y|ic|ical|ically|ness|ment)?$/;

const DOUBLE_CONSONANT_SUFFIXES = /^(?:ed|ing|er|ers|est|y)$/;

/**
 * Deterministic stem match verifying whether the target word (or a natural
 * inflected/derived form) appeared in the player's spoken transcript.
 */
export function matchTargetWordInTranscript(
  transcript: string,
  targetWord: string
): WordMatchResult {
  const cleanTarget = targetWord
    .trim()
    .toLowerCase()
    .replace(/[^a-z-]/g, "");

  if (!cleanTarget || !transcript.trim()) {
    return { wordPresent: false, matchedToken: null };
  }

  const tokens = transcript
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);

  // Strip silent final 'e', 'y', or 'ous' / 'ic' endings for natural morphology.
  const stems = new Set<string>();
  if (cleanTarget.length >= 5) {
    if (cleanTarget.endsWith("e") || cleanTarget.endsWith("y")) {
      stems.add(cleanTarget.slice(0, -1));
    }
    if (cleanTarget.endsWith("ous") && cleanTarget.length >= 7) {
      stems.add(cleanTarget.slice(0, -3));
    }
    if (cleanTarget.endsWith("ic") && cleanTarget.length >= 6) {
      stems.add(cleanTarget.slice(0, -2));
    }
    if (cleanTarget.endsWith("or") && cleanTarget.length >= 6) {
      // e.g. candor -> cand (matches candid/candidly? keep tight: require >=4 char stem)
      stems.add(cleanTarget.slice(0, -2));
    }
  }

  const lastChar = cleanTarget[cleanTarget.length - 1];
  const canDouble =
    cleanTarget.length >= 4 && /[bdfglmnprstz]/.test(lastChar);

  for (const tok of tokens) {
    // 1. Exact match
    if (tok === cleanTarget) {
      return { wordPresent: true, matchedToken: tok };
    }

    // 2. Target + common suffix (e.g. pragmatic -> pragmatically, frugal -> frugally/frugality)
    if (tok.startsWith(cleanTarget)) {
      const rest = tok.slice(cleanTarget.length);
      if (DIRECT_SUFFIXES.test(rest)) {
        return { wordPresent: true, matchedToken: tok };
      }
      if (
        canDouble &&
        rest.startsWith(lastChar) &&
        DOUBLE_CONSONANT_SUFFIXES.test(rest.slice(1))
      ) {
        return { wordPresent: true, matchedToken: tok };
      }
    }

    // 3. Stem + natural suffix (e.g. ameliorate -> ameliorating/amelioration, tenacious -> tenacity)
    for (const stem of stems) {
      if (stem.length >= 4 && tok.startsWith(stem)) {
        const rest = tok.slice(stem.length);
        // Avoid accidental short-stem false positives (e.g. "cand" matching "candy" or "candidate").
        if (cleanTarget.endsWith("or") && stem === cleanTarget.slice(0, -2)) {
          if (/^(or|ors|id|idly|idness)$/.test(rest)) {
            return { wordPresent: true, matchedToken: tok };
          }
          continue;
        }
        if (STEM_SUFFIXES.test(rest)) {
          return { wordPresent: true, matchedToken: tok };
        }
      }
    }
  }

  return { wordPresent: false, matchedToken: null };
}

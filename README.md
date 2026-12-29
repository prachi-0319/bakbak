# BAKBAK

A voice-first vocabulary game that runs in a mobile browser. You drill six GRE words out loud, then step into a spoken scene where you have to use all six words in real conversation while keeping the character's patience (standing) above zero.

**Live demo:** https://bakbak-pi.vercel.app

## Features

- **Voice drill (6 words):** Hold-to-speak definitions with Sarvam speech-to-text, generous JSON grading, spoken feedback, and a toggleable Devanagari pronunciation guide. Empty recordings, silence, and *"I don't know"* trigger a penalty-free retry.
- **Live spoken scenes (5 templates):** Job interview (Meera), market stall (Vikram), landlord (Kavya), doctor's visit (Dr. Roopa), and airline support call (Ishita). Each scene has its own pastel palette, stake, character voice, and Web Audio room ambience that ducks to near silence while you hold the mic.
- **Real stakes & pacing:** Target-word scoreboard chips, live mood line, standing meter (`50/100`), `+15` on `landed`, `-15`/`-20` on `no_word`/`gibberish`/timeout, two free retries on `not_an_answer`/`wrong_use` followed by `-10` standing and skip, 28-second shrinking record bar, warm `getUserMedia` stream, subtle Web Audio hit/miss tones, and a real loss state (`"Thanks for your time."`).
- **Mood-driven voice:** Character `bulbul:v4-flash` TTS adjusts pace and pitch subtly based on standing.
- **Hardened client/server pipeline:** Fetch timeouts (`AbortController`), in-flight TTS cancellation when recording starts, safe ambience duck/restore ordering, stale-replay protection, double-submit guard, and `localStorage` mastery progress (`bakbak_progress_v1`) with partial credit for `close` answers.

## Models Used

| Role | Model | Provider | Notes |
|---|---|---|---|
| Speech-to-Text | `saaras:v4` | Sarvam AI | REST `/speech-to-text`, `mode: "transcribe"`, `language_code: "unknown"` (iOS Safari `audio/mp4` + Chrome `audio/webm`) |
| Text-to-Speech | `bulbul:v4-flash` | Sarvam AI | REST `/text-to-speech`, MP3 output, dynamic `pace`/`pitch` per scene standing |
| Drill Grading | `sarvam-105b` | Sarvam AI | `/v2/chat/completions`, `json_object`, generous strict JSON verdict |
| Scene Dialogue & Judge (Primary) | `sarvam-105b-conversations` | Sarvam AI | Won 3-probe benchmark (see below); low latency & zero dead-end fallback |
| Scene Dialogue & Judge (Fallback) | `gemini-3.5-flash-lite` | Google Gemini | Automatic fallback when primary leaks a target word, repeats a line, returns invalid JSON, or errors |

*(Deprecated models such as `bulbul:v1`/`v2`, `sarvam-m`, `sarvam-30b`, and `gemini-2.5-flash` are not used.)*

### Scene Model Benchmark (3 identical probes)

| Model | Valid JSON < 2s | Avg latency | Verdict accuracy | Target leaks |
|---|---|---|---|---|
| `sarvam-105b-conversations` | **3 / 3** | **381 ms** | 2 / 3 (3/3 on `landed` at `temp: 0.3`) | 1 / 3 (auto-rescued by fallback) |
| `gemini-3.5-flash-lite` | 2 / 3 | 1912 ms | **3 / 3** | **0 / 3** |

Result: `sarvam-105b-conversations` runs as primary (`temperature: 0.3`) for snappy ~210–410 ms replies, and `gemini-3.5-flash-lite` serves as the automatic rescue fallback whenever Sarvam leaks a word, repeats a line, or fails.

## Environment Variables

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Set:

- `SARVAM_API_KEY` — required for STT, TTS, drill grading, and primary scene turns.
- `GEMINI_API_KEY` — optional fallback for scene turns/opening lines.

The app starts cleanly without keys and renders a visible **Key not set** state instead of crashing.

## Local Development

```bash
npm install
npm run dev
```

Open `http://localhost:3000` (or test the microphone standalone at `/mic-check`). Microphone capture in mobile browsers requires **HTTPS** (e.g., Vercel).

## Build & Verify

```bash
npm run typecheck
npm run build
npm run start
```

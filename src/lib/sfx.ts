export type AmbienceKind =
  | "market"
  | "cafe"
  | "workshop"
  | "interview"
  | "clinic"
  | "phone"
  | "stairwell";

// -28 dB under dialogue (~0.0398 linear gain); ducks to -80 dB (0.0001) while mic is held.
export const AMBIENCE_NORMAL_GAIN = Math.pow(10, -28 / 20);
export const AMBIENCE_DUCKED_GAIN = 0.0001;
const DUCK_TIME_S = 0.04;
const RESTORE_TIME_S = 0.26;

interface AmbienceInstance {
  kind: AmbienceKind;
  masterGain: GainNode;
  sources: Array<AudioScheduledSourceNode>;
  timers: number[];
  ducked: boolean;
  stopped: boolean;
}

let sharedCtx: AudioContext | null = null;
let activeAmbience: AmbienceInstance | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctx) return null;

  if (!sharedCtx) {
    try {
      sharedCtx = new Ctx();
    } catch {
      return null;
    }
  }
  return sharedCtx;
}

export function resolveAmbienceKind(templateId: string): AmbienceKind {
  if (templateId === "market") return "market";
  if (templateId === "job-interview") return "interview";
  if (templateId === "doctor") return "clinic";
  if (templateId === "phone-call") return "phone";
  if (templateId === "landlord") return "stairwell";
  return "cafe";
}

export function unlockSfx(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === "suspended") {
    void ctx.resume().catch(() => {
      // Ignore autoplay errors gracefully.
    });
  }
}

/** Clean, quiet high note when a target word lands correctly. */
export function playLandedSound(): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    if (ctx.state === "suspended") void ctx.resume();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(784, now); // G5

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.19);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + 0.21);
  } catch {
    // Non-fatal.
  }
}

/** Dull, quiet low note when a turn is missed or times out. */
export function playMissSound(): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    if (ctx.state === "suspended") void ctx.resume();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(185, now); // F#3
    osc.frequency.exponentialRampToValueAtTime(150, now + 0.18);

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(420, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.09, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + 0.24);
  } catch {
    // Non-fatal.
  }
}

function createNoiseBuffer(
  ctx: AudioContext,
  durationSeconds: number,
  brown: boolean
): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * durationSeconds));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);

  if (brown) {
    let last = 0;
    for (let i = 0; i < length; i += 1) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.0;
    }
  } else {
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
  }

  return buffer;
}

function scheduleLoopEvent(
  instance: AmbienceInstance,
  minMs: number,
  maxMs: number,
  fn: () => void
): void {
  const delay = minMs + Math.random() * (maxMs - minMs);
  const id = window.setTimeout(() => {
    if (instance.stopped || activeAmbience !== instance) return;
    fn();
    scheduleLoopEvent(instance, minMs, maxMs, fn);
  }, delay);
  instance.timers.push(id);
}

/**
 * Starts a single room-tone instance calibrated around -28 dB under dialogue.
 * Calling startAmbience stops any prior instance first so no nodes ever leak.
 */
export function startAmbience(kind: AmbienceKind): void {
  stopAmbience();
  const ctx = getAudioContext();
  if (!ctx || typeof window === "undefined") return;

  try {
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }

    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(AMBIENCE_DUCKED_GAIN, ctx.currentTime);
    masterGain.gain.exponentialRampToValueAtTime(
      AMBIENCE_NORMAL_GAIN,
      ctx.currentTime + 0.45
    );
    masterGain.connect(ctx.destination);

    const instance: AmbienceInstance = {
      kind,
      masterGain,
      sources: [],
      timers: [],
      ducked: false,
      stopped: false,
    };

    if (kind === "market") {
      // Low filtered noise bed + occasional distant crowd murmur blips.
      const bed = ctx.createBufferSource();
      bed.buffer = createNoiseBuffer(ctx, 4, true);
      bed.loop = true;

      const bedFilter = ctx.createBiquadFilter();
      bedFilter.type = "lowpass";
      bedFilter.frequency.setValueAtTime(280, ctx.currentTime);
      bedFilter.Q.setValueAtTime(0.7, ctx.currentTime);

      bed.connect(bedFilter);
      bedFilter.connect(masterGain);
      bed.start();
      instance.sources.push(bed);

      const blipBuffer = createNoiseBuffer(ctx, 0.45, false);
      scheduleLoopEvent(instance, 1800, 4600, () => {
        if (instance.ducked || instance.stopped) return;
        const src = ctx.createBufferSource();
        src.buffer = blipBuffer;
        const bp = ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(420 + Math.random() * 340, ctx.currentTime);
        bp.Q.setValueAtTime(2.5, ctx.currentTime);
        const env = ctx.createGain();
        const now = ctx.currentTime;
        env.gain.setValueAtTime(0.0001, now);
        env.gain.exponentialRampToValueAtTime(0.42, now + 0.08);
        env.gain.exponentialRampToValueAtTime(0.0001, now + 0.38);

        src.connect(bp);
        bp.connect(env);
        env.connect(masterGain);
        src.start(now);
        src.stop(now + 0.42);
      });
    } else if (kind === "cafe") {
      // Softer murmur + occasional delicate cup clink.
      const bed = ctx.createBufferSource();
      bed.buffer = createNoiseBuffer(ctx, 4, true);
      bed.loop = true;

      const bedFilter = ctx.createBiquadFilter();
      bedFilter.type = "lowpass";
      bedFilter.frequency.setValueAtTime(210, ctx.currentTime);
      bedFilter.Q.setValueAtTime(0.5, ctx.currentTime);

      const bedTrim = ctx.createGain();
      bedTrim.gain.setValueAtTime(0.72, ctx.currentTime);

      bed.connect(bedFilter);
      bedFilter.connect(bedTrim);
      bedTrim.connect(masterGain);
      bed.start();
      instance.sources.push(bed);

      scheduleLoopEvent(instance, 4500, 9000, () => {
        if (instance.ducked || instance.stopped) return;
        const now = ctx.currentTime;
        const f1 = ctx.createOscillator();
        const f2 = ctx.createOscillator();
        const env = ctx.createGain();

        f1.type = "sine";
        f2.type = "sine";
        f1.frequency.setValueAtTime(2650 + Math.random() * 200, now);
        f2.frequency.setValueAtTime(4180 + Math.random() * 300, now);

        env.gain.setValueAtTime(0.0001, now);
        env.gain.exponentialRampToValueAtTime(0.18, now + 0.006);
        env.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);

        f1.connect(env);
        f2.connect(env);
        env.connect(masterGain);

        f1.start(now);
        f2.start(now);
        f1.stop(now + 0.16);
        f2.stop(now + 0.16);
      });
    } else if (kind === "phone") {
      // Subtle band-limited phone-line noise floor (no harsh metallic ticks).
      const line = ctx.createBufferSource();
      line.buffer = createNoiseBuffer(ctx, 4, false);
      line.loop = true;

      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(1100, ctx.currentTime);
      bp.Q.setValueAtTime(1.1, ctx.currentTime);

      const trim = ctx.createGain();
      trim.gain.setValueAtTime(0.22, ctx.currentTime);

      line.connect(bp);
      bp.connect(trim);
      trim.connect(masterGain);
      line.start();
      instance.sources.push(line);
    } else if (kind === "interview") {
      // Quiet conference-room air conditioning bed (no cup clinks).
      const hvac = ctx.createBufferSource();
      hvac.buffer = createNoiseBuffer(ctx, 4, true);
      hvac.loop = true;

      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(190, ctx.currentTime);
      lp.Q.setValueAtTime(0.6, ctx.currentTime);

      const trim = ctx.createGain();
      trim.gain.setValueAtTime(0.55, ctx.currentTime);

      hvac.connect(lp);
      lp.connect(trim);
      trim.connect(masterGain);
      hvac.start();
      instance.sources.push(hvac);
    } else if (kind === "clinic") {
      // Hushed room air + sparse quiet wall-clock tick.
      const air = ctx.createBufferSource();
      air.buffer = createNoiseBuffer(ctx, 4, true);
      air.loop = true;

      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(160, ctx.currentTime);

      const trim = ctx.createGain();
      trim.gain.setValueAtTime(0.4, ctx.currentTime);

      air.connect(lp);
      lp.connect(trim);
      trim.connect(masterGain);
      air.start();
      instance.sources.push(air);

      const tickBuf = createNoiseBuffer(ctx, 0.025, false);
      scheduleLoopEvent(instance, 1000, 1050, () => {
        if (instance.ducked || instance.stopped) return;
        const now = ctx.currentTime;
        const tick = ctx.createBufferSource();
        tick.buffer = tickBuf;
        const bp = ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(1500, now);
        bp.Q.setValueAtTime(4, now);
        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, now);
        env.gain.exponentialRampToValueAtTime(0.09, now + 0.002);
        env.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);

        tick.connect(bp);
        bp.connect(env);
        env.connect(masterGain);
        tick.start(now);
        tick.stop(now + 0.025);
      });
    } else if (kind === "stairwell") {
      // Low building hum.
      const hum = ctx.createOscillator();
      const lp = ctx.createBiquadFilter();
      const trim = ctx.createGain();

      hum.type = "sine";
      hum.frequency.setValueAtTime(64, ctx.currentTime);
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(140, ctx.currentTime);
      trim.gain.setValueAtTime(0.32, ctx.currentTime);

      hum.connect(lp);
      lp.connect(trim);
      trim.connect(masterGain);
      hum.start();
      instance.sources.push(hum);
    } else {
      // Workshop: low hum + sparse metallic ticks.
      const hum1 = ctx.createOscillator();
      const hum2 = ctx.createOscillator();
      const humFilter = ctx.createBiquadFilter();
      const humTrim = ctx.createGain();

      hum1.type = "sine";
      hum2.type = "triangle";
      hum1.frequency.setValueAtTime(58, ctx.currentTime);
      hum2.frequency.setValueAtTime(116, ctx.currentTime);

      humFilter.type = "lowpass";
      humFilter.frequency.setValueAtTime(180, ctx.currentTime);
      humTrim.gain.setValueAtTime(0.55, ctx.currentTime);

      hum1.connect(humFilter);
      hum2.connect(humFilter);
      humFilter.connect(humTrim);
      humTrim.connect(masterGain);
      hum1.start();
      hum2.start();
      instance.sources.push(hum1, hum2);

      const tickBuf = createNoiseBuffer(ctx, 0.05, false);
      scheduleLoopEvent(instance, 2800, 6800, () => {
        if (instance.ducked || instance.stopped) return;
        const now = ctx.currentTime;
        const tick = ctx.createBufferSource();
        tick.buffer = tickBuf;
        const hp = ctx.createBiquadFilter();
        hp.type = "bandpass";
        hp.frequency.setValueAtTime(1800 + Math.random() * 600, now);
        hp.Q.setValueAtTime(6, now);
        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, now);
        env.gain.exponentialRampToValueAtTime(0.28, now + 0.003);
        env.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);

        tick.connect(hp);
        hp.connect(env);
        env.connect(masterGain);
        tick.start(now);
        tick.stop(now + 0.05);
      });
    }

    activeAmbience = instance;
  } catch {
    activeAmbience = null;
  }
}

/** Ducks room tone to near silence the instant the player holds the mic. */
export function duckAmbience(): void {
  const ctx = sharedCtx;
  const instance = activeAmbience;
  if (!ctx || !instance || instance.stopped) return;
  instance.ducked = true;
  try {
    const now = ctx.currentTime;
    instance.masterGain.gain.cancelScheduledValues(now);
    const current = Math.max(AMBIENCE_DUCKED_GAIN, instance.masterGain.gain.value);
    instance.masterGain.gain.setValueAtTime(current, now);
    instance.masterGain.gain.exponentialRampToValueAtTime(
      AMBIENCE_DUCKED_GAIN,
      now + DUCK_TIME_S
    );
  } catch {
    // Ignore scheduling errors.
  }
}

/** Smoothly brings room tone back after mic release. */
export function restoreAmbience(): void {
  const ctx = sharedCtx;
  const instance = activeAmbience;
  if (!ctx || !instance || instance.stopped) return;
  instance.ducked = false;
  try {
    const now = ctx.currentTime;
    instance.masterGain.gain.cancelScheduledValues(now);
    const current = Math.max(AMBIENCE_DUCKED_GAIN, instance.masterGain.gain.value);
    instance.masterGain.gain.setValueAtTime(current, now);
    instance.masterGain.gain.exponentialRampToValueAtTime(
      AMBIENCE_NORMAL_GAIN,
      now + RESTORE_TIME_S
    );
  } catch {
    // Ignore scheduling errors.
  }
}

/** Stops and tears down the active ambience instance with zero leaks. */
export function stopAmbience(): void {
  const instance = activeAmbience;
  activeAmbience = null;
  if (!instance || instance.stopped) return;
  instance.stopped = true;

  for (const timerId of instance.timers) {
    window.clearTimeout(timerId);
  }
  instance.timers = [];

  for (const src of instance.sources) {
    try {
      src.stop();
      src.disconnect();
    } catch {
      // Ignore already-stopped nodes.
    }
  }
  instance.sources = [];

  try {
    instance.masterGain.disconnect();
  } catch {
    // Ignore disconnect errors.
  }
}

/** Diagnostic snapshot for verifying ducking and cleanup. */
export function getAmbienceState(): {
  active: boolean;
  kind: AmbienceKind | null;
  ducked: boolean;
  gain: number;
} {
  if (!activeAmbience) {
    return { active: false, kind: null, ducked: false, gain: 0 };
  }
  return {
    active: !activeAmbience.stopped,
    kind: activeAmbience.kind,
    ducked: activeAmbience.ducked,
    gain: activeAmbience.masterGain.gain.value,
  };
}

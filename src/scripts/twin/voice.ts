/** Browser voice in and out. Both report a 0..1 level that drives the orb. */

const MAX_RECORDING_MS = 30_000;
const SILENCE_MS = 1_600;
const NO_SPEECH_MS = 7_000;
const SPEECH_LEVEL = 0.12;

export const canRecord = () => !!navigator.mediaDevices?.getUserMedia && "MediaRecorder" in window;
export const canSpeak = () => "speechSynthesis" in window;

/** The parts of the Web Speech API used here. TypeScript doesn't ship types for it. */
interface Recognizer extends EventTarget {
  lang: string;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognizer;
  webkitSpeechRecognition?: new () => Recognizer;
};
const Recognition =
  typeof window === "undefined"
    ? undefined
    : ((window as SpeechWindow).SpeechRecognition ?? (window as SpeechWindow).webkitSpeechRecognition);

export const canRecognize = () => !!Recognition;

export interface Listening {
  /** What was said (empty if nothing), or why it couldn't listen. */
  result: Promise<{ text: string } | { failed: "blocked" | "unavailable" }>;
  stop(): void;
  cancel(): void;
}

/** Uses the browser's own speech-to-text, which ends by itself when the visitor pauses. */
export function recognize(
  onStart: () => void,
  onText: (text: string) => void,
  onLevel: (level: number) => void,
): Listening {
  const rec = new Recognition!();
  const langs = navigator.languages ?? [navigator.language];
  rec.lang = langs.some((l) => /^(hi|en-IN)/i.test(l)) ? "en-IN" : (langs.find((l) => /^en-/i.test(l)) ?? "en-IN");
  rec.interimResults = true;

  let text = "";
  let started = false;
  let pulse = 0;
  let failed: "blocked" | "unavailable" | undefined;
  // The browser doesn't share the sound, so the orb reacts to words arriving instead.
  const meter = setInterval(() => {
    pulse *= 0.88;
    onLevel(started ? 0.14 + 0.06 * Math.sin(performance.now() / 180) + pulse * 0.6 : 0);
  }, 33);

  const result = new Promise<Awaited<Listening["result"]>>((resolve) => {
    const finish = () => {
      clearInterval(meter);
      onLevel(0);
      resolve(failed && !text ? { failed } : { text: text.trim() });
    };
    rec.addEventListener("start", () => {
      started = true;
      onStart();
    });
    rec.addEventListener("result", (e) => {
      const { results } = e as Event & { results: ArrayLike<ArrayLike<{ transcript: string }>> };
      text = Array.from(results, (r) => r[0].transcript).join(" ").replace(/\s+/g, " ");
      pulse = 1;
      onText(text);
    });
    rec.addEventListener("error", (e) => {
      const { error } = e as Event & { error: string };
      if (error === "not-allowed") failed = "blocked";
      // Silence and our own cancel aren't faults. Anything else means this browser can't do it.
      else if (error !== "no-speech" && error !== "aborted") failed = "unavailable";
    });
    rec.addEventListener("end", finish);
    try {
      rec.start();
    } catch {
      failed = "unavailable";
      finish();
    }
  });
  return {
    result,
    stop: () => rec.stop(),
    cancel: () => rec.abort(),
  };
}

export interface Recording {
  /** Resolves with the audio, or null if nothing was said or it was cancelled. */
  result: Promise<Blob | null>;
  stop(): void;
  cancel(): void;
}

/** Records until the speaker goes quiet, stop() is called, or the time limit passes. */
export async function record(onLevel: (level: number) => void): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  const release = () => stream.getTracks().forEach((t) => t.stop());

  try {
    const mimeType = ["audio/webm;codecs=opus", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t));
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 48_000 });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);

    const ctx = new AudioContext();
    void ctx.resume();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);

    const startedAt = performance.now();
    let lastVoice = 0;
    let stopped = false;
    let cancelled = false;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(meter);
      if (recorder.state !== "inactive") recorder.stop();
    };

    const meter = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
      const level = Math.min(rms * 6, 1);
      onLevel(level);

      const now = performance.now();
      if (level > SPEECH_LEVEL) lastVoice = now;
      const quiet = lastVoice ? now - lastVoice > SILENCE_MS : now - startedAt > NO_SPEECH_MS;
      if (quiet || now - startedAt > MAX_RECORDING_MS) stop();
    }, 50);

    const result = new Promise<Blob | null>((resolve) => {
      recorder.onstop = () => {
        // Also covers the browser ending the recording, such as when the mic is unplugged.
        stopped = true;
        clearInterval(meter);
        release();
        void ctx.close();
        onLevel(0);
        resolve(cancelled || !lastVoice || !chunks.length ? null : new Blob(chunks, { type: recorder.mimeType }));
      };
    });

    recorder.start();
    return {
      result,
      stop,
      cancel: () => {
        cancelled = true;
        stop();
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}

let player: AudioContext | null = null;

const SAMPLE_RATE = 24_000;
/** Audio to collect before starting, and per piece after that, so slow networks don't cause gaps. */
const LEAD_BYTES = SAMPLE_RATE * 2 * 0.6;
const PIECE_BYTES = SAMPLE_RATE * 2 * 0.2;

/** Groups network chunks into even-length pieces, since a sample can be split between two chunks. */
async function* pieces(audio: AsyncIterable<Uint8Array>) {
  let pending = new Uint8Array();
  let wanted = LEAD_BYTES;
  for await (const chunk of audio) {
    const joined = new Uint8Array(pending.length + chunk.length);
    joined.set(pending);
    joined.set(chunk, pending.length);
    pending = joined;
    if (pending.length < wanted) continue;
    const even = pending.length & ~1;
    yield pending.slice(0, even);
    pending = pending.slice(even);
    wanted = PIECE_BYTES;
  }
  if (pending.length > 1) yield pending.slice(0, pending.length & ~1);
}

/**
 * Plays raw audio as it arrives, until the signal stops it. Resolves true once
 * speech ends, or false if nothing could be played.
 */
export async function play(
  audio: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  onLevel: (level: number) => void,
  onStart: () => void,
): Promise<boolean> {
  const ctx = (player ??= new AudioContext());
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  analyser.connect(ctx.destination);
  const samples = new Float32Array(analyser.fftSize);
  let meter: ReturnType<typeof setInterval> | undefined;
  let endsAt = 0;
  let last: Promise<unknown> | undefined;
  // Silences everything at once, including audio that is queued but not started.
  const silence = () => {
    clearInterval(meter);
    analyser.disconnect();
  };
  signal.addEventListener("abort", silence);
  const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));

  try {
    for await (const piece of pieces(audio)) {
      if (ctx.state !== "running") await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 500))]);
      if (signal.aborted || ctx.state !== "running") break;
      const pcm = new DataView(piece.buffer);
      const buffer = ctx.createBuffer(1, piece.length / 2, SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < channel.length; i++) channel[i] = pcm.getInt16(i * 2, true) / 32768;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(analyser);
      last = new Promise((resolve) => (source.onended = resolve));
      endsAt = Math.max(ctx.currentTime + 0.02, endsAt);
      source.start(endsAt);
      endsAt += buffer.duration;
      if (!meter) {
        onStart();
        meter = setInterval(() => {
          analyser.getFloatTimeDomainData(samples);
          onLevel(Math.min(Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length) * 5, 1));
        }, 33);
      }
    }
  } catch (err) {
    console.warn("Couldn't play the recorded voice.", err);
  }
  await Promise.race([last, aborted]);
  signal.removeEventListener("abort", silence);
  silence();
  if (!signal.aborted) onLevel(0);
  return !!last;
}

const MALE = /\b(male|aman|rishi|daniel|aaron|arthur|gordon|alex|tom|oliver|david|mark|guy|ryan|prabhat|ravi|andrew|brian|christopher|eric)\b/i;

function pickVoice(): SpeechSynthesisVoice | undefined {
  const score = (v: SpeechSynthesisVoice) =>
    (MALE.test(v.name) && !/female/i.test(v.name) ? 10 : 0) +
    // An Indian accent matters more than a slightly smoother voice.
    (/^en[-_]IN/i.test(v.lang) ? 6 : 0) +
    (/natural|premium|enhanced|google|\baman\b/i.test(v.name) ? 4 : 0) +
    (/^en[-_](GB|US)/i.test(v.lang) ? 1 : 0) +
    (v.default ? 1 : 0);
  return speechSynthesis
    .getVoices()
    .filter((v) => /^en/i.test(v.lang))
    .sort((a, b) => score(b) - score(a))[0];
}

/** Browsers only allow sound that began with a tap, so unlock it during one. */
export function unlockSpeech() {
  player ??= new AudioContext();
  void player.resume();
  if (!canSpeak()) return;
  speechSynthesis.getVoices();
  if (speechSynthesis.speaking) return;
  const silent = new SpeechSynthesisUtterance(" ");
  silent.volume = 0;
  speechSynthesis.speak(silent);
}

/**
 * Speaks the text and returns a function that stops it. The browser doesn't
 * expose the audio itself, so the level is estimated from word timing.
 */
export function speak(text: string, onLevel: (level: number) => void, onEnd: () => void): () => void {
  speechSynthesis.cancel();
  // Chrome cuts off long utterances, so speak one sentence at a time.
  const sentences = text.match(/[^.!?]+(?:[.!?]+(?!\s|$)[^.!?]*)*[.!?]*/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  const voice = pickVoice();
  let pulse = 0;
  let talking = false;
  let done = false;

  const meter = setInterval(() => {
    pulse *= 0.86;
    const t = performance.now() / 1000;
    const murmur = 0.22 + 0.16 * Math.sin(t * 11) * Math.sin(t * 4.3);
    onLevel(talking ? Math.min(murmur + pulse * 0.6, 1) : 0);
  }, 33);

  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(meter);
    clearTimeout(watchdog);
    onLevel(0);
    onEnd();
  };
  // Some browsers have no voices and never fire "end".
  let watchdog = setTimeout(() => !talking && finish(), 4000);

  // Holding the utterances here stops Chrome discarding them, and their events, mid-speech.
  const utterances = sentences.map((sentence) => {
    const u = new SpeechSynthesisUtterance(sentence);
    if (voice) u.voice = voice;
    u.lang = voice?.lang ?? "en-IN";
    u.rate = 1.03;
    u.onstart = () => ((talking = true), (pulse = 1));
    u.onboundary = () => (pulse = 1);
    u.onend = () => {
      talking = false;
      if (u === utterances.at(-1)) finish();
    };
    u.onerror = () => {
      speechSynthesis.cancel();
      finish();
    };
    return u;
  });
  if (!utterances.length) finish();
  utterances.forEach((u) => speechSynthesis.speak(u));

  return () => {
    if (done) return;
    finish();
    speechSynthesis.cancel();
  };
}

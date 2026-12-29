/** Browser voice in and out. Both report a 0..1 level that drives the orb. */

const MAX_RECORDING_MS = 30_000;
const SILENCE_MS = 1_600;
const NO_SPEECH_MS = 7_000;
const SPEECH_LEVEL = 0.12;

export const canRecord = () => !!navigator.mediaDevices?.getUserMedia && "MediaRecorder" in window;
export const canSpeak = () => "speechSynthesis" in window;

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

function pickVoice(): SpeechSynthesisVoice | undefined {
  const score = (v: SpeechSynthesisVoice) =>
    (/natural|premium|enhanced|google/i.test(v.name) ? 4 : 0) +
    (/^en[-_]IN/i.test(v.lang) ? 3 : 0) +
    (/^en[-_](GB|US)/i.test(v.lang) ? 1 : 0) +
    (v.default ? 1 : 0);
  return speechSynthesis
    .getVoices()
    .filter((v) => /^en/i.test(v.lang))
    .sort((a, b) => score(b) - score(a))[0];
}

/** iOS only allows speech that began with a tap, so unlock it during one. */
export function unlockSpeech() {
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

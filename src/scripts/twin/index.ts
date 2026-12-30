import { gsap, getLenis, reducedMotion } from "../motion";
import { twinScene } from "../webgl/state";
import { askTwin, prepare, transcribe, TwinError, type Turn } from "./api";
import { canRecognize, canRecord, canSpeak, play, recognize, record, speak, unlockSpeech } from "./voice";

type Mode = "idle" | "listening" | "thinking" | "speaking";

const STATUS: Record<Mode, string> = {
  idle: "Ask me anything about my work",
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking…",
};
const HUE: Record<Mode, number> = { idle: 0, listening: 0.45, thinking: 0.2, speaking: 0.08 };
const MUTE_KEY = "rj-twin-muted";

export function initTwin(root: HTMLElement) {
  const $ = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-twin-${name}]`)!;
  const log = $("log");
  const status = $("status");
  const form = $<HTMLFormElement>("form");
  const input = $<HTMLInputElement>("input");
  const mic = $<HTMLButtonElement>("mic");
  const mute = $<HTMLButtonElement>("mute");
  const suggestions = $("suggestions");
  const background = document.querySelectorAll<HTMLElement>(".skip-link, .nav, .menu, .main, .footer, [data-twin-launcher]");

  const history: Turn[] = [];
  let mode: Mode = "idle";
  let isOpen = false;
  let opener: HTMLElement | null = null;
  let recording: { stop(): void; cancel(): void } | null = null;
  /** Turned off for the rest of the visit if the browser's own listening doesn't work. */
  let useBrowserListening = canRecognize();
  let stopSpeaking: (() => void) | null = null;
  /** Replaced on every new turn and on close, so late results are dropped. */
  let turn = new AbortController();
  let muted = false;
  try {
    muted = localStorage.getItem(MUTE_KEY) === "1";
  } catch {}

  function setMode(next: Mode) {
    mode = next;
    root.dataset.mode = next;
    status.textContent = STATUS[next];
    twinScene.hue = HUE[next];
    mic.setAttribute("aria-label", next === "listening" ? "Stop and send" : "Speak your question");
  }

  const setLevel = (level: number) => {
    twinScene.level = reducedMotion ? 0 : level;
    root.style.setProperty("--level", level.toFixed(3));
  };

  function renderMute() {
    mute.setAttribute("aria-pressed", String(muted));
    mute.querySelector("span")!.textContent = muted ? "Voice off" : "Voice on";
  }

  function addMessage(role: Turn["role"] | "notice", text: string) {
    const el = document.createElement("p");
    el.className = `twin__msg twin__msg--${role}`;
    el.textContent = text;
    log.append(el);
    log.scrollTop = log.scrollHeight;
  }

  /** Cancels whatever is in progress and returns the signal for a new turn. */
  function newTurn(): AbortSignal {
    turn.abort();
    turn = new AbortController();
    recording?.cancel();
    recording = null;
    stopSpeaking?.();
    stopSpeaking = null;
    setLevel(0);
    return turn.signal;
  }

  function fail(err: unknown) {
    const { status: code, daily } = err instanceof TwinError ? err : { status: 0, daily: false };
    const email = root.dataset.email;
    addMessage(
      "notice",
      daily
        ? `That's all the questions I can take from you today. Please email Rishabh at ${email} to keep talking.`
        : code === 429
          ? "That's a lot of questions at once. Give me a minute, then try again."
          : code === 403
            ? `I couldn't check that you're not a bot. Turn off any ad blocker for this page and try again, or email Rishabh at ${email}.`
            : `I'm resting right now. Please email Rishabh at ${email} instead.`,
    );
    setMode("idle");
  }

  async function ask(question: string, signal: AbortSignal) {
    suggestions.hidden = true;
    addMessage("user", question);
    setMode("thinking");
    const next: Turn[] = [...history, { role: "user", content: question }];
    try {
      const { reply, audio } = await askTwin(next, !muted, signal);
      if (signal.aborted) return;
      history.splice(0, Infinity, ...next, { role: "assistant", content: reply });
      addMessage("assistant", reply);
      if (!muted) await say(reply, audio, signal);
      else setMode("idle");
    } catch (err) {
      if (!signal.aborted) fail(err);
    }
  }

  /** Uses the recorded voice, or the browser's own when that isn't available. */
  async function say(reply: string, audio: AsyncIterable<Uint8Array>, signal: AbortSignal) {
    const speech = new AbortController();
    stopSpeaking = () => speech.abort();
    const played = await play(audio, speech.signal, setLevel, () => setMode("speaking"));
    // Whoever stopped the speech has already set the next mode.
    if (signal.aborted || speech.signal.aborted) return;
    if (played || !canSpeak()) return setMode("idle");
    setMode("speaking");
    stopSpeaking = speak(reply, setLevel, () => !signal.aborted && setMode("idle"));
  }

  function micBlocked() {
    addMessage("notice", "I can't use your microphone. Allow it in your browser settings, or type your question.");
    setMode("idle");
  }

  function notHeard() {
    addMessage("notice", "I didn't catch that. Try again, or type your question.");
    setMode("idle");
  }

  async function listen() {
    const signal = newTurn();
    unlockSpeech();
    setMode("listening");
    if (useBrowserListening) {
      const listening = recognize(
        (text) => !signal.aborted && (input.value = text),
        (level) => !signal.aborted && setLevel(level),
      );
      recording = listening;
      const heard = await listening.result;
      if (signal.aborted) return;
      recording = null;
      input.value = "";
      if ("text" in heard) {
        if (heard.text) return ask(heard.text.slice(0, input.maxLength), signal);
        // Some browsers fail by hearing nothing, so the next try is recorded instead.
        useBrowserListening = !canRecord();
        return notHeard();
      }
      if (heard.failed === "blocked" || !canRecord()) return micBlocked();
      // Some browsers offer this but can't do it, so record and let the API listen instead.
      useBrowserListening = false;
      status.textContent = "Listening… please say that again";
    }
    let audio: Blob | null;
    try {
      const rec = await record((level) => !signal.aborted && setLevel(level));
      if (signal.aborted) return rec.cancel();
      recording = rec;
      audio = await rec.result;
    } catch {
      if (signal.aborted) return;
      return micBlocked();
    }
    if (signal.aborted) return;
    recording = null;
    setMode("thinking");
    try {
      const text =
        audio &&
        (await transcribe(audio, signal).catch((err) => {
          // Typing may still work, because chat has a backup and listening doesn't.
          if (signal.aborted || (err instanceof TwinError && [403, 429].includes(err.status))) throw err;
          addMessage("notice", "I can't listen right now, but you can still type your question.");
          setMode("idle");
          return undefined;
        }));
      if (signal.aborted || text === undefined) return;
      if (text) return await ask(text, signal);
      notHeard();
    } catch (err) {
      if (!signal.aborted) fail(err);
    }
  }

  function submit(question: string) {
    const text = question.trim();
    if (!text) return;
    const signal = newTurn();
    unlockSpeech();
    void ask(text, signal);
  }

  function open(from: HTMLElement) {
    if (isOpen) return;
    isOpen = true;
    opener = from;
    document.dispatchEvent(new CustomEvent("nav:close"));
    root.hidden = false;
    document.documentElement.classList.add("twin-open");
    background.forEach((el) => (el.inert = true));
    getLenis()?.stop();
    setMode("idle");
    // A failure here shows up when the visitor asks something.
    prepare().catch(() => {});
    gsap.to(twinScene, { active: 1, duration: reducedMotion ? 0 : 1.4, ease: "expo.inOut", overwrite: true });
    // Focusing the text box would pop up the keyboard on phones.
    (mic.hidden ? input : mic).focus({ preventScroll: true });
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    newTurn();
    setMode("idle");
    root.hidden = true;
    document.documentElement.classList.remove("twin-open");
    background.forEach((el) => (el.inert = false));
    getLenis()?.start();
    gsap.to(twinScene, { active: 0, duration: reducedMotion ? 0 : 1.1, ease: "expo.inOut", overwrite: true });
    opener?.focus({ preventScroll: true });
  }

  document.addEventListener("click", (e) => {
    const trigger = (e.target as HTMLElement).closest<HTMLElement>("[data-twin-open]");
    if (trigger) open(trigger);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen) close();
  });
  window.addEventListener("pagehide", close);
  $("close").addEventListener("click", close);

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submit(input.value);
    input.value = "";
  });
  suggestions.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest("button");
    if (button) submit(button.textContent ?? "");
  });
  mic.addEventListener("click", () => {
    // While the permission prompt is showing there is nothing to stop yet.
    if (mode === "listening") recording?.stop();
    else void listen();
  });
  mute.addEventListener("click", () => {
    muted = !muted;
    try {
      localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
    } catch {}
    renderMute();
    if (muted && stopSpeaking) {
      stopSpeaking();
      stopSpeaking = null;
      setLevel(0);
      setMode("idle");
    }
  });

  // The hero has its own button and the contact section has its own call to action,
  // so the floating one stays out of the way while either is showing.
  const launcher = document.querySelector<HTMLElement>("[data-twin-launcher]")!;
  const showing = new Set<Element>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) e.isIntersecting ? showing.add(e.target) : showing.delete(e.target);
      launcher.classList.toggle("is-hidden", showing.size > 0);
    },
    { threshold: 0.2 },
  );
  document.querySelectorAll(".hero, #contact").forEach((el) => observer.observe(el));

  mic.hidden = !canRecognize() && !canRecord();
  renderMute();
}

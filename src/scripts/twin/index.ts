import { gsap, getLenis, reducedMotion } from "../motion";
import { twinScene } from "../webgl/state";
import { askTwin, prepare, transcribe, TwinError, type Turn } from "./api";
import { canRecognize, canRecord, canSpeak, play, recognize, record, speak, unlockSpeech } from "./voice";

type Mode = "idle" | "listening" | "thinking" | "speaking";

/** The big line on screen, and what to do about it. */
const STATUS: Record<Mode, [string, string]> = {
  idle: ["Tap the mic to speak", "Or open the chat to type"],
  listening: ["Speak now", "I'm listening. Ask about my work, projects or skills."],
  thinking: ["Thinking…", ""],
  speaking: ["Speaking…", "Tap the mic to interrupt"],
};
/** How long the mic can take to start before we assume the browser is asking for permission. */
const PERMISSION_HINT_MS = 500;
const HUE: Record<Mode, number> = { idle: 0, listening: 0.45, thinking: 0.2, speaking: 0.08 };
const MUTE_KEY = "rj-twin-muted";

export function initTwin(root: HTMLElement) {
  const $ = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-twin-${name}]`)!;
  const log = $("log");
  const status = $("status");
  const hint = $("hint");
  const caption = $("caption");
  const panel = $("panel");
  const chat = $<HTMLButtonElement>("chat");
  const form = $<HTMLFormElement>("form");
  const input = $<HTMLInputElement>("input");
  const mic = $<HTMLButtonElement>("mic");
  const mute = $<HTMLButtonElement>("mute");
  const suggestions = $("suggestions");
  const background = document.querySelectorAll<HTMLElement>(".skip-link, .nav, .menu, .main, .footer, [data-twin-launcher]");

  const history: Turn[] = [];
  let mode: Mode = "idle";
  let isOpen = false;
  let isChatting = false;
  /** The visitor pressed the mic to turn it off, so hearing nothing is expected. */
  let stoppedByHand = false;
  /** Times in a row that nothing was heard. */
  let misses = 0;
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
    show(...STATUS[next]);
    twinScene.hue = HUE[next];
    mic.setAttribute("aria-label", next === "listening" ? "Stop listening" : "Speak your question");
  }

  function show(title: string, detail: string) {
    status.textContent = title;
    hint.textContent = detail;
  }

  function setCaption(role: Turn["role"] | "notice", text: string) {
    caption.className = `twin__caption is-${role}`;
    caption.textContent = text;
    caption.scrollTop = 0;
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
    setCaption(role, text);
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
            ? `I couldn't connect. Turn off any ad blocker for this page and try again, or email Rishabh at ${email}.`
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
      else finishTurn();
    } catch (err) {
      if (!signal.aborted) fail(err);
    }
  }

  /** In voice mode the mic comes back on after each reply, so it feels like a conversation. */
  function finishTurn() {
    setMode("idle");
    if (isOpen && !isChatting && !mic.hidden && !document.hidden) void listen(true);
  }

  /** Uses the recorded voice, or the browser's own when that isn't available. */
  async function say(reply: string, audio: AsyncIterable<Uint8Array>, signal: AbortSignal) {
    const speech = new AbortController();
    stopSpeaking = () => speech.abort();
    const played = await play(audio, speech.signal, setLevel, () => setMode("speaking"));
    // Whoever stopped the speech has already set the next mode.
    if (signal.aborted || speech.signal.aborted) return;
    if (played || !canSpeak()) return finishTurn();
    setMode("speaking");
    stopSpeaking = speak(reply, setLevel, () => {
      // Pressing "Voice off" also ends up here, after clearing this.
      if (!signal.aborted && stopSpeaking) finishTurn();
    });
  }

  function micBlocked() {
    addMessage("notice", "I can't use your microphone. Allow it in your browser settings, or open the chat to type.");
    setMode("idle");
  }

  function notHeard() {
    addMessage("notice", "I didn't catch that. Tap the mic to try again, or open the chat to type.");
    setMode("idle");
  }

  /** `followUp` means the mic came back on by itself, so staying quiet is fine. */
  async function listen(followUp = false) {
    const signal = newTurn();
    stoppedByHand = false;
    setMode("listening");
    show("Starting the mic…", "");
    if (!followUp) setCaption("assistant", "");
    const asking = setTimeout(
      () => !signal.aborted && show("Allow your microphone", "Your browser is asking. Then just speak."),
      PERMISSION_HINT_MS,
    );
    const micOn = () => {
      clearTimeout(asking);
      if (!signal.aborted) show(...STATUS.listening);
    };
    try {
      await hear(signal, followUp, micOn);
    } finally {
      clearTimeout(asking);
    }
  }

  async function hear(signal: AbortSignal, followUp: boolean, micOn: () => void) {
    if (useBrowserListening) {
      const listening = recognize(
        micOn,
        (text) => !signal.aborted && setCaption("user", text),
        (level) => !signal.aborted && setLevel(level),
      );
      recording = listening;
      const heard = await listening.result;
      if (signal.aborted) return;
      recording = null;
      if ("text" in heard) {
        if (heard.text) {
          misses = 0;
          return ask(heard.text.slice(0, input.maxLength), signal);
        }
        if (followUp || stoppedByHand) return setMode("idle");
        // Some browsers fail by hearing nothing, so after two tries in a row, record instead.
        if (++misses > 1) useBrowserListening = !canRecord();
        return notHeard();
      }
      // Safari may refuse a mic that wasn't started by a tap.
      if (followUp && heard.failed === "blocked") return setMode("idle");
      if (heard.failed === "blocked" || !canRecord()) return micBlocked();
      // Some browsers offer this but can't do it, so record and let the API listen instead.
      useBrowserListening = false;
      setCaption("notice", "Please say that again.");
    }
    let audio: Blob | null;
    try {
      const rec = await record((level) => !signal.aborted && setLevel(level));
      if (signal.aborted) return rec.cancel();
      recording = rec;
      micOn();
      audio = await rec.result;
    } catch {
      if (signal.aborted) return;
      if (followUp) return setMode("idle");
      return micBlocked();
    }
    if (signal.aborted) return;
    recording = null;
    if (!audio && (followUp || stoppedByHand)) return setMode("idle");
    setMode("thinking");
    try {
      const text =
        audio &&
        (await transcribe(audio, signal).catch((err) => {
          // Typing may still work, because chat has a backup and listening doesn't.
          if (signal.aborted || (err instanceof TwinError && [403, 429].includes(err.status))) throw err;
          addMessage("notice", "I can't listen right now, but you can still open the chat and type.");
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

  /** Opening the chat turns the mic off. Closing it goes back to listening. */
  function setChat(next: boolean) {
    if (isChatting === next) return;
    isChatting = next;
    twinScene.chat = next;
    panel.hidden = !next;
    root.classList.toggle("is-chatting", next);
    chat.setAttribute("aria-expanded", String(next));
    chat.setAttribute("aria-label", next ? "Close chat" : "Open chat");
    chat.title = next ? "Close chat" : "Open chat";
    if (!isOpen) return;
    if (next) {
      if (mode === "listening") {
        newTurn();
        setCaption("assistant", "");
        setMode("idle");
      }
      log.scrollTop = log.scrollHeight;
      input.focus({ preventScroll: true });
    } else {
      chat.focus({ preventScroll: true });
      if (mode === "idle" && !mic.hidden) startListening();
    }
  }

  /** For taps only: browsers allow sound later if it is unlocked during one. */
  function startListening() {
    unlockSpeech();
    void listen();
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
    // A failure here shows up when the visitor asks something.
    prepare().catch(() => {});
    gsap.to(twinScene, { active: 1, duration: reducedMotion ? 0 : 1.4, ease: "expo.inOut", overwrite: true });
    if (mic.hidden) {
      setMode("idle");
      return setChat(true);
    }
    mic.focus({ preventScroll: true });
    startListening();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    newTurn();
    setChat(false);
    setMode("idle");
    setCaption("assistant", "");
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
    if (e.key !== "Escape" || !isOpen) return;
    if (isChatting && !mic.hidden) setChat(false);
    else close();
  });
  // Never keep the mic on in a tab nobody is looking at.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden || mode !== "listening") return;
    newTurn();
    setMode("idle");
  });
  window.addEventListener("pagehide", close);
  $("close").addEventListener("click", close);
  chat.addEventListener("click", () => setChat(!isChatting));
  $("voice").addEventListener("click", () => setChat(false));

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
    if (mode === "listening") {
      stoppedByHand = true;
      return recording?.stop();
    }
    if (isChatting) {
      newTurn();
      setMode("idle");
      return setChat(false);
    }
    startListening();
  });
  mute.addEventListener("click", () => {
    muted = !muted;
    try {
      localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
    } catch {}
    renderMute();
    if (muted && stopSpeaking) {
      const stop = stopSpeaking;
      stopSpeaking = null;
      stop();
      setLevel(0);
      finishTurn();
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
  $("voice").hidden = mic.hidden;
  chat.hidden = mic.hidden;
  renderMute();
}

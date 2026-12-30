import { botCheckToken } from "./botcheck";

export interface Turn {
  role: "user" | "assistant";
  content: string;
}

/** Set PUBLIC_TWIN_API_URL and PUBLIC_TURNSTILE_SITE_KEY at build time. Production builds without both leave the twin out. */
const API_URL: string = import.meta.env.PUBLIC_TWIN_API_URL || (import.meta.env.DEV ? "http://localhost:8787" : "");
/** Public by design. The development one is Cloudflare's test key, which always passes. */
const SITE_KEY: string =
  import.meta.env.PUBLIC_TURNSTILE_SITE_KEY || (import.meta.env.DEV ? "1x00000000000000000000BB" : "");
export const TWIN_ENABLED = Boolean(API_URL && SITE_KEY);

export class TwinError extends Error {
  constructor(
    readonly status: number,
    /** The visitor has used up today's messages, rather than asking too quickly. */
    readonly daily = false,
  ) {
    super(`twin request failed (${status})`);
  }
}

async function send(path: string, body: BodyInit, signal: AbortSignal, headers?: HeadersInit): Promise<Response> {
  // No content-type header is needed: the API knows what each path expects.
  const res = await fetch(API_URL.replace(/\/$/, "") + path, {
    method: "POST",
    body,
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
  });
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({}));
    throw new TwinError(res.status, error === "daily limit reached");
  }
  return res;
}

let pass: Promise<string> | null = null;

/** Runs the bot check once per visit. Calling it early means the first question doesn't wait. */
export function prepare(): Promise<string> {
  pass ??= botCheckToken(SITE_KEY)
    .catch(() => {
      throw new TwinError(403);
    })
    .then((token) => send("/api/session", JSON.stringify({ token }), AbortSignal.timeout(20_000)))
    .then(async (r) => (await r.json()).pass as string);
  const current = pass;
  // Try again next time instead of remembering the failure.
  current.catch(() => pass === current && (pass = null));
  return current;
}

async function post(path: string, body: BodyInit, signal: AbortSignal): Promise<Response> {
  const attempt = async () => send(path, body, signal, { authorization: `Bearer ${await prepare()}` });
  try {
    return await attempt();
  } catch (err) {
    // The pass ran out, or the visitor changed networks.
    if (!(err instanceof TwinError && err.status === 401)) throw err;
    pass = null;
    return attempt();
  }
}

export interface Answer {
  reply: string;
  /** Raw 24 kHz, 16-bit mono audio as it arrives. Empty when speech wasn't asked for or isn't available. */
  audio: AsyncIterable<Uint8Array>;
}

/** Splits a stream into lines. */
async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  for (let r; !(r = await reader.read()).done; ) {
    const lines = (pending + decoder.decode(r.value, { stream: true })).split("\n");
    pending = lines.pop()!;
    yield* lines;
  }
  if (pending) yield pending;
}

/** Picks the audio out of the event stream that follows the reply. */
async function* readAudio(lines?: AsyncGenerator<string>): AsyncGenerator<Uint8Array> {
  if (!lines) return;
  try {
    for await (const line of lines) {
      if (!line.startsWith("data:") || !line.includes('"audio"')) continue;
      const delta = JSON.parse(line.slice(5)).delta;
      if (delta?.type === "audio" && delta.data) yield Uint8Array.from(atob(delta.data), (c) => c.charCodeAt(0));
    }
  } catch {
    // Cancelled or cut off: the text is already on screen.
  }
}

/** With `speak`, the reply arrives as a line of JSON followed by the audio, so the text can show first. */
export async function askTwin(messages: Turn[], speak: boolean, signal: AbortSignal): Promise<Answer> {
  const res = await post("/api/chat", JSON.stringify({ messages: messages.slice(-12), speak }), signal);
  if (!speak || !res.body) return { reply: (await res.json()).reply, audio: readAudio() };
  const lines = readLines(res.body);
  const first = await lines.next();
  if (first.done) throw new TwinError(502);
  return { reply: JSON.parse(first.value).reply, audio: readAudio(lines) };
}

export const transcribe = (audio: Blob, signal: AbortSignal) =>
  post("/api/transcribe", audio, signal).then(async (r) => (await r.json()).text);

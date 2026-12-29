export interface Turn {
  role: "user" | "assistant";
  content: string;
}

/** Set PUBLIC_TWIN_API_URL at build time. Production builds without it leave the twin out. */
export const TWIN_API_URL: string =
  import.meta.env.PUBLIC_TWIN_API_URL || (import.meta.env.DEV ? "http://localhost:8787" : "");

export class TwinError extends Error {
  constructor(readonly status: number) {
    super(`twin request failed (${status})`);
  }
}

async function post(path: string, body: BodyInit, signal: AbortSignal): Promise<Response> {
  // No content-type header is needed: the API knows what each path expects.
  const res = await fetch(TWIN_API_URL.replace(/\/$/, "") + path, {
    method: "POST",
    body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
  });
  if (!res.ok) throw new TwinError(res.status);
  return res;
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

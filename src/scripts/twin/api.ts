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

async function post<T>(path: string, body: BodyInit, signal: AbortSignal): Promise<T> {
  // No content-type header is needed: the API knows what each path expects.
  const res = await fetch(TWIN_API_URL.replace(/\/$/, "") + path, {
    method: "POST",
    body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
  });
  if (!res.ok) throw new TwinError(res.status);
  return res.json();
}

export const askTwin = (messages: Turn[], signal: AbortSignal) =>
  post<{ reply: string }>("/api/chat", JSON.stringify({ messages: messages.slice(-12) }), signal).then((r) => r.reply);

export const transcribe = (audio: Blob, signal: AbortSignal) =>
  post<{ text: string }>("/api/transcribe", audio, signal).then((r) => r.text);

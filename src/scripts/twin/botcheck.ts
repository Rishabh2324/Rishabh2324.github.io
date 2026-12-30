interface Turnstile {
  render(el: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
}
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

let script: Promise<void> | null = null;

/** Loaded only when the twin is opened, so other visitors never contact Turnstile. */
function load(): Promise<void> {
  script ??= new Promise<void>((resolve, reject) => {
    const el = document.createElement("script");
    el.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    el.onload = () => resolve();
    el.onerror = () => {
      script = null;
      el.remove();
      reject(new Error("the bot check didn't load"));
    };
    document.head.append(el);
  });
  return script;
}

/** Most visitors see nothing. A tick box appears in the panel if Turnstile isn't sure. */
export async function botCheckToken(sitekey: string): Promise<string> {
  await load();
  const turnstile = window.turnstile!;
  const box = document.querySelector<HTMLElement>("[data-twin-check]")!;
  let id: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      const fail = (why: unknown) => reject(new Error(`bot check failed: ${why}`));
      timer = setTimeout(fail, 90_000, "timed out");
      id = turnstile.render(box, {
        sitekey,
        action: "twin",
        appearance: "interaction-only",
        theme: "dark",
        size: "flexible",
        callback: resolve,
        "error-callback": (code: string) => {
          fail(code);
          return true;
        },
        "before-interactive-callback": () => box.classList.add("is-needed"),
        "after-interactive-callback": () => box.classList.remove("is-needed"),
      });
    });
  } finally {
    clearTimeout(timer);
    box.classList.remove("is-needed");
    if (id) turnstile.remove(id);
  }
}

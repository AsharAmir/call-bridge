export interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  SETUP_CODE: string;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  /** Tests shorten this; production uses the 10 minute default. */
  ALERT_AFTER_MS?: string;
}

const encoder = new TextEncoder();
export const utf8 = (s: string) => encoder.encode(s);

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
export const error = (status: number, code: string) => json({ error: code }, status);
export const noContent = () => new Response(null, { status: 204 });

export function toB64(bytes: ArrayBuffer | Uint8Array): string {
  let s = "";
  for (const b of new Uint8Array(bytes as ArrayBuffer)) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
export const fromB64 = (s: string) =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

export async function sha256Hex(s: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(s)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compares digests, so neither the length nor the matching prefix of a secret leaks through timing. */
export function sameHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const MAX_BODY = 16 * 1024;

/** Reads a JSON object of at most 16 KiB; a Response is the error to send back. */
export async function readBody(req: Request): Promise<Record<string, unknown> | Response> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return error(413, "too_large");
  const reader = req.body?.getReader();
  if (!reader) return error(400, "bad_json");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return error(413, "too_large");
    }
    chunks.push(value);
  }
  try {
    const parsed: unknown = JSON.parse(await new Blob(chunks).text());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // reported below
  }
  return error(400, "bad_json");
}

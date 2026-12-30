import { type Envelope, type Incoming, open, type Pairing, seal } from "./protocol";
import { addOutgoing, advance, saveIncoming, waitingItems } from "./store";

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
  /** The Android ended this pairing, or replaced it with a new one. */
  get unpaired() { return this.status === 401 || this.status === 404; }
}

export interface Status {
  seenAt: number | null; online: boolean; calls: "ok" | "down" | "off" | null;
  battery: number | null; charging: boolean | null; pending: number;
}

export async function api<T>(p: Pairing, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${p.origin}/v1/rooms/${p.room}/${path}`, {
    method, cache: "no-store", signal: AbortSignal.timeout(15000),
    headers: { authorization: `Bearer ${p.token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new ApiError(res.status, await res.json().then((b) => String(b.error), () => "http"));
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** Collects everything waiting. Returns only what was new, so the caller can notify about it. */
export async function receive(p: Pairing): Promise<Incoming[]> {
  const fresh: Incoming[] = [];
  let after = 0;
  for (;;) {
    const page = await api<{ messages: (Envelope & { seq: number })[]; more: boolean }>(p, "GET", `messages?after=${after}`);
    for (const e of page.messages) {
      const m = await open(p, e);
      if ((await saveIncoming(e.id, m)) && m) fresh.push(m);
      after = e.seq;
    }
    // Only after every message on the page is on disk.
    if (page.messages.length) await api(p, "POST", "ack", { seq: after });
    if (!page.more) return fresh;
  }
}

export async function queueText(to: string, body: string): Promise<void> {
  await addOutgoing(crypto.randomUUID(), to, body, Date.now());
}

let flushing: Promise<void> | null = null;
/** Hands waiting texts to the relay, oldest first. The same id is reused on a retry, so nothing is sent twice. */
export function flush(p: Pairing): Promise<void> {
  flushing ??= (async () => {
    for (const item of await waitingItems()) {
      const e = await seal(p, item.id, { type: "send", to: item.address, body: item.body, sim: null, ts: item.ts });
      try {
        await api(p, "POST", "messages", { ...e, notify: false });
      } catch (err) {
        // Trying the same oversized or malformed text again cannot help; anything else is retried later.
        if (!(err instanceof ApiError) || (err.status !== 400 && err.status !== 413)) throw err;
        await advance(item.id, "failed", err.code);
        continue;
      }
      await advance(item.id, "relayed");
    }
  })().finally(() => { flushing = null; });
  return flushing;
}

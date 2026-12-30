/** Message format shared with the Android app. See shared/PROTOCOL.md. */

export interface Pairing {
  origin: string;
  room: string;
  token: string;
  /** SIP address of the Android's account, used to place calls; may be empty. */
  gateway: string;
  receiveKey: CryptoKey;
  sendKey: CryptoKey;
}
export type Direction = "a2p" | "p2a";
export interface Envelope { id: string; n: string; ct: string }

export type SendState = "sending" | "sent" | "delivered" | "failed" | "unknown";
export type Incoming =
  | { type: "sms"; from: string; name: string | null; body: string; ts: number; sim: number | null }
  | { type: "missed"; from: string | null; name: string | null; ts: number }
  | { type: "call"; dir: "in" | "out"; number: string | null; name: string | null; ts: number; duration: number }
  | { type: "contacts"; ts: number; part: number; parts: number; list: Contact[] }
  | { type: "status"; ref: string; state: SendState; error: string | null; ts: number };
export interface Contact { name: string; phones: { label: string; number: string }[] }
export interface SendCommand { type: "send"; to: string; body: string; sim: number | null; ts: number }

const utf8 = new TextEncoder();

export function toB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
export function fromB64(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("not base64url");
  return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}

export async function directionKey(key: Uint8Array<ArrayBuffer>, room: string, dir: Direction): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8.encode(room), info: utf8.encode(`call-bridge/v1/${dir}`) },
    base, { name: "AES-GCM", length: 256 }, false, [dir === "p2a" ? "encrypt" : "decrypt"],
  );
}

const params = (n: Uint8Array<ArrayBuffer>, room: string, dir: Direction, id: string): AesGcmParams => ({
  name: "AES-GCM", iv: n, additionalData: utf8.encode(`call-bridge/v1|${room}|${dir}|${id}`),
});

export async function seal(p: Pairing, id: string, command: SendCommand, nonce = crypto.getRandomValues(new Uint8Array(12))): Promise<Envelope> {
  const ct = await crypto.subtle.encrypt(params(nonce, p.room, "p2a", id), p.sendKey, utf8.encode(JSON.stringify(command)));
  return { id, n: toB64(nonce), ct: toB64(new Uint8Array(ct)) };
}

/** Null when the message is not from our Android, was altered, or is of a kind this version does not know. */
export async function open(p: Pairing, e: Envelope): Promise<Incoming | null> {
  try {
    const plain = await crypto.subtle.decrypt(params(fromB64(e.n), p.room, "a2p", e.id), p.receiveKey, fromB64(e.ct));
    return parseIncoming(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)));
  } catch {
    return null;
  }
}

const STATES: readonly string[] = ["sending", "sent", "delivered", "failed", "unknown"];
const orNull = <T>(v: unknown, ok: (v: unknown) => v is T): T | null => (ok(v) ? v : null);
const isText = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function parseIncoming(v: Record<string, unknown> | null): Incoming | null {
  if (!v || !isNumber(v.ts)) return null;
  const ts = v.ts, name = orNull(v.name, isText);
  if (v.type === "sms" && isText(v.from) && isText(v.body)) return { type: "sms", from: v.from, name, body: v.body, ts, sim: orNull(v.sim, isNumber) };
  if (v.type === "missed") return { type: "missed", from: orNull(v.from, isText), name, ts };
  if (v.type === "call" && (v.dir === "in" || v.dir === "out"))
    return { type: "call", dir: v.dir, number: orNull(v.number, isText), name, ts, duration: Math.max(0, orNull(v.duration, isNumber) ?? 0) };
  if (v.type === "contacts" && isNumber(v.part) && isNumber(v.parts) && Array.isArray(v.list)
    && Number.isInteger(v.part) && Number.isInteger(v.parts) && v.part >= 0 && v.part < v.parts && v.parts <= 200)
    return { type: "contacts", ts, part: v.part, parts: v.parts, list: v.list.map(parseContact).filter((c) => c !== null) };
  if (v.type === "status" && isText(v.ref) && isText(v.state) && STATES.includes(v.state))
    return { type: "status", ref: v.ref, state: v.state as SendState, error: orNull(v.error, isText), ts };
  return null;
}

function parseContact(v: { n?: unknown; p?: unknown } | null): Contact | null {
  if (!v || !isText(v.n) || !Array.isArray(v.p)) return null;
  const phones = v.p.filter((p): p is [string, string] => Array.isArray(p) && isText(p[0]) && isText(p[1]));
  return phones.length ? { name: v.n, phones: phones.map(([label, number]) => ({ label, number })) } : null;
}

/** Accepts the code itself or the whole link from the QR code. Throws a message fit for the screen. */
export async function readPairingCode(input: string, origin: string): Promise<Pairing> {
  const code = /CB1\.([A-Za-z0-9_-]+)/.exec(input)?.[1];
  if (!code) throw new Error("That isn't a Call Bridge pairing code.");
  let v: Record<string, unknown>;
  let key: Uint8Array<ArrayBuffer>;
  try {
    v = JSON.parse(new TextDecoder().decode(fromB64(code)));
    key = fromB64(String(v.k));
  } catch {
    throw new Error("The pairing code is incomplete. Copy all of it and try again.");
  }
  if (v.v !== 1 || !isText(v.r) || !/^[\w-]{22}$/.test(v.r) || !isText(v.t) || !/^[\w-]{43}$/.test(v.t) || key.length !== 32)
    throw new Error("The pairing code is incomplete. Copy all of it and try again.");
  if (v.u !== origin) throw new Error(`This code is for ${isText(v.u) ? v.u : "another address"}. Open the app from there.`);
  return {
    origin, room: v.r, token: v.t, gateway: isText(v.g) ? v.g : "",
    receiveKey: await directionKey(key, v.r, "a2p"), sendKey: await directionKey(key, v.r, "p2a"),
  };
}

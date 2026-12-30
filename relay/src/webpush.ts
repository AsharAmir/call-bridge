import { fromB64, toB64, utf8 } from "./util";

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Real push services only, so the relay cannot be used to send requests to arbitrary hosts. */
export function isPushEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" && !url.port && !url.username && !url.password &&
    (url.hostname.endsWith(".push.apple.com") ||
      url.hostname === "fcm.googleapis.com" ||
      url.hostname === "updates.push.services.mozilla.com")
  );
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** RFC 8291 encryption in one aes128gcm record. `fixed` exists so tests can check the RFC's own example. */
export async function encryptPush(
  payload: Uint8Array,
  keys: Subscription["keys"],
  fixed?: { salt: Uint8Array; pair: CryptoKeyPair },
): Promise<Uint8Array> {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const pair = fixed?.pair ?? ((await crypto.subtle.generateKey(curve, true, ["deriveBits"])) as CryptoKeyPair);
  const theirs = fromB64(keys.p256dh);
  const ours = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const peer = await crypto.subtle.importKey("raw", theirs, curve, false, []);
  // workers-types names the peer key `$public`; the runtime and every other platform use `public`.
  const algorithm = { name: "ECDH", public: peer } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const shared = new Uint8Array(await crypto.subtle.deriveBits(algorithm, pair.privateKey, 256));
  const ikm = await hkdf(fromB64(keys.auth), shared, concat(utf8("WebPush: info\0"), theirs, ours), 32);
  const cek = await hkdf(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(payload, Uint8Array.of(2)));
  return concat(salt, Uint8Array.of(0, 0, 16, 0, ours.length), ours, new Uint8Array(sealed));
}

export async function vapidHeader(
  endpoint: string, publicKey: string, privateKey: string, subject: string, now = Date.now(),
): Promise<string> {
  const raw = fromB64(publicKey);
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: toB64(raw.slice(1, 33)), y: toB64(raw.slice(33, 65)), d: privateKey },
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"],
  );
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject };
  const unsigned = `${toB64(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })))}.${toB64(utf8(JSON.stringify(claims)))}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(unsigned));
  return `vapid t=${unsigned}.${toB64(signature)}, k=${publicKey}`;
}

/** Largest plaintext that fits the 4096-byte body push services must accept. */
export const MAX_PUSH_PAYLOAD = 3993;

/** Returns the push service's status, or 0 when it could not be reached. */
export async function sendPush(
  sub: Subscription, payload: string, vapid: { publicKey: string; privateKey: string; subject: string },
): Promise<number> {
  const body = await encryptPush(utf8(payload), sub.keys);
  const headers = {
    authorization: await vapidHeader(sub.endpoint, vapid.publicKey, vapid.privateKey, vapid.subject),
    "content-encoding": "aes128gcm",
    "content-type": "application/octet-stream",
    ttl: "86400",
    urgency: "high",
  };
  let status = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      status = (await fetch(sub.endpoint, { method: "POST", headers, body, redirect: "manual" })).status;
    } catch {
      status = 0;
    }
    if (status !== 0 && status !== 429 && status < 500) break;
  }
  return status;
}

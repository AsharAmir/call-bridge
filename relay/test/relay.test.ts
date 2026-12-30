import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { encryptPush, isPushEndpoint } from "../src/webpush";
import { b64, message, ORIGIN, type Relay, SETUP, sha, startRelay, until, VAPID } from "./harness";

let r: Relay;
beforeAll(async () => { r = await startRelay(); });
afterAll(() => r.mf.dispose());

const raw = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

test("push encryption reproduces the RFC 8291 example", async () => {
  const pub = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
  const p = Buffer.from(pub, "base64url");
  const jwk = { kty: "EC", crv: "P-256", x: p.subarray(1, 33).toString("base64url"), y: p.subarray(33).toString("base64url") };
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const pair = {
    publicKey: await crypto.subtle.importKey("jwk", jwk, curve, true, []),
    privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" }, curve, true, ["deriveBits"]),
  };
  const out = await encryptPush(new TextEncoder().encode("When I grow up, I want to be a watermelon"), {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg",
  }, { salt: raw("DGv6ra1nlYgDCS1FRnbzlw"), pair: pair as any });
  expect(Buffer.from(out).toString("base64url")).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("only real push services are accepted", () => {
  for (const ok of ["https://web.push.apple.com/abc", "https://api.push.apple.com/x", "https://fcm.googleapis.com/fcm/send/x"]) expect(isPushEndpoint(ok)).toBe(true);
  for (const bad of ["http://web.push.apple.com/a", "https://push.apple.com.evil.com/", "https://evilpush.apple.com.co/", "https://127.0.0.1/",
    "https://web.push.apple.com:8443/a", "https://u:p@web.push.apple.com/a", "nonsense", 5, null]) expect(isPushEndpoint(bad)).toBe(false);
});

test("creating a room needs the setup code, and rooms cannot be taken over", async () => {
  const body = { room: b64(16), androidTokenHash: sha("a"), phoneTokenHash: sha("b") };
  expect((await r.call("POST", "/v1/rooms", { body })).status).toBe(403);
  expect((await r.call("POST", "/v1/rooms", { body, headers: { "x-setup-code": SETUP + "x" } })).status).toBe(403);
  const headers = { "x-setup-code": SETUP };
  expect((await r.call("POST", "/v1/rooms", { headers, body: { ...body, room: "short" } })).status).toBe(400);
  expect((await r.call("POST", "/v1/rooms", { headers, body: { ...body, phoneTokenHash: body.androidTokenHash } })).status).toBe(400);
  expect((await r.call("POST", "/v1/rooms", { headers, body })).status).toBe(201);
  expect((await r.call("POST", "/v1/rooms", { headers, body: { ...body, androidTokenHash: sha("evil") } })).status).toBe(409);
});

test("every room request needs that room's own token", async () => {
  const one = await r.pair(), two = await r.pair();
  expect(one.status).toBe(201);
  expect((await r.call("GET", `${one.base}/messages`)).status).toBe(401);
  expect((await r.call("GET", `${one.base}/messages`, { token: two.phone })).status).toBe(401);
  expect((await r.call("GET", `${one.base}/messages`, { token: sha(one.phone) })).status).toBe(401);
  expect((await r.call("GET", `/v1/rooms/${b64(16)}/messages`, { token: one.phone })).status).toBe(404);
  expect((await r.call("GET", `${one.base}/status`, { token: one.phone })).status).toBe(200);
});

test("each phone can do only its own jobs", async () => {
  const p = await r.pair();
  expect((await r.call("DELETE", p.base, { token: p.phone })).status).toBe(403);
  expect((await r.call("POST", `${p.base}/heartbeat`, { token: p.phone, body: { calls: "ok", battery: 1, charging: true } })).status).toBe(403);
  expect((await r.call("PUT", `${p.base}/push`, { token: p.android, body: {} })).status).toBe(403);
  expect((await r.call("PUT", `${p.base}/push`, { token: p.phone, body: { endpoint: "https://evil.test/x", keys: { p256dh: b64(65), auth: b64(16) } } })).status).toBe(400);
});

test("messages arrive in order, go only to the other phone, and disappear once acknowledged", async () => {
  const p = await r.pair();
  const a = message(), b = message(), c = message();
  for (const m of [a, b]) expect((await r.call("POST", `${p.base}/messages`, { token: p.android, body: m })).status).toBe(200);
  await r.call("POST", `${p.base}/messages`, { token: p.phone, body: c });
  const get = async (token: string, after = 0) => (await (await r.call("GET", `${p.base}/messages?after=${after}`, { token })).json()) as any;
  const forPhone = await get(p.phone);
  expect(forPhone.messages.map((m: any) => m.id)).toEqual([a.id, b.id]);
  expect(forPhone.messages[0]).toMatchObject({ n: a.n, ct: a.ct });
  expect((await get(p.android)).messages.map((m: any) => m.id)).toEqual([c.id]);
  expect((await get(p.phone, forPhone.messages[0].seq)).messages.map((m: any) => m.id)).toEqual([b.id]);
  expect((await r.call("POST", `${p.base}/ack`, { token: p.phone, body: { seq: forPhone.messages[1].seq } })).status).toBe(204);
  expect((await get(p.phone)).messages).toEqual([]);
  expect((await get(p.android)).messages).toHaveLength(1);
});

test("a retried message is stored once, even after it was acknowledged", async () => {
  const p = await r.pair(), m = message({ notify: false });
  const send = async () => (await (await r.call("POST", `${p.base}/messages`, { token: p.phone, body: m })).json()) as any;
  const first = await send();
  expect(first.duplicate).toBe(false);
  expect(await send()).toEqual({ seq: first.seq, duplicate: true });
  await r.call("POST", `${p.base}/ack`, { token: p.android, body: { seq: first.seq } });
  expect(await send()).toEqual({ seq: first.seq, duplicate: true });
  expect(((await (await r.call("GET", `${p.base}/messages`, { token: p.android })).json()) as any).messages).toEqual([]);
});

test("long queues are paged", async () => {
  const p = await r.pair();
  for (let i = 0; i < 101; i += 20)
    await Promise.all(Array.from({ length: Math.min(20, 101 - i) }, () => r.call("POST", `${p.base}/messages`, { token: p.android, body: message() })));
  const one = (await (await r.call("GET", `${p.base}/messages`, { token: p.phone })).json()) as any;
  expect([one.messages.length, one.more]).toEqual([100, true]);
  const two = (await (await r.call("GET", `${p.base}/messages?after=${one.messages[99].seq}`, { token: p.phone })).json()) as any;
  expect([two.messages.length, two.more]).toEqual([1, false]);
});

test("malformed input is refused", async () => {
  const p = await r.pair();
  const post = async (body: unknown) => (await r.call("POST", `${p.base}/messages`, { token: p.android, body })).status;
  expect(await post("{")).toBe(400);
  expect(await post("[]")).toBe(400);
  expect(await post(message({ id: "x" }))).toBe(400);
  expect(await post(message({ ct: "not base64!" }))).toBe(400);
  expect(await post(message({ ct: "a".repeat(17000) }))).toBe(413);
  expect((await r.call("GET", `${p.base}/messages?after=-1`, { token: p.phone })).status).toBe(400);
  expect((await r.call("POST", `${p.base}/ack`, { token: p.phone, body: { seq: "1; DROP TABLE messages" } })).status).toBe(400);
  expect((await r.call("POST", `${p.base}/heartbeat`, { token: p.android, body: { calls: "ok", battery: 101, charging: true } })).status).toBe(400);
});

async function socket(p: { base: string }, headers: Record<string, string>) {
  const res = await r.mf.dispatchFetch(ORIGIN + `${p.base}/ws`, { headers: { upgrade: "websocket", ...headers } });
  const got: string[] = [];
  const ws = res.webSocket;
  if (ws) {
    ws.accept();
    ws.addEventListener("message", (e: any) => got.push(String(e.data)));
  }
  return { res, ws, got };
}

test("sockets wake the right phone, from either kind of client", async () => {
  const p = await r.pair();
  const phone = await socket(p, { "sec-websocket-protocol": `bridge.v1, tok.${p.phone}` });
  expect([phone.res.status, phone.res.headers.get("sec-websocket-protocol")]).toEqual([101, "bridge.v1"]);
  const android = await socket(p, { authorization: `Bearer ${p.android}` });
  expect((await socket(p, { "sec-websocket-protocol": "bridge.v1, tok.wrong" })).res.status).toBe(401);
  await r.call("POST", `${p.base}/messages`, { token: p.android, body: message() });
  await until(() => phone.got.includes('{"op":"new"}'));
  expect(android.got).toEqual([]);
  android.ws!.send("ping");
  await until(() => android.got.includes("pong"));
});

test("unpairing wipes the room and disconnects", async () => {
  const p = await r.pair();
  await r.call("POST", `${p.base}/messages`, { token: p.android, body: message() });
  // A standard client over a real socket, as a phone would connect.
  const { host } = await r.mf.ready;
  const ws = new WebSocket(`ws://${host}${p.base}/ws`, ["bridge.v1", `tok.${p.phone}`]);
  let nudged = false;
  ws.onmessage = () => { nudged = true; };
  await until(() => ws.readyState === WebSocket.OPEN);
  expect((await r.call("DELETE", p.base, { token: p.android })).status).toBe(204);
  await until(() => nudged && ws.readyState >= WebSocket.CLOSING);
  expect((await r.call("GET", `${p.base}/messages`, { token: p.phone })).status).toBe(404);
});

/** A phone's push subscription, able to decrypt what the relay sends. */
function subscriber() {
  const ecdh = createECDH("prime256v1");
  const pub = ecdh.generateKeys(), auth = randomBytes(16);
  const open = (body: Buffer) => {
    const salt = body.subarray(0, 16), server = body.subarray(21, 21 + body[20]!), sealed = body.subarray(21 + body[20]!);
    const ikm = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(server), auth, Buffer.concat([Buffer.from("WebPush: info\0"), pub, server]), 32));
    const key = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16));
    const d = createDecipheriv("aes-128-gcm", key, Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12)));
    d.setAuthTag(sealed.subarray(-16));
    return JSON.parse(Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]).subarray(0, -1).toString());
  };
  return { open, sub: (path: string) => ({ endpoint: `https://web.push.apple.com/${path}`, keys: { p256dh: pub.toString("base64url"), auth: auth.toString("base64url") } }) };
}

test("a new text is pushed encrypted, signed for Apple, and only when asked", async () => {
  const p = await r.pair(), s = subscriber(), path = b64(8);
  expect((await r.call("PUT", `${p.base}/push`, { token: p.phone, body: s.sub(path) })).status).toBe(204);
  const mine = () => r.pushes.filter((x) => x.url.endsWith(path));
  await r.call("POST", `${p.base}/messages`, { token: p.android, body: message({ notify: false }) });
  const m = message({ notify: true });
  await r.call("POST", `${p.base}/messages`, { token: p.android, body: m });
  await until(() => mine().length > 0);
  expect(mine()).toHaveLength(1);
  expect(s.open(mine()[0]!.body)).toMatchObject({ t: "msg", id: m.id, ct: m.ct, n: m.n });

  const [, jwt, k] = /^vapid t=(.+), k=(.+)$/.exec(mine()[0]!.headers.authorization!)!;
  const [h, c, sig] = jwt!.split(".");
  const claims = JSON.parse(Buffer.from(c!, "base64url").toString());
  expect(claims).toMatchObject({ aud: "https://web.push.apple.com", sub: ORIGIN });
  expect(claims.exp * 1000 - Date.now()).toBeLessThan(24 * 3600 * 1000);
  const pub = Buffer.from(k!, "base64url");
  expect(k).toBe(VAPID.publicKey);
  const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") } });
  expect(verify("sha256", Buffer.from(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url"))).toBe(true);

  await r.call("POST", `${p.base}/messages`, { token: p.android, body: message({ notify: true, ct: "A".repeat(6000) }) });
  await until(() => mine().length === 2);
  expect(s.open(mine()[1]!.body)).toEqual({ t: "fetch" });
});

test("a dead subscription is dropped after one refusal", async () => {
  const p = await r.pair(), path = b64(8);
  await r.call("PUT", `${p.base}/push`, { token: p.phone, body: subscriber().sub(path) });
  r.replies.push(410);
  const mine = () => r.pushes.filter((x) => x.url.endsWith(path)).length;
  await r.call("POST", `${p.base}/messages`, { token: p.android, body: message({ notify: true }) });
  await until(() => mine() === 1);
  await new Promise((f) => setTimeout(f, 100));
  await r.call("POST", `${p.base}/messages`, { token: p.android, body: message({ notify: true }) });
  await new Promise((f) => setTimeout(f, 200));
  expect(mine()).toBe(1);
});

test("the phone is told once when the Android goes quiet, once when calls stay down, and once on recovery", async () => {
  const quick = await startRelay(700);
  try {
    const p = await quick.pair(), s = subscriber(), path = b64(8);
    await quick.call("PUT", `${p.base}/push`, { token: p.phone, body: s.sub(path) });
    const states = () => quick.pushes.map((x) => s.open(x.body).state);
    const beat = (calls: string) => quick.call("POST", `${p.base}/heartbeat`, { token: p.android, body: { calls, battery: 80, charging: true } });
    const status = async () => (await (await quick.call("GET", `${p.base}/status`, { token: p.phone })).json()) as any;
    expect(await status()).toMatchObject({ seenAt: null, online: false, pending: 0 });
    await beat("ok");
    expect(await status()).toMatchObject({ online: true, calls: "ok", battery: 80 });
    await until(() => states().length === 1);
    expect(states()).toEqual(["offline"]);
    await new Promise((f) => setTimeout(f, 900));
    expect(states()).toEqual(["offline"]);
    await beat("ok");
    await until(() => states().length === 2);
    for (let i = 0; i < 5; i++) { await beat("down"); await new Promise((f) => setTimeout(f, 200)); }
    await until(() => states().length === 3);
    await beat("off");
    await until(() => states().length === 4);
    expect(states()).toEqual(["offline", "ok", "calls_down", "ok"]);
  } finally {
    await quick.mf.dispose();
  }
});

test("pages are served from the assets binding", async () => {
  expect(await (await r.call("GET", "/")).text()).toBe("asset");
});

// Stands in for the Samsung during development: pairs, sends sample texts, answers "send" commands, sends heartbeats.
// Usage: node relay/fake-android.mjs [relay origin] [setup code]. Prints the pairing link.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const origin = process.argv[2] ?? "http://localhost:8787";
const setup = process.argv[3] ?? /^SETUP_CODE=(.+)$/m.exec(readFileSync(new URL(".dev.vars", import.meta.url), "utf8"))[1];
const b64 = (b) => Buffer.from(b).toString("base64url"), sha = (s) => createHash("sha256").update(s).digest("hex");
const room = b64(randomBytes(16)), token = b64(randomBytes(32)), phone = b64(randomBytes(32)), key = randomBytes(32);
const dirKey = (dir) => Buffer.from(hkdfSync("sha256", key, room, `call-bridge/v1/${dir}`, 32));
const aad = (dir, id) => Buffer.from(`call-bridge/v1|${room}|${dir}|${id}`);
const api = async (method, path, body, headers = {}) => {
  const res = await fetch(`${origin}/v1/rooms${path}`, { method, headers: { authorization: `Bearer ${token}`, ...headers }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path.replace(room, "<room>")}: ${res.status} ${await res.text()}`);
  return res.status === 204 || res.status === 201 ? null : res.json();
};
const send = (payload, notify = true) => {
  const id = randomUUID(), n = randomBytes(12), c = createCipheriv("aes-256-gcm", dirKey("a2p"), n).setAAD(aad("a2p", id));
  const ct = Buffer.concat([c.update(JSON.stringify(payload)), c.final(), c.getAuthTag()]);
  return api("POST", `/${room}/messages`, { id, n: b64(n), ct: b64(ct), notify });
};
const open = (m) => {
  const raw = Buffer.from(m.ct, "base64url"), d = createDecipheriv("aes-256-gcm", dirKey("p2a"), Buffer.from(m.n, "base64url")).setAAD(aad("p2a", m.id));
  d.setAuthTag(raw.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(0, -16)), d.final()]).toString());
};

await api("POST", "", { room, androidTokenHash: sha(token), phoneTokenHash: sha(phone) }, { "x-setup-code": setup });
const code = "CB1." + b64(JSON.stringify({ v: 1, u: origin, r: room, t: phone, k: b64(key), g: "demo-gateway@sip.linphone.org" }));
console.log(`${origin}/#pair=${code}`);

const beat = () => api("POST", `/${room}/heartbeat`, { calls: "ok", battery: 84, charging: true });
await beat();
setInterval(() => beat().catch((e) => console.error(e.message)), 60000);
const now = Date.now();
const people = [["Ali", ["mobile", "0300 1234567"]], ["Ali Khan", ["mobile", "+92 321 5550101"], ["work", "042 35550102"]], ["Ammi", ["mobile", "0333-5550103"]],
  ["Bilal Ahmed", ["mobile", "0345 5550104"]], ["Dr. Sana Malik", ["work", "+924235761234"]], ["Élodie Martin", ["mobile", "+33 6 12 34 56 78"]], ["زینب", ["mobile", "03015550105"]],
  ...Array.from({ length: 120 }, (_, i) => [`${"ABCDFGHIJKLMNOPRSTUWYZ"[i % 22]}${["asim", "ina", "oor", "eha"][i % 4]} ${["Raza", "Iqbal", "Shah"][i % 3]} ${i}`, ["mobile", `03${10 + (i % 40)}${String(5551000 + i)}`]])];
// Out of order and in two parts, as a retry could deliver them.
for (const part of [1, 0]) await send({ type: "contacts", ts: now, part, parts: 2, list: people.slice(part * 60, part ? undefined : 60).map(([n, ...p]) => ({ n, p })) }, false);
await send({ type: "sms", from: "+923001234567", name: "Ali", body: "Are you coming tonight?", ts: now - 26 * 3600e3, sim: 1 });
await send({ type: "sms", from: "8558", name: null, body: "Your verification code is 482193. Do not share it.", ts: now - 3600e3, sim: 1 });
await send({ type: "sms", from: "JAZZ", name: null, body: "آپ کا بیلنس 50 روپے ہے 🙂", ts: now - 1800e3, sim: 1 });
await send({ type: "call", dir: "out", number: "03001234567", name: "Ali", ts: now - 50 * 3600e3, duration: 0 }, false);
await send({ type: "call", dir: "in", number: "+924235761234", name: "Dr. Sana Malik", ts: now - 27 * 3600e3, duration: 431 }, false);
await send({ type: "call", dir: "out", number: "+923211112222", name: null, ts: now - 7200e3, duration: 38 }, false);
await send({ type: "missed", from: "03001234567", name: "Ali", ts: now - 660e3 });
await send({ type: "missed", from: "03001234567", name: "Ali", ts: now - 600e3 });
await send({ type: "missed", from: null, name: null, ts: now - 400e3 });
await send({ type: "sms", from: "+923211112222", name: null, body: "<img src=x onerror=alert(1)><b>not bold</b>", ts: now - 300e3, sim: 1 });

for (;;) {
  const { messages } = await api("GET", `/${room}/messages`);
  for (const m of messages) {
    const c = open(m);
    console.log("send command:", c.to, JSON.stringify(c.body));
    for (const state of ["sending", c.body === "fail" ? "failed" : "sent", ...(c.body === "fail" ? [] : ["delivered"])]) {
      await new Promise((r) => setTimeout(r, 300));
      await send({ type: "status", ref: m.id, state, error: state === "failed" ? "no_service" : null, ts: Date.now() }, state === "failed");
    }
    await api("POST", `/${room}/ack`, { seq: m.seq });
    if (c.body !== "fail") setTimeout(() => send({ type: "sms", from: c.to, name: null, body: `Got it: ${c.body}`, ts: Date.now(), sim: 1 }), 800);
  }
  await new Promise((r) => setTimeout(r, 500));
}

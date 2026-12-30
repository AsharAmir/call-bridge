// Regenerates test-vectors.json using Node's crypto, independent of the web and Android code.
import { createCipheriv, createHash, hkdfSync } from "node:crypto";
import { writeFileSync } from "node:fs";
const b64 = (b) => Buffer.from(b).toString("base64url");
const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const room = b64(Buffer.alloc(16, 7)), phoneToken = b64(Buffer.alloc(32, 9));
const cases = [
  ["a2p", "11111111-1111-4111-8111-111111111111", { type: "sms", from: "+923001234567", name: "Ali", body: "Your code is 4821", ts: 1767100000000, sim: 1 }],
  ["a2p", "22222222-2222-4222-8222-222222222222", { type: "sms", from: "JAZZ", name: null, body: "آپ کا بیلنس 50 روپے ہے 🙂", ts: 1767100000001, sim: null }],
  ["p2a", "33333333-3333-4333-8333-333333333333", { type: "send", to: "+923001234567", body: "On my way", sim: null, ts: 1767100000002 }],
].map(([dir, id, payload], i) => {
  const dk = Buffer.from(hkdfSync("sha256", key, room, `call-bridge/v1/${dir}`, 32));
  const nonce = Buffer.alloc(12, i + 1), aad = `call-bridge/v1|${room}|${dir}|${id}`, plaintext = JSON.stringify(payload);
  const c = createCipheriv("aes-256-gcm", dk, nonce); c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final(), c.getAuthTag()]);
  return { dir, id, directionKey: b64(dk), aad, n: b64(nonce), plaintext, ct: b64(ct) };
});
const pairing = { v: 1, u: "https://bridge.example.workers.dev", r: room, t: phoneToken, k: b64(key), g: "gw@sip.linphone.org" };
writeFileSync(new URL("./test-vectors.json", import.meta.url), JSON.stringify({
  key: b64(key), room, phoneToken, phoneTokenHash: createHash("sha256").update(phoneToken).digest("hex"),
  pairing, pairingCode: "CB1." + b64(JSON.stringify(pairing)), messages: cases }, null, 2) + "\n");

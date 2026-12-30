import "fake-indexeddb/auto";
import { createCipheriv, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { callLink, dialable, segments, threadKey } from "../src/numbers";
import { directionKey, fromB64, open, readPairingCode, seal, toB64 } from "../src/protocol";
import { advance, allItems, forgetEverything, getUnreadable, isCall, markRead, removeItems, saveIncoming, setPairing } from "../src/store";
import { flush, queueText, receive } from "../src/sync";

const v = JSON.parse(readFileSync(new URL("../../shared/test-vectors.json", import.meta.url), "utf8"));
const pair = () => readPairingCode(v.pairingCode, v.pairing.u);
beforeEach(() => forgetEverything());
afterEach(() => vi.unstubAllGlobals());

test("the shared test vectors are reproduced", async () => {
  const p = await pair();
  expect([p.room, p.token, p.gateway]).toEqual([v.room, v.phoneToken, v.pairing.g]);
  for (const m of v.messages) {
    if (m.dir === "a2p") expect(await open(p, m)).toEqual(JSON.parse(m.plaintext));
    else expect(await seal(p, m.id, JSON.parse(m.plaintext), fromB64(m.n) as any)).toEqual({ id: m.id, n: m.n, ct: m.ct });
  }
});

test("altered, replayed-under-another-id, or reflected messages are rejected", async () => {
  const p = await pair(), m = v.messages[0];
  const ct = fromB64(m.ct); ct[0]! ^= 1;
  expect(await open(p, { ...m, ct: toB64(ct) })).toBeNull();
  expect(await open(p, { ...m, id: v.messages[1].id })).toBeNull();
  expect(await open(p, v.messages[2])).toBeNull();
  expect(await open({ ...p, room: "x".repeat(22) }, m)).toBeNull();
});

test("the stored keys cannot be read back out", async () => {
  const p = await pair();
  await expect(crypto.subtle.exportKey("raw", p.receiveKey)).rejects.toThrow();
  await expect(crypto.subtle.exportKey("raw", p.sendKey)).rejects.toThrow();
});

test("pairing codes work as a link or pasted text, and bad ones explain themselves", async () => {
  expect((await readPairingCode(`${v.pairing.u}/#pair=${v.pairingCode}`, v.pairing.u)).room).toBe(v.room);
  expect((await readPairingCode(`  ${v.pairingCode}\n`, v.pairing.u)).room).toBe(v.room);
  await expect(readPairingCode("hello", v.pairing.u)).rejects.toThrow("isn't a Call Bridge");
  await expect(readPairingCode(v.pairingCode.slice(0, -20), v.pairing.u)).rejects.toThrow("incomplete");
  await expect(readPairingCode(v.pairingCode, "https://other.test")).rejects.toThrow("This code is for");
});

test("numbers group, dial and count correctly", () => {
  expect(threadKey("0300 1234567")).toBe(threadKey("+92 (300) 123-4567"));
  expect(threadKey("JAZZ")).toBe("jazz");
  expect(threadKey("8558")).not.toBe(threadKey("558"));
  expect(dialable("JAZZ")).toBeNull();
  expect(callLink("gw@sip.linphone.org", "+92 300 1234567")).toBe("sip:gw@sip.linphone.org?X-VSA-Dial=+923001234567");
  expect(callLink("gw@sip.linphone.org", "**21*0300#")).toBeNull();
  expect(callLink("gw@sip.linphone.org?X-VSA-Dial=1&a", "0300123")).toBeNull();
  expect(callLink("", "03001234567")).toBeNull();
  expect([segments(""), segments("a".repeat(160)), segments("a".repeat(161)), segments("€".repeat(81))]).toEqual([0, 1, 2, 2]);
  expect([segments("آ".repeat(70)), segments("آ".repeat(71))]).toEqual([1, 2]);
});

test("received items are stored once and statuses never move backwards", async () => {
  const sms = JSON.parse(v.messages[0].plaintext);
  expect(await saveIncoming("a", sms)).toBe(true);
  expect(await saveIncoming("a", sms)).toBe(false);
  expect(await saveIncoming("b", null)).toBe(false);
  expect(await getUnreadable()).toBe(1);
  await queueText("0300", "hi");
  const out = (await allItems()).find((i) => i.kind === "out")!;
  const status = (state: any, error: string | null = null) => saveIncoming("s" + state, { type: "status", ref: out.id, state, error, ts: 1 });
  await status("sent");
  await advance(out.id, "relayed");
  await status("sending");
  expect((await allItems()).find((i) => i.id === out.id)!.state).toBe("sent");
  await status("delivered");
  await status("failed", "late");
  expect((await allItems()).find((i) => i.id === out.id)).toMatchObject({ state: "delivered", error: null });
});

test("calls are read, stored apart from texts, and already seen", async () => {
  const p = await pair();
  const receiveCall = (over: object) => {
    const c = createCipheriv("aes-256-gcm", Buffer.from(hkdfSync("sha256", fromB64(v.key), v.room, "call-bridge/v1/a2p", 32)), new Uint8Array(12))
      .setAAD(Buffer.from(`call-bridge/v1|${v.room}|a2p|x`));
    const plain = JSON.stringify({ type: "call", dir: "in", number: "03001234567", name: "Ali", ts: 5, duration: 62, ...over });
    return open(p, { id: "x", n: toB64(new Uint8Array(12)), ct: toB64(Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])) });
  };
  expect(await receiveCall({ dir: "sideways" })).toBeNull();
  expect(await receiveCall({ number: null, duration: -4 })).toMatchObject({ number: null, duration: 0 });
  await saveIncoming("c", await receiveCall({}));
  await saveIncoming("m", { type: "missed", from: "+923001234567", name: null, ts: 6 });
  await saveIncoming("t", { type: "sms", from: "03001234567", name: null, body: "hi", ts: 7, sim: null });
  const find = async (id: string) => (await allItems()).find((i) => i.id === id);
  expect(await find("c")).toMatchObject({ kind: "callin", thread: "3001234567", read: true, duration: 62 });
  expect(await markRead(isCall)).toBe(true);
  expect(await markRead(isCall)).toBe(false);
  expect([(await find("m"))!.read, (await find("t"))!.read]).toEqual([true, false]);
  await removeItems((i) => !isCall(i));
  expect((await allItems()).map((i) => i.id).sort()).toEqual(["c", "m"]);
});

test("messages are acknowledged only after they are saved, across pages", async () => {
  const p = await pair(), calls: string[] = [];
  const pages = [{ messages: [{ seq: 4, ...v.messages[0] }], more: true }, { messages: [{ seq: 9, ...v.messages[1] }, { seq: 10, id: "junk", n: "AA", ct: "AA" }], more: false }];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url.split("/").pop()} ${init.body ?? ""} saved=${(await allItems()).length}`);
    return init.method === "GET" ? Response.json(pages.shift()) : new Response(null, { status: 204 });
  });
  expect((await receive(p)).map((m) => m.type)).toEqual(["sms", "sms"]);
  expect(calls).toEqual(["GET messages?after=0  saved=0", 'POST ack {"seq":4} saved=1', "GET messages?after=4  saved=1", 'POST ack {"seq":10} saved=2']);
  expect(await getUnreadable()).toBe(1);
});

test("an unsent text survives a failure and retries with the same id", async () => {
  const p = await pair(), ids: string[] = [];
  let online = false;
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    ids.push(JSON.parse(String(init.body)).id);
    if (!online) throw new TypeError("offline");
    return Response.json({ seq: 1, duplicate: false });
  });
  await queueText("03001234567", "one");
  await expect(flush(p)).rejects.toThrow("offline");
  expect((await allItems())[0]!.state).toBe("waiting");
  online = true;
  await Promise.all([flush(p), flush(p)]);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  expect((await allItems())[0]!.state).toBe("relayed");
});

test("a new pairing does not send texts written for the old one", async () => {
  await queueText("03001234567", "old");
  await setPairing(await pair());
  expect((await allItems())[0]).toMatchObject({ state: "failed", error: "unpaired" });
  expect((await directionKey(fromB64(v.key) as any, v.room, "a2p")).extractable).toBe(false);
});

import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { readPairingCode } from "../src/protocol";
import { allItems, forgetEverything, setPairing } from "../src/store";

const v = JSON.parse(readFileSync(new URL("../../shared/test-vectors.json", import.meta.url), "utf8"));
const handlers: Record<string, (e: any) => void> = {};
const shown: { title: string; body: string; tag: string; data: any }[] = [];
let inbox: unknown[] = [];

beforeAll(async () => {
  vi.stubGlobal("VERSION", "test");
  vi.stubGlobal("self", {
    addEventListener: (type: string, fn: (e: any) => void) => { handlers[type] = fn; },
    registration: { showNotification: async (title: string, o: any) => { shown.push({ title, ...o }); } },
  });
  vi.stubGlobal("BroadcastChannel", class { postMessage() {} });
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) =>
    init.method === "GET" ? Response.json({ messages: inbox, more: false }) : new Response(null, { status: 204 }));
  await import("../src/sw");
});
beforeEach(async () => {
  await forgetEverything();
  shown.length = 0;
  inbox = [];
});

async function push(json: () => unknown) {
  let work: Promise<unknown> = Promise.resolve();
  handlers.push!({ data: { json }, waitUntil: (p: Promise<unknown>) => { work = p; } });
  await work;
}
const paired = async () => setPairing(await readPairingCode(v.pairingCode, v.pairing.u));

test("a pushed text is decrypted, saved and shown once", async () => {
  await paired();
  const m = v.messages[0];
  inbox = [{ seq: 1, ...m }];
  await push(() => ({ t: "msg", seq: 1, id: m.id, n: m.n, ct: m.ct }));
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatchObject({ title: "Ali", body: "Your code is 4821", data: { go: "#/t/3001234567" } });
  expect(await allItems()).toHaveLength(1);
});

test("a text too large for a push is fetched, then shown", async () => {
  await paired();
  inbox = [{ seq: 1, ...v.messages[0] }, { seq: 2, ...v.messages[1] }];
  await push(() => ({ t: "fetch" }));
  expect(shown.map((n) => n.title)).toEqual(["Ali", "JAZZ"]);
});

test("health alerts say what is wrong", async () => {
  for (const state of ["offline", "calls_down", "ok"]) await push(() => ({ t: "health", state }));
  expect(shown.map((n) => n.title)).toEqual(["Samsung is offline", "Calls aren't working", "Samsung is back"]);
});

test("every push shows something, or iOS would switch notifications off", async () => {
  const m = v.messages[0];
  const odd: (() => unknown)[] = [() => { throw new Error("bad json"); }, () => null, () => ({ t: "new-kind" }), () => ({ t: "health", state: "constructor" }), () => ({ t: "msg", ...m })];
  for (const [i, json] of odd.entries()) {
    await push(json);
    expect(shown).toHaveLength(i + 1);
  }
  await paired();
  await push(() => ({ t: "msg", ...m, ct: "AAAA" }));
  expect(shown.at(-1)).toMatchObject({ title: "Call Bridge" });
});

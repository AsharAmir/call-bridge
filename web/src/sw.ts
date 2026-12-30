/// <reference lib="webworker" />
import { threadKey } from "./numbers";
import { type Incoming, open } from "./protocol";
import { allItems, getPairing, saveIncoming } from "./store";
import { flush, receive } from "./sync";

declare const VERSION: string;
declare const self: ServiceWorkerGlobalScope;

const CACHE = `shell-${VERSION}`;
const SHELL = ["/", "/app.js", "/style.css", "/manifest.webmanifest", "/icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/v1/")) return;
  const key = e.request.mode === "navigate" ? "/" : e.request;
  e.respondWith(caches.match(key).then((hit) => hit ?? fetch(e.request)));
});

/** `go` is the screen a tap opens. */
interface Note { title: string; body: string; tag: string; go?: string }

function describe(m: Incoming): Note | null {
  if (m.type === "call" || m.type === "contacts") return null;
  if (m.type === "status")
    return m.state === "failed" || m.state === "unknown"
      ? { title: "Text not sent", body: "Open the app to see which one.", tag: "send-failed" } : null;
  const who = m.name ?? m.from ?? "Private number", thread = threadKey(m.from ?? "Private number");
  // Tagged by time so a second text from the same person does not replace the first.
  return { title: who, body: m.type === "sms" ? m.body : "Missed call", tag: `${m.type}-${thread}-${m.ts}`, go: m.type === "sms" ? `#/t/${encodeURIComponent(thread)}` : "#/" };
}

const HEALTH: Record<string, Note> = {
  offline: { title: "Samsung is offline", body: "Calls and texts won't arrive until it reconnects.", tag: "health" },
  calls_down: { title: "Calls aren't working", body: "Texts still work. Shizuku may need restarting on the Samsung.", tag: "health" },
  ok: { title: "Samsung is back", body: "Calls and texts are working again.", tag: "health" },
};

async function onPush(data: any): Promise<void> {
  // iOS cancels the subscription of an app that receives a push and shows nothing, so every path shows something.
  let notes: Note[] = [];
  const p = await getPairing().catch(() => undefined);
  if (data?.t === "health" && Object.hasOwn(HEALTH, data.state)) notes = [HEALTH[data.state]!];
  else if (p && data?.t === "msg") {
    const m = await open(p, data);
    if (m) {
      await saveIncoming(data.id, m).catch(() => false);
      notes = [describe(m)].filter((n) => n !== null);
    }
  } else if (p) notes = (await receive(p).catch(() => [])).map(describe).filter((n) => n !== null);
  if (!notes.length) notes = [{ title: "Call Bridge", body: "Something new arrived. Open the app to see it.", tag: "generic" }];
  for (const n of notes) {
    await self.registration.showNotification(n.title, { body: n.body, tag: n.tag, icon: "/icon-192.png", data: { go: n.go ?? "#/texts" } });
  }
  // Fetching also acknowledges, which clears the message from the relay.
  if (p && data?.t === "msg") await receive(p).catch(() => []);
  if (p) await flush(p).catch(() => {});
  const unread = (await allItems().catch(() => [])).filter((i) => !i.read).length;
  await (navigator as Navigator & { setAppBadge?(n: number): Promise<void> }).setAppBadge?.(unread).catch(() => {});
  new BroadcastChannel("bridge").postMessage("changed");
}
self.addEventListener("push", (e) => {
  let data: unknown = null;
  try {
    data = e.data?.json();
  } catch {
    // Shown as a generic notification.
  }
  e.waitUntil(onPush(data));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const hash = (e.notification.data as { go?: string } | null)?.go ?? "#/";
  e.waitUntil((async () => {
    const [client] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!client) return void (await self.clients.openWindow(`/${hash}`));
    client.postMessage({ go: hash });
    await client.focus();
  })());
});

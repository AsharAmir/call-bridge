import { threadKey } from "./numbers";
import type { Contact, Incoming, Pairing, SendState } from "./protocol";

export type OutState = "waiting" | "relayed" | SendState;
export interface Item {
  id: string;
  thread: string;
  /** Texts are `in` and `out`; the rest are calls. */
  kind: "in" | "out" | "missed" | "callin" | "callout";
  address: string;
  name: string | null;
  body: string;
  ts: number;
  read: boolean;
  /** Seconds, for answered calls. */
  duration?: number;
  state?: OutState;
  error?: string | null;
}

export const isCall = (i: Item) => i.kind !== "in" && i.kind !== "out";

interface ContactList { ts: number; list: Contact[] }
interface ContactParts { ts: number; parts: (Contact[] | null)[] }

const RANK: Record<OutState, number> = { waiting: 0, relayed: 1, sending: 2, unknown: 3, sent: 4, failed: 5, delivered: 6 };

let opening: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("call-bridge", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("kv");
      req.result.createObjectStore("items", { keyPath: "id" }).createIndex("thread", "thread");
    };
    req.onsuccess = () => {
      // iOS may drop the connection while the app is in the background.
      req.result.onclose = () => { opening = null; };
      resolve(req.result);
    };
    req.onerror = () => { opening = null; reject(req.error); };
  });
  return opening;
}

/** Runs `work` in one transaction and resolves only after it is committed. */
async function tx<T>(stores: string[], mode: IDBTransactionMode, work: (t: IDBTransaction, done: (v: T) => void) => void): Promise<T> {
  const t = (await db()).transaction(stores, mode);
  return new Promise((resolve, reject) => {
    let result: T;
    t.oncomplete = () => resolve(result);
    t.onerror = t.onabort = () => reject(t.error);
    work(t, (v) => { result = v; });
  });
}
const read = <T>(store: string, get: (s: IDBObjectStore) => IDBRequest) =>
  tx<T>([store], "readonly", (t, done) => { const r = get(t.objectStore(store)); r.onsuccess = () => done(r.result); });

export const getPairing = () => read<Pairing | undefined>("kv", (s) => s.get("pairing"));
export const getUnreadable = async () => (await read<number | undefined>("kv", (s) => s.get("unreadable"))) ?? 0;
export const getContacts = async (): Promise<ContactList> => (await read<ContactList | undefined>("kv", (s) => s.get("contacts"))) ?? { ts: 0, list: [] };
export const allItems = () => read<Item[]>("items", (s) => s.getAll());
export const waitingItems = async () => (await allItems()).filter((i) => i.state === "waiting").sort((a, b) => a.ts - b.ts);

/** A new pairing keeps old conversations, but old unsent texts belong to a queue that is gone. */
export const setPairing = (p: Pairing) =>
  tx<void>(["kv", "items"], "readwrite", (t) => {
    t.objectStore("kv").put(p, "pairing");
    t.objectStore("kv").delete("unreadable");
    // The next Samsung sends its own list, and its clock may be behind this one's.
    t.objectStore("kv").delete("contacts");
    t.objectStore("kv").delete("contactParts");
    const items = t.objectStore("items");
    const r = items.getAll();
    r.onsuccess = () => {
      for (const i of r.result as Item[]) if (i.state === "waiting") items.put({ ...i, state: "failed", error: "unpaired" } satisfies Item);
    };
  });

export const forgetEverything = () =>
  tx<void>(["kv", "items"], "readwrite", (t) => { t.objectStore("kv").clear(); t.objectStore("items").clear(); });

/** Saves one received message; true if it was new. Safe to call twice, from the page and the worker at once. */
export function saveIncoming(id: string, m: Incoming | null): Promise<boolean> {
  return tx<boolean>(["kv", "items"], "readwrite", (t, done) => {
    const items = t.objectStore("items");
    done(false);
    if (!m) {
      const kv = t.objectStore("kv"), r = kv.get("unreadable");
      r.onsuccess = () => kv.put((r.result ?? 0) + 1, "unreadable");
      return;
    }
    if (m.type === "contacts") return saveContacts(t.objectStore("kv"), m, done);
    if (m.type === "status") {
      const r = items.get(m.ref);
      r.onsuccess = () => {
        const item = r.result as Item | undefined;
        if (!item?.state || RANK[m.state] <= RANK[item.state]) return;
        items.put({ ...item, state: m.state, error: m.error } satisfies Item);
        done(true);
      };
      return;
    }
    const r = items.get(id);
    r.onsuccess = () => {
      if (r.result) return;
      const address = (m.type === "call" ? m.number : m.from) ?? "Private number";
      const base = { id, thread: threadKey(address), address, name: m.name, body: "", ts: m.ts, read: false };
      items.put((m.type === "sms" ? { ...base, kind: "in", body: m.body }
        : m.type === "missed" ? { ...base, kind: "missed" }
        : { ...base, kind: m.dir === "in" ? "callin" : "callout", read: true, duration: m.duration }) satisfies Item);
      done(true);
    };
  });
}

/** Collects the parts of a contact list; `done(true)` once the new list is complete and in use. */
function saveContacts(kv: IDBObjectStore, m: Extract<Incoming, { type: "contacts" }>, done: (v: boolean) => void): void {
  const current = kv.get("contacts"), partial = kv.get("contactParts");
  // Requests finish in order, so both results are there.
  partial.onsuccess = () => {
    const have = partial.result as ContactParts | undefined;
    if (m.ts <= Math.max((current.result as ContactList | undefined)?.ts ?? 0, (have?.ts ?? 0) - 1)) return;
    const parts = have?.ts === m.ts && have.parts.length === m.parts ? have.parts : Array<Contact[] | null>(m.parts).fill(null);
    parts[m.part] = m.list;
    if (parts.includes(null)) return void kv.put({ ts: m.ts, parts } satisfies ContactParts, "contactParts");
    kv.put({ ts: m.ts, list: parts.flatMap((p) => p!) } satisfies ContactList, "contacts");
    kv.delete("contactParts");
    done(true);
  };
}

export const addOutgoing = (id: string, to: string, body: string, ts: number) =>
  tx<void>(["items"], "readwrite", (t) => {
    t.objectStore("items").add({ id, thread: threadKey(to), kind: "out", address: to, name: null, body, ts, read: true, state: "waiting", error: null } satisfies Item);
  });

/** Moves an outgoing text forward; never back, since a status can overtake the relay's reply. */
export const advance = (id: string, state: OutState, error: string | null = null) =>
  tx<void>(["items"], "readwrite", (t) => {
    const items = t.objectStore("items"), r = items.get(id);
    r.onsuccess = () => {
      const item = r.result as Item | undefined;
      if (item?.state && RANK[state] > RANK[item.state]) items.put({ ...item, state, error } satisfies Item);
    };
  });

const each = (t: IDBTransaction, match: (i: Item) => boolean, act: (c: IDBCursorWithValue) => void) => {
  const r = t.objectStore("items").openCursor();
  r.onsuccess = () => {
    if (!r.result) return;
    if (match(r.result.value)) act(r.result);
    r.result.continue();
  };
};

/** True if anything was unread. */
export const markRead = (match: (i: Item) => boolean) =>
  tx<boolean>(["items"], "readwrite", (t, done) => {
    done(false);
    each(t, (i) => !i.read && match(i), (c) => { c.update({ ...c.value, read: true }); done(true); });
  });

export const removeItems = (match: (i: Item) => boolean) =>
  tx<void>(["items"], "readwrite", (t) => each(t, match, (c) => { c.delete(); }));

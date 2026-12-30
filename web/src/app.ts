import { callLink, dialable, segments, threadKey } from "./numbers";
import { type Pairing, readPairingCode } from "./protocol";
import { allItems, forgetEverything, getPairing, getUnreadable, isCall, type Item, markRead, type OutState, removeItems, setPairing } from "./store";
import { api, ApiError, flush, queueText, receive, type Status } from "./sync";
import { quiet, tone, toneReady } from "./tones";
import { ago, fullTime, h, icon, lasted, when } from "./ui";

const root = document.getElementById("app")!;
let pairing: Pairing | undefined;
let items: Item[] = [];
let unreadable = 0;
let status: Status | null = null;
let link: "connecting" | "ok" | "offline" | "unpaired" = "connecting";
let dialed = "";
let holding = false;
let missedOnly = false;
const drafts = new Map<string, string>();
/** Full numbers for conversations that have no messages yet; a thread key alone drops the country code. */
const started = new Map<string, string>();

const installed = () => matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
const isPhone = () => /iPhone|iPad/.test(navigator.userAgent);

// ---------- syncing ----------

let running: Promise<void> | null = null;
let again = false;
/** Collects and sends everything pending. Calls made while one is running cause exactly one more run. */
function sync(): Promise<void> {
  if (running) { again = true; return running; }
  running = (async () => {
    do {
      again = false;
      const p = pairing;
      if (!p) return;
      try {
        await receive(p);
        await reload();
        await flush(p);
        status = await api<Status>(p, "GET", "status");
        link = "ok";
      } catch (e) {
        link = e instanceof ApiError && e.unpaired ? "unpaired" : "offline";
      }
      await reload();
    } while (again);
  })().finally(() => { running = null; });
  return running;
}

async function reload(): Promise<void> {
  items = (await allItems()).sort((a, b) => a.ts - b.ts);
  unreadable = await getUnreadable();
  render();
  const unread = items.filter((i) => !i.read).length;
  const badge = navigator as Navigator & { setAppBadge?(n: number): Promise<void> };
  await badge.setAppBadge?.(unread).catch(() => {});
}

let socket: WebSocket | null = null;
let retry = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
function connect(): void {
  clearTimeout(retryTimer);
  const p = pairing;
  if (!p || socket || document.hidden || link === "unpaired") return;
  const ws = new WebSocket(`${p.origin.replace(/^http/, "ws")}/v1/rooms/${p.room}/ws`, ["bridge.v1", `tok.${p.token}`]);
  socket = ws;
  let alive = true;
  const beat = setInterval(() => {
    // iOS can leave a dead socket looking open after a network change.
    if (!alive) return drop();
    alive = false;
    if (ws.readyState === WebSocket.OPEN) ws.send("ping");
  }, 20000);
  const drop = () => {
    clearInterval(beat);
    if (socket !== ws) return;
    socket = null;
    ws.close();
    if (!document.hidden) retryTimer = setTimeout(() => { void sync().then(connect); }, Math.min(30000, 1000 * 2 ** retry++));
  };
  ws.onopen = () => { retry = 0; void sync(); };
  ws.onmessage = (e) => { alive = true; if (e.data !== "pong") void sync(); };
  ws.onclose = ws.onerror = drop;
}
function wake(): void {
  if (document.hidden) {
    quiet();
    const ws = socket;
    socket = null;
    ws?.close();
    return;
  }
  retry = 0;
  void sync().then(connect);
}

// ---------- screens ----------

const go = (hash: string) => { location.hash = hash; };
/** The newest contact name seen for this number, whether it came with a text or a call. */
const nameFor = (key: string) => items.findLast((i) => i.thread === key && i.name)?.name ?? null;
const display = (i: Item) => nameFor(i.thread) ?? i.address;

function render(): void {
  if (!pairing) return void showPairing();
  const route = location.hash || "#/";
  if (route.startsWith("#/t/")) return threadScreen(decodeURIComponent(route.slice(4)));
  // Replacing a key while a finger is on it would lose the tap.
  if (holding && root.dataset.view === route) return;
  const scroll = root.dataset.view === route ? (root.querySelector("main")?.scrollTop ?? 0) : 0;
  root.dataset.view = route;
  const page = route.startsWith("#/c/") ? callerPage(decodeURIComponent(route.slice(4))) : route === "#/keypad" ? keypad()
    : route === "#/status" ? statusPage() : route === "#/new" ? newText() : route === "#/texts" ? threads() : recents();
  root.replaceChildren(page, tabs(route));
  root.querySelector("main")!.scrollTop = scroll;
}

function banner(): HTMLElement | null {
  const text =
    link === "unpaired" ? "This iPhone is no longer paired. Pair it again from Status." :
    link === "offline" ? "No connection. New texts will arrive when you're back online." :
    link === "ok" && status?.seenAt && !status.online ? `The Samsung is offline. Last seen ${ago(status.seenAt)}.` :
    link === "ok" && status?.calls === "down" ? "Calls aren't working on the Samsung. Texts still are." : null;
  return text ? h("p", { class: "banner", role: "status" }, text) : null;
}

function tabs(route: string): HTMLElement {
  const unread = items.filter((i) => !i.read), missed = unread.filter(isCall).length;
  const here = route.startsWith("#/c/") ? "#/" : route === "#/new" ? "#/texts" : route;
  const tab = (href: string, label: string, glyph: Parameters<typeof icon>[0], badge = 0) =>
    h("a", { href, "aria-current": here === href ? "page" : null }, icon(glyph), label, badge > 0 && h("span", { class: "count" }, String(badge)));
  return h("nav", { class: "tabs" }, tab("#/", "Recents", "clock", missed), tab("#/keypad", "Keypad", "keypad"),
    tab("#/texts", "Texts", "message", unread.length - missed), tab("#/status", "Status", "status"));
}

const avatar = (name: string | null) => {
  const initials = name?.split(/\s+/).filter((w) => /^\p{L}/u.test(w)).map((w) => [...w][0]!.toUpperCase()) ?? [];
  return h("span", { class: "avatar", "aria-hidden": "true" }, initials.length ? [...new Set([initials[0]!, initials.at(-1)!])].join("") : icon("person"));
};
const KIND = { missed: "Missed", callin: "Incoming", callout: "Outgoing" } as Record<Item["kind"], string>;

function recents(): HTMLElement {
  const calls = items.filter((i) => isCall(i) && (!missedOnly || i.kind === "missed")).reverse();
  // Like the Phone app: back-to-back calls with one person share a row, but missed ones stay apart.
  const rows: { last: Item; count: number }[] = [];
  for (const i of calls) {
    const top = rows.at(-1);
    if (top?.last.thread === i.thread && (top.last.kind === "missed") === (i.kind === "missed")) top.count++;
    else rows.push({ last: i, count: 1 });
  }
  if (!document.hidden && items.some((i) => isCall(i) && !i.read)) void markRead(isCall).then((changed) => { if (changed) void reload(); });
  const choice = (label: string, value: boolean) =>
    h("button", { type: "button", "aria-pressed": String(missedOnly === value), onclick: () => { missedOnly = value; render(); } }, label);
  return h("main", {}, h("div", { class: "segments", role: "group", "aria-label": "Show" }, choice("All", false), choice("Missed", true)),
    h("header", {}, h("h1", {}, "Recents")), banner(),
    rows.length === 0 && h("p", { class: "empty" }, missedOnly ? "No missed calls." : "Calls through the Samsung will show up here."),
    h("ul", { class: "calls" }, ...rows.map(({ last, count }) => {
      const info = `#/c/${encodeURIComponent(last.thread)}`, call = pairing ? callLink(pairing.gateway, last.address) : null;
      return h("li", { class: last.kind === "missed" ? "missed" : null },
        h("a", { class: "main", href: call ?? info, "aria-label": `${call ? "Call" : "Details for"} ${display(last)}. ${KIND[last.kind]}, ${when(last.ts)}` },
          avatar(nameFor(last.thread)),
          h("span", { class: "who", dir: "auto" }, display(last), count > 1 && ` (${count})`),
          h("span", { class: "kind" }, last.kind === "callout" && icon("outgoing"), KIND[last.kind]!),
          h("time", {}, when(last.ts))),
        h("a", { class: "info", href: info, "aria-label": `Details for ${display(last)}` }, icon("info")));
    })));
}

function callerPage(key: string): HTMLElement {
  const calls = items.filter((i) => i.thread === key && isCall(i)).reverse();
  const address = items.findLast((i) => i.thread === key)?.address ?? key, name = nameFor(key);
  const call = pairing ? callLink(pairing.gateway, address) : null;
  return h("main", {}, h("header", {}, h("a", { href: "#/", class: "back" }, "‹ Recents")),
    h("div", { class: "card" }, avatar(name), h("h1", { dir: "auto" }, name ?? address), name && h("p", { class: "sub" }, address),
      dialable(address) && h("div", { class: "pair-buttons" },
        h("a", { href: `#/t/${encodeURIComponent(key)}`, onclick: () => started.set(key, address) }, icon("message"), "Text"),
        call && h("a", { href: call }, icon("phone"), "Call"))),
    h("ul", { class: "log" }, ...calls.map((i) => h("li", {}, h("span", {}, fullTime(i.ts)),
      h("span", { class: "sub" }, `${KIND[i.kind]}${i.duration ? `, ${lasted(i.duration)}` : i.kind === "callout" ? ", no answer" : ""}`)))),
    calls.length > 0 && h("button", { class: "quiet danger", onclick: async () => {
      if (!confirm("Delete these calls from Recents? They stay on the Samsung.")) return;
      await removeItems((i) => i.thread === key && isCall(i));
      await reload();
      go("#/");
    } }, "Delete from Recents"));
}

function threads(): HTMLElement {
  const byThread = new Map<string, Item[]>();
  for (const i of items) if (!isCall(i)) byThread.set(i.thread, [...(byThread.get(i.thread) ?? []), i]);
  const rows = [...byThread].map(([key, list]) => ({ key, list, last: list.at(-1)! })).sort((a, b) => b.last.ts - a.last.ts);
  return h("main", {},
    h("header", {}, h("h1", {}, "Texts"), h("a", { class: "button", href: "#/new" }, "New text")),
    banner(),
    rows.length === 0 && h("p", { class: "empty" }, "Texts to the Samsung will show up here."),
    h("ul", { class: "threads" }, ...rows.map(({ key, list, last }) => {
      const unread = list.filter((i) => !i.read).length;
      const preview = last.kind === "out" ? `You: ${last.body}` : last.body;
      return h("li", {}, h("a", { href: `#/t/${encodeURIComponent(key)}`, class: unread ? "unread" : null },
        h("span", { class: "who", dir: "auto" }, display(last)), h("time", {}, when(last.ts)),
        h("span", { class: "preview", dir: "auto" }, preview), unread > 0 && h("span", { class: "count" }, String(unread))));
    })));
}

const STATE: Record<OutState, string> = {
  waiting: "Waiting for a connection", relayed: "Waiting for the Samsung", sending: "Sending", sent: "Sent",
  delivered: "Delivered", failed: "Not sent", unknown: "May not have been sent",
};
const REASON: Record<string, string> = {
  expired: "The Samsung was offline for more than 24 hours.",
  unpaired: "The pairing changed before it was sent.",
  emergency_number: "Emergency numbers don't work through the Samsung.",
  invalid_number: "That isn't a number it can text.",
  too_long: "It's too long.",
  not_delivered: "The network couldn't deliver it.",
  partially_sent: "Only part of it went out.",
  interrupted: "The Samsung restarted while sending.",
  no_result: "The Samsung never heard back from the network.",
  no_permission: "Call Bridge needs the SMS permission on the Samsung.",
  no_default_sim: "Choose a SIM for texts on the Samsung.",
  no_sim_in_slot: "The Samsung can't find the SIM.",
};

/** Kept in place between updates so typing, focus and the keyboard are never interrupted. */
function threadScreen(key: string): void {
  const list = items.filter((i) => i.thread === key && !isCall(i));
  let messages = root.querySelector<HTMLElement>(".messages");
  if (root.dataset.view !== key || !messages) {
    root.dataset.view = key;
    const name = nameFor(key);
    const address = list.at(-1)?.address ?? started.get(key) ?? key;
    const call = pairing ? callLink(pairing.gateway, address) : null;
    messages = h("section", { class: "messages", "aria-live": "polite" });
    root.replaceChildren(h("main", { class: "thread" },
      h("header", {}, h("a", { href: "#/texts", class: "back", "aria-label": "Back to texts" }, "‹ Texts"),
        h("h1", { dir: "auto" }, name ?? address),
        call && h("a", { class: "round", href: call, "aria-label": "Call" }, icon("phone"))),
      name && h("p", { class: "sub" }, address),
      messages,
      dialable(address) ? composer(address, key) : h("p", { class: "sub" }, "You can't reply to this sender."),
      h("button", { class: "quiet", onclick: async () => {
        if (!confirm("Delete this conversation from the iPhone? It stays on the Samsung.")) return;
        await removeItems((i) => i.thread === key && !isCall(i));
        await reload();
        go("#/texts");
      } }, "Delete conversation")));
  }
  const atEnd = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  messages.replaceChildren(...list.map((i) => {
    const state = i.state;
    const stuck = state === "failed" || state === "unknown";
    return h("article", { class: i.kind },
      h("p", { dir: "auto" }, i.body),
      h("footer", { class: stuck ? "bad" : null }, fullTime(i.ts), state && ` · ${STATE[state]}`,
        stuck && i.error && REASON[i.error] && `. ${REASON[i.error]}`,
        stuck && h("button", { class: "link", onclick: () => {
          // "Unknown" means the Samsung restarted mid-send, so a second copy is possible.
          if (state === "unknown" && !confirm("This text may already have been sent. Send it again?")) return;
          void send(i.address, i.body);
        } }, "Send again")));
  }));
  if (atEnd) messages.scrollTop = messages.scrollHeight;
  if (!document.hidden && list.some((i) => !i.read)) void markRead((i) => i.thread === key && !isCall(i)).then((changed) => { if (changed) void reload(); });
}

async function send(to: string, body: string): Promise<void> {
  await queueText(to, body);
  await reload();
  void sync();
}

function composer(to: string, key: string): HTMLElement {
  const count = h("span", { class: "sub" });
  const box = h("textarea", { rows: 1, placeholder: "Text message", "aria-label": "Text message", maxlength: 1500, dir: "auto", value: drafts.get(key) ?? "" });
  const button = h("button", { type: "submit" }, "Send");
  const update = () => {
    drafts.set(key, box.value);
    const n = segments(box.value);
    count.textContent = n > 1 ? `Sends as ${n} texts` : "";
    button.disabled = !box.value.trim();
    box.style.height = "auto";
    box.style.height = `${Math.min(box.scrollHeight, 140)}px`;
  };
  box.addEventListener("input", update);
  queueMicrotask(update);
  return h("form", { class: "composer", onsubmit: (e: Event) => {
    e.preventDefault();
    const body = box.value;
    if (!body.trim()) return;
    box.value = "";
    update();
    void send(to, body);
  } }, box, button, count);
}

function newText(): HTMLElement {
  const input = h("input", { type: "tel", id: "to", placeholder: "03001234567", autocomplete: "off" });
  const error = h("p", { class: "error", role: "alert" });
  return h("main", {}, h("header", {}, h("a", { href: "#/texts", class: "back" }, "‹ Texts"), h("h1", {}, "New text")),
    h("form", { class: "stack", onsubmit: (e: Event) => {
      e.preventDefault();
      const n = dialable(input.value);
      if (!n) return void (error.textContent = "Enter a phone number.");
      started.set(threadKey(n), n);
      go(`#/t/${encodeURIComponent(threadKey(n))}`);
    } }, h("label", { for: "to" }, "Phone number"), input, error, h("button", { type: "submit" }, "Next")));
}

function keypad(): HTMLElement {
  const shown = h("output", { class: "dialed" }), who = h("p", { class: "sub center" }), note = h("p", { class: "sub center" });
  const erase = h("button", { type: "button", class: "erase", "aria-label": "Delete last digit" }, icon("erase"));
  const call = h("a", { class: "call", role: "button", tabindex: "0", "aria-label": "Call", onclick: () => {
    // Like the Phone app: the call button on an empty keypad brings back the last number dialed.
    if (!dialed) { dialed = items.findLast((i) => i.kind === "callout")?.address ?? ""; update(); }
  } }, icon("phone"));
  const update = () => {
    shown.textContent = dialed;
    shown.classList.toggle("long", dialed.length > 13);
    who.textContent = dialed.length > 3 ? nameFor(threadKey(dialed)) : "";
    const href = pairing ? callLink(pairing.gateway, dialed) : null;
    if (href) call.setAttribute("href", href); else call.removeAttribute("href");
    erase.hidden = !dialed;
    note.textContent = !pairing?.gateway ? "Add the Samsung's Linphone account on the Samsung, then pair again."
      : /[*#]/.test(dialed) ? "Codes with * or # have to be dialed on the Samsung." : "";
  };
  /** A tap does `tap`; holding for half a second does `hold` instead. Clicks alone still work, for VoiceOver. */
  const press = (el: HTMLElement, tap: () => void, hold: () => void, down = () => {}) => {
    let timer: ReturnType<typeof setTimeout> | undefined, held = false;
    const release = () => { clearTimeout(timer); setTimeout(() => { holding = false; }); };
    el.addEventListener("pointerdown", () => { holding = true; held = false; down(); timer = setTimeout(() => { held = true; hold(); update(); }, 500); });
    for (const e of ["pointerup", "pointercancel", "pointerleave"]) el.addEventListener(e, release);
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener("click", () => { if (!held) { tap(); update(); } held = false; });
    return el;
  };
  const type = (c: string) => { if (dialed.length < 20) dialed += c; };
  const key = (k: string, sub: string) => {
    let sounded = false;
    return press(h("button", { type: "button", "aria-label": k }, k, h("small", {}, sub)),
      () => { type(k); if (!sounded) void tone(k); sounded = false; },
      () => type(k === "0" ? "+" : k),
      () => { sounded = toneReady(); if (sounded) void tone(k); });
  };
  press(erase, () => { dialed = dialed.slice(0, -1); }, () => { dialed = ""; });
  update();
  const keys = [["1", ""], ["2", "ABC"], ["3", "DEF"], ["4", "GHI"], ["5", "JKL"], ["6", "MNO"], ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"], ["*", ""], ["0", "+"], ["#", ""]];
  return h("main", { class: "keypad" }, banner(), h("div", { class: "readout" }, shown, who, note),
    h("div", { class: "keys" }, ...keys.map(([k, sub]) => key(k!, sub!)), h("span"), call, erase));
}

function statusPage(): HTMLElement {
  // What the relay last said about the Samsung means nothing once the pairing is gone.
  const s = link === "unpaired" ? null : status;
  const row = (k: string, v: string, tone: "good" | "bad" | "" = "") => h("div", {}, h("dt", {}, k), h("dd", { class: tone || null }, v));
  const calls = { ok: "Working", down: "Not working", off: "Turned off" };
  const notifications = !("Notification" in window) ? "unsupported" : Notification.permission;
  const error = h("p", { class: "error", role: "alert" });
  return h("main", {}, h("header", {}, h("h1", {}, "Status")), banner(),
    h("dl", { class: "facts" },
      row("This iPhone", { ok: "Connected", connecting: "Connecting", offline: "Offline", unpaired: "Not paired" }[link], link === "ok" ? "good" : link === "connecting" ? "" : "bad"),
      link === "unpaired" ? null : row("Samsung", !s?.seenAt ? "Not heard from yet" : s.online ? "Online" : `Offline, last seen ${ago(s.seenAt)}`, !s?.seenAt ? "" : s.online ? "good" : "bad"),
      s?.calls ? row("Calls", s.online ? calls[s.calls] : "Unknown", s.online ? (s.calls === "ok" ? "good" : s.calls === "down" ? "bad" : "") : "") : null,
      s?.battery != null ? row("Samsung battery", `${s.battery}%${s.charging ? ", charging" : ""}`, s.battery < 20 && !s.charging ? "bad" : "") : null,
      s && s.pending > 0 ? row("Waiting for the Samsung", String(s.pending)) : null,
      unreadable > 0 ? row("Unreadable messages", String(unreadable), "bad") : null,
      row("Notifications", { granted: "On", denied: "Blocked in iPhone Settings", default: "Off", unsupported: "Not available here" }[notifications], notifications === "granted" ? "good" : "bad")),
    link === "unpaired" && h("button", { onclick: () => { pairing = undefined; render(); } }, "Pair again"),
    link !== "unpaired" && (notifications === "default" || notifications === "granted")
      ? h("button", { onclick: () => enableNotifications().then(render, (e: Error) => { error.textContent = e.message; }) }, notifications === "granted" ? "Repair notifications" : "Turn on notifications") : null,
    error,
    h("button", { class: "quiet", onclick: async () => {
      if (!confirm("Forget this pairing and delete all texts stored on this iPhone?")) return;
      if (pairing) await api(pairing, "DELETE", "push").catch(() => {});
      await forgetEverything();
      location.replace("/");
      location.reload();
    } }, "Forget this pairing"));
}

async function enableNotifications(): Promise<void> {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Allow notifications for Call Bridge in iPhone Settings.");
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await (await fetch("/v1/vapid")).json() as { publicKey: string };
  // A subscription made for an older relay key would be refused by Apple.
  await (await reg.pushManager.getSubscription())?.unsubscribe();
  const sub = (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })).toJSON();
  try {
    await api(pairing!, "PUT", "push", { endpoint: sub.endpoint, keys: sub.keys });
  } catch {
    throw new Error("Couldn't save the notification setting. Check your connection and try again.");
  }
}

// ---------- pairing ----------

let linkCode = "";
let stopCamera = () => {};

function showPairing(): void {
  if (root.dataset.view === "pair") return;
  root.dataset.view = "pair";
  stopCamera();
  if (isPhone() && !installed()) return void root.replaceChildren(installHelp());
  const error = h("p", { class: "error", role: "alert" });
  const input = h("textarea", { id: "code", rows: 3, autocapitalize: "off", autocomplete: "off", spellcheck: "false", value: linkCode });
  const pair = async (text: string) => {
    error.textContent = "";
    try {
      const p = await readPairingCode(text, location.origin);
      status = await api<Status>(p, "GET", "status");
      await setPairing(p);
      stopCamera();
      pairing = p;
      link = "ok";
      history.replaceState(null, "", "#/status");
      wake();
      await reload();
    } catch (e) {
      error.textContent = e instanceof ApiError ? (e.unpaired ? "This code has expired. Make a new one on the Samsung." : "The server didn't accept that. Try again.")
        : e instanceof TypeError || (e as Error).name === "TimeoutError" ? "Can't reach the server. Check your connection." : (e as Error).message;
    }
  };
  const video = h("video", { playsinline: true, muted: true, hidden: true, "aria-label": "Camera view" });
  root.replaceChildren(h("main", { class: "stack pair" }, h("h1", {}, "Pair with the Samsung"),
    h("p", {}, "On the Samsung, open Call Bridge, go to Texts and tap Pair iPhone."),
    h("button", { onclick: () => scan(video).then((t) => (t ? pair(t) : undefined), () => { error.textContent = "Can't use the camera. Paste the code instead."; }) }, "Scan the QR code"),
    video, error,
    h("form", { class: "stack", onsubmit: (e: Event) => { e.preventDefault(); void pair(input.value); } },
      h("label", { for: "code" }, "Or paste the pairing code"), input, h("button", { type: "submit", class: "quiet" }, "Pair"))));
}

function installHelp(): HTMLElement {
  const copied = h("p", { class: "sub", role: "status" });
  return h("main", { class: "stack pair" }, h("h1", {}, "Add Call Bridge to your Home Screen"),
    h("p", {}, "iPhones only allow notifications for web apps opened from the Home Screen."),
    h("ol", {}, h("li", {}, "Tap the Share button in Safari."), h("li", {}, "Choose Add to Home Screen."), h("li", {}, "Open Call Bridge from the Home Screen and pair there.")),
    linkCode && h("button", { onclick: () => navigator.clipboard.writeText(linkCode).then(() => { copied.textContent = "Copied. Paste it in the Home Screen app."; }, () => { copied.textContent = "Couldn't copy. Scan the QR code from the Home Screen app instead."; }) }, "Copy pairing code"),
    copied);
}

/** Resolves with the first pairing QR code seen, or "" if stopped. */
async function scan(video: HTMLVideoElement): Promise<string> {
  stopCamera();
  const [{ default: jsQR }, stream] = await Promise.all([import("jsqr"), navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } })]);
  video.hidden = false;
  video.muted = true;
  video.srcObject = stream;
  await video.play();
  const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  return new Promise((resolve) => {
    let on = true;
    stopCamera = () => {
      if (!on) return;
      on = false;
      for (const t of stream.getTracks()) t.stop();
      video.hidden = true;
      resolve("");
    };
    const look = () => {
      if (!on) return;
      if (video.videoWidth) {
        const scale = Math.min(1, 800 / video.videoWidth);
        canvas.width = video.videoWidth * scale;
        canvas.height = video.videoHeight * scale;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const text = jsQR(image.data, image.width, image.height)?.data;
        if (text?.includes("CB1.")) { resolve(text); return stopCamera(); }
      }
      setTimeout(look, 120);
    };
    look();
  });
}

// ---------- start ----------

function takeLinkCode(): void {
  const found = /^#pair=(.+)$/.exec(location.hash);
  if (!found) return;
  linkCode = decodeURIComponent(found[1]!);
  // The code holds the encryption key, so it should not stay in the address bar or history.
  history.replaceState(null, "", "/");
  root.dataset.view = "";
}
takeLinkCode();
addEventListener("hashchange", () => { takeLinkCode(); render(); });
document.addEventListener("visibilitychange", wake);
addEventListener("online", wake);
addEventListener("offline", () => { if (link === "ok") { link = "offline"; render(); } });
new BroadcastChannel("bridge").onmessage = () => { void reload(); };
if ("serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js");
  navigator.serviceWorker.addEventListener("message", (e) => { if (typeof e.data?.go === "string") go(e.data.go); });
}
void navigator.storage?.persist?.();
void getPairing().then(async (p) => {
  pairing = p;
  await reload();
  wake();
});
setInterval(() => { if (!document.hidden) void sync(); }, 60000);

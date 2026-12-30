import { Book, type Contact, type Match, initial, type Phone, type Range } from "./contacts";
import { callLink, dialable, segments, threadKey } from "./numbers";
import { type Pairing, readPairingCode } from "./protocol";
import { allItems, forgetEverything, getContacts, getPairing, getUnreadable, isCall, type Item, markRead, type OutState, removeItems, setPairing } from "./store";
import { api, ApiError, flush, queueText, receive, type Status } from "./sync";
import { quiet, tone, toneReady } from "./tones";
import { ago, dayAndTime, fullTime, h, icon, lasted, when } from "./ui";

const root = document.getElementById("app")!;
let pairing: Pairing | undefined;
let items: Item[] = [];
let unreadable = 0;
let status: Status | null = null;
let link: "connecting" | "ok" | "offline" | "unpaired" = "connecting";
let dialed = "";
let holding = false;
let missedOnly = false;
let textQuery = "";
let contactQuery = "";
let book = new Book();
let bookFrom = 0;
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
  const saved = await getContacts();
  if (saved.ts !== bookFrom) { book = new Book(saved.list); bookFrom = saved.ts; }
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
/** From the contact list, or else the newest name that came with a text or a call. */
const nameFor = (key: string) => book.find(key)?.contact.name ?? items.findLast((i) => i.thread === key && i.name)?.name ?? null;
const addressFor = (key: string) => items.findLast((i) => i.thread === key)?.address ?? book.find(key)?.phone.number ?? started.get(key) ?? key;
const display = (i: Item) => nameFor(i.thread) ?? i.address;

/** A screen with a text box stays in place between updates, so typing and the keyboard are never interrupted. */
let live: { route: string; fill: () => void } | null = null;
/** Where the back button on a contact leads. */
let cameFrom = "#/";

function render(): void {
  if (!pairing) return void showPairing();
  const route = location.hash || "#/";
  if (!route.startsWith("#/c/")) cameFrom = route;
  if (route.startsWith("#/t/")) { live = null; return threadScreen(decodeURIComponent(route.slice(4))); }
  // Replacing a key while a finger is on it would lose the tap.
  if (holding && root.dataset.view === route) return;
  if (live?.route === route && root.dataset.view === route) {
    live.fill();
    root.querySelector(".tabs")?.replaceWith(tabs(route));
    return;
  }
  live = null;
  const scroll = root.dataset.view === route ? (root.querySelector("main")?.scrollTop ?? 0) : 0;
  root.dataset.view = route;
  const page = route.startsWith("#/c/") ? contactPage(decodeURIComponent(route.slice(4))) : route === "#/keypad" ? keypad()
    : route === "#/status" ? statusPage() : route === "#/new" ? newText() : route === "#/texts" ? threads()
    : route === "#/contacts" ? contactList() : recents();
  root.replaceChildren(page, ...(route === "#/new" ? [] : [tabs(route)]));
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
  const from = route.startsWith("#/c/") ? cameFrom : route, here = from.startsWith("#/t/") ? "#/texts" : from;
  const tab = (href: string, label: string, glyph: Parameters<typeof icon>[0], badge = 0) =>
    h("a", { href, "aria-current": here === href ? "page" : null }, icon(glyph), label, badge > 0 && h("span", { class: "count" }, String(badge)));
  return h("nav", { class: "tabs" }, tab("#/", "Recents", "clock", missed), tab("#/contacts", "Contacts", "contacts"),
    tab("#/keypad", "Keypad", "keypad"), tab("#/texts", "Messages", "message", unread.length - missed), tab("#/status", "Status", "status"));
}

const avatar = (name: string | null) => {
  const initials = name?.split(/\s+/).filter((w) => /^\p{L}/u.test(w)).map((w) => [...w][0]!.toUpperCase()) ?? [];
  return h("span", { class: "avatar", "aria-hidden": "true" }, initials.length ? [...new Set([initials[0]!, initials.at(-1)!])].join("") : icon("person"));
};
const mark = (text: string, range?: Range) => (range ? [text.slice(0, range[0]), h("b", {}, text.slice(...range)), text.slice(range[1])] : [text]);
const search = (value: string, change: (v: string) => void) => {
  const input = h("input", { type: "search", placeholder: "Search", "aria-label": "Search", autocomplete: "off", autocapitalize: "off", spellcheck: "false", enterkeyhint: "search", value });
  input.addEventListener("input", () => change(input.value));
  return h("div", { class: "search" }, icon("search"), input);
};
const back = (href: string, label: string, badge = 0) =>
  h("a", { class: "round", href, "aria-label": label }, icon("back"), badge > 0 && h("span", { class: "sub" }, String(badge)));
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
          h("span", { class: "kind" }, last.kind === "callout" && icon("outgoing"), book.find(last.thread)?.phone.label || KIND[last.kind]!),
          h("time", {}, when(last.ts))),
        h("a", { class: "info", href: info, "aria-label": `Details for ${display(last)}` }, icon("info")));
    })));
}

function contactPage(key: string): HTMLElement {
  const known = book.find(key), address = addressFor(key), name = nameFor(key);
  const phones: Phone[] = known?.contact.phones ?? [{ label: "phone", number: address }];
  const keys = new Set([key, ...phones.map((p) => threadKey(p.number))]);
  const mine = items.filter((i) => keys.has(i.thread)), calls = mine.filter(isCall).reverse();
  const callTo = (number: string) => (pairing ? callLink(pairing.gateway, number) : null);
  const call = callTo(address);
  const wipe = (label: string, question: string, match: (i: Item) => boolean) => mine.some(match) &&
    h("button", { class: "quiet danger", onclick: async () => {
      if (!confirm(question)) return;
      await removeItems((i) => keys.has(i.thread) && match(i));
      await reload();
    } }, label);
  return h("main", {}, h("header", {}, back(cameFrom, "Back")),
    h("div", { class: "card" }, avatar(name), h("h1", { dir: "auto" }, name ?? address),
      dialable(address) && h("div", { class: "pair-buttons" },
        h("a", { href: `#/t/${encodeURIComponent(key)}`, onclick: () => started.set(key, address) }, icon("message"), "message"),
        call && h("a", { href: call }, icon("phone"), "call"))),
    dialable(address) && h("ul", { class: "log phones" }, ...phones.map((p) => h("li", {}, h("span", {}, p.label || "phone"),
      callTo(p.number) ? h("a", { href: callTo(p.number) }, p.number) : h("span", {}, p.number)))),
    calls.length > 0 && h("ul", { class: "log" }, ...calls.map((i) => h("li", {}, h("span", {}, fullTime(i.ts)),
      h("span", { class: "sub" }, `${KIND[i.kind]}${i.duration ? `, ${lasted(i.duration)}` : i.kind === "callout" ? ", no answer" : ""}`)))),
    wipe("Delete from Recents", "Delete these calls from Recents? They stay on the Samsung.", isCall),
    wipe("Delete Conversation", "Delete this conversation from the iPhone? It stays on the Samsung.", (i) => !isCall(i)));
}

function contactList(): HTMLElement {
  const list = h("div", { class: "book" }), strip = h("div", { class: "strip", "aria-hidden": "true" });
  let drawn: Contact[] | null = null;
  const fill = () => {
    const found = book.search(contactQuery);
    // Hundreds of rows, so they are only rebuilt when they change.
    if (drawn && drawn.length === found.length && drawn.every((c, i) => c === found[i])) return;
    drawn = found;
    const sections = new Map<string, Contact[]>();
    for (const c of found) sections.set(initial(c.name), [...(sections.get(initial(c.name)) ?? []), c]);
    const letters = [...sections.keys()].sort((a, b) => (a === "#" ? 1 : b === "#" ? -1 : a < b ? -1 : 1));
    list.replaceChildren(...letters.map((l) => h("section", { "data-letter": l }, h("h2", {}, l),
      h("ul", {}, ...sections.get(l)!.map((c) => h("li", {}, h("a", { href: `#/c/${encodeURIComponent(book.keyOf(c))}`, dir: "auto" }, c.name)))))));
    if (!found.length) list.replaceChildren(h("p", { class: "empty" }, contactQuery ? "No results." : "The Samsung's contacts will show up here."));
    strip.replaceChildren(...(contactQuery ? [] : letters).map((l) => h("span", {}, l)));
  };
  const jump = (e: PointerEvent) => {
    const box = strip.getBoundingClientRect(), n = strip.childElementCount;
    const at = Math.max(0, Math.min(n - 1, Math.floor(((e.clientY - box.top) / box.height) * n)));
    list.children[at]?.scrollIntoView();
  };
  strip.addEventListener("pointerdown", (e) => { strip.setPointerCapture(e.pointerId); jump(e); });
  strip.addEventListener("pointermove", (e) => { if (e.buttons) jump(e); });
  live = { route: "#/contacts", fill };
  fill();
  return h("main", {}, h("header", {}, h("h1", {}, "Contacts")), search(contactQuery, (v) => { contactQuery = v; fill(); }), list, strip);
}

function threads(): HTMLElement {
  const list = h("ul", { class: "threads" }), alerts = h("div"), none = h("p", { class: "empty" });
  const fill = () => {
    const byThread = new Map<string, Item[]>(), q = textQuery.trim().toLowerCase();
    for (const i of items) if (!isCall(i)) byThread.set(i.thread, [...(byThread.get(i.thread) ?? []), i]);
    const rows = [...byThread].flatMap(([key, all]) => {
      const last = all.at(-1)!;
      if (!q || display(last).toLowerCase().includes(q) || last.address.includes(q)) return [{ key, all, shown: last }];
      const hit = all.findLast((i) => i.body.toLowerCase().includes(q));
      return hit ? [{ key, all, shown: hit }] : [];
    }).sort((a, b) => b.shown.ts - a.shown.ts);
    alerts.replaceChildren(banner() ?? "");
    none.textContent = rows.length ? "" : q ? "No results." : "Texts to the Samsung will show up here.";
    none.hidden = rows.length > 0;
    list.replaceChildren(...rows.map(({ key, all, shown }) => {
      const unread = all.some((i) => !i.read);
      return h("li", {}, h("a", { href: `#/t/${encodeURIComponent(key)}`, class: unread ? "unread" : null },
        avatar(nameFor(key)), h("span", { class: "who", dir: "auto" }, display(shown)),
        h("span", { class: "at" }, h("time", {}, when(shown.ts)), icon("next")),
        h("span", { class: "preview", dir: "auto" }, shown.body), unread && h("span", { class: "sr" }, "Unread")));
    }));
  };
  live = { route: "#/texts", fill };
  fill();
  return h("main", {}, h("div", { class: "actions" }, h("a", { class: "round", href: "#/new", "aria-label": "New message" }, icon("compose"))),
    h("header", {}, h("h1", {}, "Messages")), search(textQuery, (v) => { textQuery = v; fill(); }), alerts, none, list);
}

const STATE: Record<OutState, string> = {
  waiting: "Waiting for a connection", relayed: "Waiting for the Samsung", sending: "Sending", sent: "Sent",
  delivered: "Delivered", failed: "Not Delivered", unknown: "May not have been sent",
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

const HOUR = 3600000;
const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\u200d\ufe0f\s])+$/u;
/** Web addresses become links; everything else stays plain text. */
const linked = (body: string) => body.split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)\]'])/i)
  .map((part, i) => (i % 2 ? h("a", { href: part, target: "_blank", rel: "noreferrer" }, part) : part));

/** Kept in place between updates so typing, focus and the keyboard are never interrupted. */
function threadScreen(key: string): void {
  const list = items.filter((i) => i.thread === key && !isCall(i));
  const others = new Set(items.filter((i) => !i.read && !isCall(i) && i.thread !== key).map((i) => i.thread)).size;
  let messages = root.querySelector<HTMLElement>(".messages");
  if (root.dataset.view !== key || !messages) {
    root.dataset.view = key;
    const address = addressFor(key), call = pairing ? callLink(pairing.gateway, address) : null;
    messages = h("section", { class: "messages", "aria-live": "polite" });
    root.replaceChildren(h("main", { class: "thread" }, h("header", {}), messages,
      dialable(address) ? composer(address, key) : h("p", { class: "sub center" }, "You can't reply to this sender.")));
    root.querySelector("header")!.dataset.call = call ?? "";
  }
  const top = root.querySelector("header")!, call = top.dataset.call, name = nameFor(key);
  top.replaceChildren(back("#/texts", others ? `Back to messages, ${others} unread` : "Back to messages", others),
    h("a", { class: "person", href: `#/c/${encodeURIComponent(key)}` }, avatar(name), h("h1", { dir: "auto" }, name ?? addressFor(key), icon("next"))),
    call ? h("a", { class: "round", href: call, "aria-label": "Call" }, icon("phone")) : h("span", { class: "round none" }));
  const atEnd = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  const lastOut = list.findLast((i) => i.kind === "out");
  const apart = (a: Item | undefined, b: Item | undefined) => !a || !b || b.ts - a.ts > HOUR;
  messages.replaceChildren(h("p", { class: "stamp" }, "Text Message • SMS"), ...list.flatMap((i, n) => {
    const state = i.state, stuck = state === "failed" || state === "unknown";
    const big = EMOJI.test(i.body) && [...i.body.replace(/[\s\ufe0f]/g, "")].length <= 3;
    const tail = apart(i, list[n + 1]) || list[n + 1]!.kind !== i.kind;
    const [day, time] = dayAndTime(i.ts);
    const again = () => {
      // "Unknown" means the Samsung restarted mid-send, so a second copy is possible.
      const why = state === "unknown" ? "This text may already have been sent." : `Your message was not sent. ${(i.error && REASON[i.error]) || ""}`;
      if (confirm(`${why.trim()}\n\nTry again?`)) void removeItems((x) => x.id === i.id).then(() => send(i.address, i.body));
    };
    return [
      apart(list[n - 1], i) && h("p", { class: "stamp" }, h("b", {}, day), ` ${time}`),
      h("article", { class: [i.kind, tail && "tail", big && "big"].filter(Boolean).join(" ") },
        h("span", { class: "sr" }, `${i.kind === "out" ? "You" : display(i)}, ${fullTime(i.ts)}`),
        h("p", { dir: "auto" }, ...linked(i.body)),
        stuck && h("button", { class: "retry", "aria-label": "Not delivered. Try again", onclick: again }, "!"),
        state && (stuck || state === "waiting" || i === lastOut) && h("footer", { class: stuck ? "bad" : null }, STATE[state])),
    ];
  }).filter((n) => n !== false));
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
  const box = h("textarea", { rows: 1, placeholder: "Text Message • SMS", "aria-label": "Text message", maxlength: 1500, dir: "auto", value: drafts.get(key) ?? "" });
  const button = h("button", { type: "submit", "aria-label": "Send" }, icon("send"));
  // Keeps the keyboard up after sending, as Messages does.
  button.addEventListener("pointerdown", (e) => e.preventDefault());
  const update = () => {
    drafts.set(key, box.value);
    const n = segments(box.value);
    count.textContent = n > 1 ? `Sends as ${n} texts` : "";
    button.hidden = !box.value.trim();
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
  } }, h("div", { class: "field" }, box, button), count);
}

function newText(): HTMLElement {
  const input = h("input", { type: "text", id: "to", autocomplete: "off", autocapitalize: "words", autocorrect: "off", spellcheck: "false", enterkeyhint: "go" });
  const found = h("ul", { class: "matches" });
  const start = (number: string) => {
    started.set(threadKey(number), number);
    go(`#/t/${encodeURIComponent(threadKey(number))}`);
  };
  const choices = () => {
    const typed = dialable(input.value);
    const people = input.value.trim() ? book.search(input.value).slice(0, 40).flatMap((c) => c.phones.filter((p) => dialable(p.number)).map((phone) => ({ contact: c, phone }))) : [];
    return { typed: typed && !people.some((p) => threadKey(p.phone.number) === threadKey(typed)) ? typed : null, people };
  };
  const fill = () => {
    const { typed, people } = choices();
    found.replaceChildren(...(typed ? [person(null, { label: "New number", number: typed }, () => start(typed))] : []),
      ...people.map(({ contact, phone }) => person(contact, phone, () => start(phone.number))));
  };
  input.addEventListener("input", fill);
  live = { route: "#/new", fill };
  setTimeout(() => input.focus());
  return h("main", { class: "compose" }, h("header", {}, h("a", { class: "round", href: "#/texts", "aria-label": "Cancel" }, icon("close")), h("h1", {}, "New Message"), h("span", { class: "round none" })),
    h("form", { class: "to", onsubmit: (e: Event) => {
      e.preventDefault();
      const { typed, people } = choices(), first = typed ?? people[0]?.phone.number;
      if (first) start(first);
    } }, h("label", { for: "to" }, "To:"), input), found);
}

/** One row of a list of people to pick from. */
const person = (contact: Contact | null, phone: Phone, pick: () => void, m: Partial<Match> = {}) =>
  h("li", {}, h("button", { type: "button", onclick: pick }, avatar(contact?.name ?? null),
    h("span", { class: "who", dir: "auto" }, ...(contact ? mark(contact.name, m.name) : [phone.number])),
    h("span", { class: "kind" }, phone.label && `${phone.label} `, ...(contact ? mark(phone.number, m.number) : []))));

function chooseMatch(matches: Match[], pick: (m: Match) => void): void {
  const sheet = h("dialog", { class: "sheet", "aria-label": "Matching contacts" });
  sheet.append(h("header", {}, h("button", { type: "button", class: "round", "aria-label": "Close", onclick: () => sheet.close() }, icon("close")), h("h1", {}, "Contacts"), h("span", { class: "round none" })),
    h("ul", { class: "matches" }, ...matches.slice(0, 100).map((m) => person(m.contact, m.phone, () => { sheet.close(); pick(m); }, m))));
  sheet.addEventListener("close", () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

function keypad(): HTMLElement {
  const shown = h("output", { class: "dialed" }), who = h("div", { class: "suggest" }), note = h("p", { class: "sub center" });
  const erase = h("button", { type: "button", class: "erase", "aria-label": "Delete last digit" }, icon("erase"));
  const call = h("a", { class: "call", role: "button", tabindex: "0", "aria-label": "Call", onclick: () => {
    // Like the Phone app: the call button on an empty keypad brings back the last number dialed.
    if (!dialed) { dialed = items.findLast((i) => i.kind === "callout")?.address ?? ""; update(); }
  } }, icon("phone"));
  const update = () => {
    shown.textContent = dialed;
    shown.classList.toggle("long", dialed.length > 13);
    suggest();
    const href = pairing ? callLink(pairing.gateway, dialed) : null;
    if (href) call.setAttribute("href", href); else call.removeAttribute("href");
    erase.hidden = !dialed;
    note.textContent = !pairing?.gateway ? "Add the Samsung's Linphone account on the Samsung, then pair again."
      : /[*#]/.test(dialed) ? "Codes with * or # have to be dialed on the Samsung." : "";
  };
  const called = new Map<string, number>();
  for (const i of items) if (i.kind === "callout") called.set(i.thread, (called.get(i.thread) ?? 0) + 1);
  const choose = (m: Match) => { dialed = dialable(m.phone.number)!; update(); };
  const suggest = () => {
    const matches = book.suggest(dialed, (k) => called.get(k) ?? 0), [best] = matches;
    if (!best) return void who.replaceChildren((dialed.length > 3 && nameFor(threadKey(dialed))) || "");
    who.replaceChildren(
      h("button", { type: "button", class: "pick", onclick: () => choose(best) },
        h("span", { class: "who", dir: "auto" }, ...mark(best.contact.name, best.name)),
        h("span", { class: "sub" }, best.phone.label && `${best.phone.label} `, ...mark(best.phone.number, best.number))),
      matches.length > 1 ? h("button", { type: "button", class: "more", onclick: () => chooseMatch(matches, choose) }, `${matches.length - 1} more`) : "");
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
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Allow notifications for Phone in iPhone Settings.");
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
  return h("main", { class: "stack pair" }, h("h1", {}, "Add this to your Home Screen"),
    h("p", {}, "iPhones only allow notifications for web apps opened from the Home Screen."),
    h("ol", {}, h("li", {}, "Tap the Share button in Safari."), h("li", {}, "Choose Add to Home Screen."), h("li", {}, "Open Phone from the Home Screen and pair there.")),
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
/** iOS lays the keyboard over the page, so the page is shortened to what is still visible. */
const view = window.visualViewport;
const fit = () => {
  if (!view) return;
  const typing = window.innerHeight - view.height > 120;
  const messages = root.querySelector<HTMLElement>(".messages");
  const atEnd = messages && messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  document.body.classList.toggle("typing", typing);
  root.style.height = typing ? `${view.height}px` : "";
  if (typing) window.scrollTo(0, 0);
  if (messages && atEnd) messages.scrollTop = messages.scrollHeight;
};
view?.addEventListener("resize", fit);
view?.addEventListener("scroll", fit);
void getPairing().then(async (p) => {
  pairing = p;
  await reload();
  wake();
});
setInterval(() => { if (!document.hidden) void sync(); }, 60000);

type Child = Node | string | null | false | undefined;
type Props = Record<string, unknown>;

/** Builds elements from data. Text is always set as text, so message content can never become HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const DAY = 86400000;
export function when(ts: number, now = Date.now()): string {
  const d = new Date(ts), midnight = new Date(now).setHours(0, 0, 0, 0);
  if (ts >= midnight) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (ts >= midnight - DAY) return "Yesterday";
  if (ts >= midnight - 6 * DAY) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}
export const fullTime = (ts: number) =>
  new Date(ts).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
/** For the headings between messages: "Today" and "9:41 AM". */
export function dayAndTime(ts: number, now = Date.now()): [string, string] {
  const time = new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (ts >= new Date(now).setHours(0, 0, 0, 0)) return ["Today", time];
  const day = when(ts, now);
  return [ts < now - 6 * DAY ? new Date(ts).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }) : day, time];
}
export function ago(ts: number, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - ts) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  return m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}

const ICONS = {
  phone: "M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.6 21 3 13.4 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.4 0 .7-.3 1z",
  clock: "M12 2a10 10 0 100 20 10 10 0 000-20zm1 11H7v-2h4V6h2z",
  keypad: [5, 12, 19].flatMap((y) => [5, 12, 19].map((x) => `M${x - 2.3} ${y}a2.3 2.3 0 104.6 0 2.3 2.3 0 10-4.6 0z`)).join(""),
  message: "M12 3C6.5 3 2 6.8 2 11.4c0 2.7 1.5 5 3.9 6.6-.2 1.2-.9 2.3-1.9 3.2 2 0 3.9-.7 5.3-1.9.9.2 1.8.3 2.7.3 5.5 0 10-3.7 10-8.2S17.5 3 12 3z",
  status: "M3 15h3v5H3zM8 11h3v9H8zM13 7h3v13h-3zM18 3h3v17h-3z",
  erase: "M9 5h11a2 2 0 012 2v10a2 2 0 01-2 2H9l-7-7zm3.4 3.6L11 10l2 2-2 2 1.4 1.4 2-2 2 2 1.4-1.4-2-2 2-2-1.4-1.4-2 2z",
  outgoing: "M8 6v2h6.6L5 17.6 6.4 19 16 9.4V16h2V6z",
  person: "M12 12a5 5 0 100-10 5 5 0 000 10zm0 2c-5 0-9 2.5-9 6v2h18v-2c0-3.5-4-6-9-6z",
  contacts: "M12 2a10 10 0 100 20 10 10 0 000-20zm0 4a3.6 3.6 0 110 7.2A3.6 3.6 0 0112 6zm0 14a8 8 0 01-5.6-2.3c.7-1.7 2.9-2.8 5.6-2.8s4.900 1.100 5.600 2.800A8 8 0 0112 20z",
  search: "M10.500 3a7.500 7.500 0 104.550 13.460l4.750 4.750 1.410-1.410-4.750-4.750A7.500 7.500 0 0010.500 3zm0 2a5.500 5.500 0 110 11 5.500 5.500 0 010-11z",
  back: "M15.700 4.700L14.300 3.300 5.600 12l8.700 8.700 1.400-1.400L8.400 12z",
  next: "M8.300 4.700l1.400-1.400 8.700 8.700-8.700 8.700-1.400-1.400 7.300-7.300z",
  compose: "M5 4h8v2H6v12h12v-7h2v8a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1zm14.300-1.700l2.400 2.400-9.600 9.600-3.100.700.700-3.100z",
  close: "M5.700 4.300L4.300 5.700l6.300 6.300-6.300 6.300 1.400 1.400 6.300-6.300 6.300 6.300 1.400-1.400-6.300-6.300 6.300-6.300-1.400-1.400-6.300 6.300z",
  send: "M12 3.500l7.200 7.200-1.700 1.700-4.300-4.300V20.500h-2.400V8.100l-4.300 4.300-1.700-1.700z",
  info: "M12 2a10 10 0 100 20 10 10 0 000-20zm0 1.8a8.2 8.2 0 110 16.4 8.2 8.2 0 010-16.4zM11 10.5h2V17h-2zM11 7h2v2h-2z",
};
/** Decorative; the element around it needs its own label. */
export function icon(name: keyof typeof ICONS): SVGElement {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), path = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", ICONS[name]);
  path.setAttribute("fill-rule", "evenodd");
  svg.append(path);
  return svg;
}

export function lasted(seconds: number): string {
  const s = Math.round(seconds), m = Math.floor(s / 60);
  return m < 1 ? `${s} sec` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

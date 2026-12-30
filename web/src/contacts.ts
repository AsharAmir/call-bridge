import { dialable, threadKey } from "./numbers";
import type { Contact } from "./protocol";

export type { Contact } from "./protocol";
export type Phone = Contact["phones"][number];
/** Part of a string to emphasise: start and end index. */
export type Range = readonly [number, number];
export interface Match { contact: Contact; phone: Phone; name?: Range; number?: Range }

const LETTERS = ["abc", "def", "ghi", "jkl", "mno", "pqrs", "tuv", "wxyz"];
const KEY_OF = new Map(LETTERS.flatMap((letters, i) => [...letters].map((c) => [c, String(i + 2)] as const)));

/** A name as it would be typed on the keypad. `at[i]` is where key `i` sits in the name. */
interface Typed { keys: string; at: number[]; starts: number[] }
function typed(name: string): Typed {
  const t: Typed = { keys: "", at: [], starts: [] };
  let inWord = false;
  for (let i = 0; i < name.length; i++) {
    const c = name[i]!.normalize("NFD")[0]!.toLowerCase(), key = /\d/.test(c) ? c : KEY_OF.get(c);
    if (key) {
      if (!inWord) t.starts.push(t.keys.length);
      t.keys += key;
      t.at.push(i);
    }
    inWord = key !== undefined;
  }
  return t;
}

export class Book {
  private readonly people: { contact: Contact; typed: Typed; phones: { phone: Phone; digits: string }[] }[];
  private readonly byKey = new Map<string, { contact: Contact; phone: Phone }>();

  readonly contacts: Contact[];

  constructor(contacts: Contact[] = []) {
    this.contacts = contacts = [...contacts].sort((a, b) => a.name.localeCompare(b.name));
    this.people = contacts.map((contact) => ({
      contact, typed: typed(contact.name),
      phones: contact.phones.filter((p) => dialable(p.number)).map((phone) => ({ phone, digits: phone.number.replace(/\D/g, "") })),
    }));
    for (const contact of contacts)
      for (const phone of contact.phones) {
        const key = threadKey(phone.number);
        if (!this.byKey.has(key)) this.byKey.set(key, { contact, phone });
      }
  }

  find(key: string) { return this.byKey.get(key) ?? null; }

  /** The key of the contact's own page. When people share a number, one that leads to this contact is preferred. */
  keyOf(contact: Contact): string {
    const keys = contact.phones.map((p) => threadKey(p.number));
    return keys.find((k) => this.byKey.get(k)?.contact === contact) ?? keys[0]!;
  }

  /** What the keypad offers for the digits typed so far, best first. `calls` says how often a number was called. */
  suggest(input: string, calls: (key: string) => number = () => 0): Match[] {
    if (!/^\+?\d{2,}$/.test(input)) return [];
    const digits = input.replace(/\D/g, "");
    // 0300…, +92300… and 0092300… are the same number, so leading zeros say nothing.
    const core = digits.replace(/^0+/, "");
    if (!core) return [];
    const found: (Match & { rank: number })[] = [];
    for (const { contact, typed: t, phones } of this.people) {
      const start = input === digits ? t.starts.find((s) => t.keys.startsWith(digits, s)) : undefined;
      const name = start === undefined ? undefined : [t.at[start]!, t.at[start + digits.length - 1]! + 1] as const;
      for (const { phone, digits: own } of phones) {
        const i = own.indexOf(core), lead = own.length - own.replace(/^0+/, "").length;
        if (i < 0 && !name) continue;
        // Right after the zeros or a country code counts as the beginning of the number.
        const begins = i >= 0 && (i <= lead || own.length - i === 10);
        const from = i > 0 && digits.startsWith("0") && own[i - 1] === "0" ? i - 1 : i;
        found.push({
          contact, phone, ...(name && { name }), ...(i >= 0 && { number: digitRange(phone.number, from, i + core.length) }),
          rank: (name && start === 0) || begins ? 0 : name ? 1 : 2,
        });
        // One row is enough for a name; every number is worth a row only when the digits point at it.
        if (i < 0) break;
      }
    }
    return found
      .map((m) => ({ m, called: calls(threadKey(m.phone.number)) }))
      .sort((a, b) => a.m.rank - b.m.rank || b.called - a.called)
      .map(({ m: { rank: _, ...m } }) => m);
  }

  /** For search boxes: every word typed must begin a word of the name, or the digits must be in a number. */
  search(query: string): Contact[] {
    const words = fold(query).split(/\s+/).filter(Boolean), digits = query.replace(/\D/g, "").replace(/^0+/, "");
    if (!words.length) return this.contacts;
    const byNumber = /^[\d\s()+.-]+$/.test(query) && digits.length > 1;
    return this.people.filter(({ contact, phones }) => {
      const name = fold(contact.name).split(/[\s\-_.,()]+/);
      return words.every((w) => name.some((n) => n.startsWith(w))) || (byNumber && phones.some((p) => p.digits.includes(digits)));
    }).map((p) => p.contact);
  }
}

export const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

/** The heading a name belongs under. Everything that is not A to Z goes last, under #. */
export const initial = (name: string) => /^[a-z]/.exec(fold(name))?.[0].toUpperCase() ?? "#";

/** Turns positions among the digits of `text` into positions in `text`. */
function digitRange(text: string, from: number, to: number): Range {
  const at = [...text.matchAll(/\d/g)].map((m) => m.index);
  return [at[from]!, at[to - 1]! + 1];
}

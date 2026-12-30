import "fake-indexeddb/auto";
import { beforeEach, expect, test } from "vitest";
import { Book, type Contact, initial } from "../src/contacts";
import { forgetEverything, getContacts, saveIncoming } from "../src/store";

const person = (name: string, ...numbers: string[]): Contact => ({ name, phones: numbers.map((number) => ({ label: "mobile", number })) });
const book = new Book([
  person("Ali Khan", "0300 1234567"), person("Sana Malik", "+92 321 5550101", "042 35550102"), person("Élodie", "+33612345678"),
  person("Bilal", "00923455550104"), person("JAZZ", "JAZZ"), person("زینب", "03015550105"),
]);
const names = (input: string) => book.suggest(input).map((m) => m.contact.name);
const bold = (input: string) => {
  const m = book.suggest(input)[0]!;
  return [m.name && m.contact.name.slice(...m.name), m.number && m.phone.number.slice(...m.number)];
};

test("the keypad finds names by their letters, at the start of any word", () => {
  expect(names("254")).toEqual(["Ali Khan"]);
  expect(names("5426")).toEqual(["Ali Khan"]);
  expect(names("35")).toContain("Élodie");
  expect(names("426")).toEqual([]);
  expect(bold("625")).toEqual(["Mal", undefined]);
});

test("a number matches however its country code was typed or saved", () => {
  for (const typed of ["0321555", "+92321555", "0092321555", "321555"]) expect(names(typed)).toEqual(["Sana Malik"]);
  for (const typed of ["0345555", "+92345555"]) expect(names(typed)).toEqual(["Bilal"]);
  expect(bold("0300123")).toEqual([undefined, "0300 123"]);
  expect(bold("0321555")).toEqual([undefined, "321 555"]);
  expect(names("0301555")).toEqual(["زینب"]);
});

test("one digit, codes and unknown numbers suggest nothing", () => {
  for (const typed of ["", "2", "00", "*100#", "0999999"]) expect(names(typed)).toEqual([]);
});

test("numbers called more often come first", () => {
  const two = new Book([person("Ali", "111"), person("Alina", "222")]);
  expect(two.suggest("254").map((m) => m.contact.name)).toEqual(["Ali", "Alina"]);
  expect(two.suggest("254", (k) => (k === "222" ? 3 : 0)).map((m) => m.contact.name)).toEqual(["Alina", "Ali"]);
});

test("search finds every word, accents aside, and numbers", () => {
  const found = (q: string) => book.search(q).map((c) => c.name);
  expect([found("mal sa"), found("elo"), found("lik"), found("0321 555"), found("زین")]).toEqual([["Sana Malik"], ["Élodie"], [], ["Sana Malik"], ["زینب"]]);
  expect(found(" ")).toHaveLength(6);
  expect(["Élodie", "زینب", "9"].map(initial)).toEqual(["E", "#", "#"]);
});

test("people who share a number each keep their own page", () => {
  const ammi = person("Ammi", "042111222"), abbu = person("Abbu", "042111222", "0300999888");
  const home = new Book([ammi, abbu, person("Aapa", "042111222")]);
  expect(home.find(home.keyOf(abbu))?.contact.name).toBe("Abbu");
});

const part = (ts: number, i: number, parts: number, ...list: Contact[]) => saveIncoming(`${ts}-${i}`, { type: "contacts", ts, part: i, parts, list });
const saved = async () => (await getContacts()).list.map((c) => c.name);
beforeEach(() => forgetEverything());

test("a contact list is used once all parts are in, and never replaced by an older one", async () => {
  await part(10, 1, 2, person("B", "2"));
  expect(await saved()).toEqual([]);
  await part(10, 0, 2, person("A", "1"));
  expect(await saved()).toEqual(["A", "B"]);
  await part(20, 0, 2, person("C", "3"));
  expect(await saved()).toEqual(["A", "B"]);
  await part(15, 0, 1, person("Late", "9"));
  await part(20, 1, 2, person("D", "4"));
  expect(await saved()).toEqual(["C", "D"]);
  await part(10, 0, 1, person("Old", "0"));
  expect(await saved()).toEqual(["C", "D"]);
  await part(30, 0, 1);
  expect(await saved()).toEqual([]);
});

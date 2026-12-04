/**
 * Invariant 199 (`follow-up-text-follows-its-language`): Follow-up's UI text comes from one translation layer, in the
 * language its own setting picks (Same as Paseo: the app's), falling back key by key to English, never a raw key.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { register } from "node:module";
import { createElement } from "react";
import { CONTEXT, EN, LOCALES, languageRowShown, localesNow, english, exportEnglish, flatKeys, isLanguageChoice, languageOptions, localeChain, localeProblems, resolveLocale, translator, type TextResource } from "../shared/i18n";

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const { create, act } = await import("react-test-renderer" as string) as {
  create: (el: unknown) => { root: { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void };
  act: (f: () => void | Promise<void>) => Promise<void>;
};
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const root = new URL("../", import.meta.url);
const source = (path: string) => readFile(new URL(path, root), "utf8");

/** A test-only locale: only English ships, so the switch is proven with this. */
const ZZ: TextResource = { moves: { signOff: "ZZ sign off", signOffNext: "ZZ sign off & next", laterOpen: "ZZ later…", laterUntil: "ZZ until {{time}}" }, laterChoices: { hour: "ZZ hour" } };

test("the resources load through the SDK's defineTranslations, unchanged", async () => {
  const sdk = await import(new URL("node_modules/@getpaseo/plugin/dist/client/translations.js", root).href) as { defineTranslations: (d: { resources: Record<string, TextResource> }) => { message: (key: string, options?: object) => unknown } };
  const defined = sdk.defineTranslations({ resources: { ...LOCALES, zz: ZZ } });
  for (const key of flatKeys(EN)) assert.ok(defined.message(key, { time: "x", language: "x" }), key);
  assert.throws(() => sdk.defineTranslations({ resources: { en: EN, zz: { moves: { nope: "x" } } } }), /Unknown translation key/);
});

test("a lookup falls back key by key to English and never shows a raw key", () => {
  const t = translator("zz", { ...LOCALES, zz: ZZ });
  assert.equal(t("moves.signOff"), "ZZ sign off");
  assert.equal(t("moves.laterUntil", { time: "09:00" }), "ZZ until 09:00");
  assert.equal(t("moves.later"), "Later", "a key zz lacks reads in English");
  assert.equal(t("laterChoices.tomorrow"), "Tomorrow 09:00");
  assert.equal(translator("zz-Latn", { ...LOCALES, zz: ZZ })("moves.signOff"), "ZZ sign off", "a regional locale reads its base language");
  assert.deepEqual(localeChain("pt-BR"), ["pt-BR", "pt", "en"]);
  assert.equal(translator("tr")("moves.signOff"), "Sign off", "a language Follow-up doesn't ship reads English");
  assert.equal(t("moves.nope" as never), "", "a key no locale has reads as nothing, never as its name");
  assert.equal(english("moves.laterUntil"), "Later until ", "a missing value fills empty, never {{time}}");
});

test("plurals follow the SDK's _one/_other suffixes", () => {
  const t = translator("en", { en: { ...EN, n: { agents_one: "{{count}} agent", agents_other: "{{count}} agents" } } });
  assert.equal(t("n.agents" as never, { count: 1 }), "1 agent");
  assert.equal(t("n.agents" as never, { count: 3 }), "3 agents");
});

test("the setting picks the language; Same as Paseo, or unset, follows the app", () => {
  assert.equal(resolveLocale("app", "fr"), "fr");
  assert.equal(resolveLocale(undefined, "ja"), "ja");
  assert.equal(resolveLocale("en", "fr"), "en");
  assert.equal(resolveLocale(undefined, undefined), "en", "a host that reports no language reads English");
  assert.ok(isLanguageChoice("app") && isLanguageChoice("en"));
  assert.ok(!isLanguageChoice("tr") && !isLanguageChoice(""), "only shipped languages are choices");
  assert.deepEqual(languageOptions(english, { ...LOCALES, zz: ZZ }).map(o => o.label), ["Same as Paseo", "English", "zz"]);
  assert.equal(languageOptions(english, LOCALES, "fr")[0].label, "Same as Paseo (Français)", "Same as Paseo says what it resolves to");
});

test("the Language row shows only once a second language ships, or a render run adds one", () => {
  assert.equal(languageRowShown(LOCALES), false, "English alone: no row, a picker with one real choice is clutter");
  assert.equal(languageRowShown({ ...LOCALES, zz: ZZ }), true);
  const g = globalThis as { __FOLLOW_UP_RENDER_LOCALES__?: unknown };
  g.__FOLLOW_UP_RENDER_LOCALES__ = { zz: ZZ };
  try {
    assert.equal(languageRowShown(), true);
    assert.equal(translator("zz")("moves.signOff"), "ZZ sign off");
    assert.equal(LOCALES.en, localesNow().en, "a render locale never replaces a shipped one");
  } finally { delete g.__FOLLOW_UP_RENDER_LOCALES__; }
  assert.equal(languageRowShown(), false);
});

test("every key has a context note, and every locale file has only known keys", async () => {
  assert.deepEqual(Object.keys(CONTEXT).sort(), flatKeys(EN).sort());
  for (const [key, note] of Object.entries(CONTEXT)) assert.ok(note.length > 20, `${key}: a note says where it shows`);
  for (const [code, resource] of Object.entries(LOCALES)) assert.deepEqual(localeProblems(code, resource), [], code);
  for (const file of (await readdir(new URL("locales/", root))).filter(f => f.endsWith(".json") && f !== "en.context.json")) {
    assert.deepEqual(localeProblems(file, JSON.parse(await source(`locales/${file}`))), [], file);
  }
  assert.deepEqual(localeProblems("zz", { moves: { signOff: "x", nope: "y", laterUntil: "{{when}}" } }),
    ["zz: unknown key moves.nope", "zz: moves.laterUntil placeholders differ from English (time)"]);
});

test("npm run i18n:export's English file is current", async () => {
  const exported = exportEnglish();
  assert.deepEqual(JSON.parse(await source("locales/en.context.json")), exported, "run npm run i18n:export");
  assert.match((JSON.parse(await source("package.json")) as { scripts: Record<string, string> }).scripts["i18n:export"], /i18n-export/);
});

test("the moves are translated wherever they render", async () => {
  // No move keeps a literal English label: each goes through the one layer.
  for (const file of ["client/pill.tsx", "client/home.tsx", "client/catch-up.tsx", "shared/row-menu.ts", "client/inbox.tsx"]) {
    const text = await source(file);
    for (const literal of [/title="Sign off( & next)?"/, /title="Later…?"/, /label: "Sign off"/, /label: "Later"/, /title: "Follow-up: [Ss]ign off/, /\["hour", "In 1 hour"\]/])
      assert.ok(!literal.test(text), `${file}: ${literal}`);
  }
});

test("the moves render in the chosen language, and Same as Paseo follows the app", async () => {
  const { publishDisplay } = await import("../client/display");
  const { useText } = await import("../client/i18n");
  const client = await import("@getpaseo/plugin/client" as string) as { translationHost: { set(l: string | undefined): void } };
  const { Button } = await import("../client/kit");
  const theme = { colors: new Proxy({}, { get: () => "#888888" }) } as never;
  function Moves() { const t = useText(); return createElement(Button, { theme, title: t("moves.signOff"), onPress() {} }); }
  const shown = async () => {
    let tree!: ReturnType<typeof create>;
    await act(() => { tree = create(createElement(Moves)); });
    try { return tree.root.findAll(n => typeof n.type === "string" && typeof n.children?.[0] === "string").map(n => n.children[0]).join("|"); }
    finally { await act(() => tree.unmount()); }
  };
  LOCALES.zz = ZZ;
  try {
    assert.match(await shown(), /Sign off/, "no setting, no app language (Paseo 0.15): English");
    client.translationHost.set("zz");
    assert.match(await shown(), /ZZ sign off/, "Same as Paseo follows the app's language");
    publishDisplay({ language: "en" } as never);
    assert.doesNotMatch(await shown(), /ZZ/, "an explicit language overrides the app's");
    client.translationHost.set(undefined);
    publishDisplay({ language: "zz" } as never);
    assert.match(await shown(), /ZZ sign off/, "the setting alone switches Follow-up");
  } finally { delete LOCALES.zz; client.translationHost.set(undefined); publishDisplay({} as never); }
});

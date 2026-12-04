/**
 * Follow-up's UI text, in one place for translators (invariant 199, docs/translations.md).
 *
 * Resources keep the shape of the plugin SDK's `defineTranslations` (`{ resources: { en, ... } }`, nested objects of
 * strings, `{{name}}` placeholders, `_one`/`_other` plural suffixes), so they stay loadable by it; tests run them
 * through it. The lookup is Follow-up's own, because Follow-up has its own Language setting (Display `language`):
 * Paseo's app offers only its own languages, and Follow-up may ship others.
 *
 * A key names one meaning, not one English word: `moves.later` (the move) and `moves.laterStatus` (what the pill
 * says after it) are separate keys, so a language can word them apart. Agent-facing text (tool descriptions, hook
 * text) stays English and never comes here.
 */

/** English, the source every other locale is checked against. Each key has a note in CONTEXT below. */
export const EN = {
  moves: {
    signOff: "Sign off",
    signOffHint: "Clears this agent from Needs you",
    signOffNext: "Sign off & next",
    later: "Later",
    laterOpen: "Later…",
    laterKey: "Later (L)",
    laterSheet: "Remind me later",
    laterBack: "Back in your Needs you",
    laterUntil: "Later until {{time}}",
    laterStatus: "Later",
    signedOff: "Signed off",
    movedToLater: "Moved to Later",
    snoozeFlag: "Snooze agent flag",
    snoozeFlagOpen: "Snooze agent flag…",
    snoozeFlagShort: "Snooze flag",
    snoozeFlagKey: "Snooze agent flag (L)",
    snoozeOthers: "Snooze other items",
    noLaterForAsks: "No Later: questions stay until you answer or remove them",
    noLaterHere: "No Later on this card",
    nothingToSnooze: "Nothing moved: this agent has no flag to snooze, and questions stay in Needs you.",
    nothingMoved: "Nothing moved: questions stay in Needs you.",
  },
  laterChoices: {
    hour: "In 1 hour",
    hourShort: "1 hour",
    tonight: "Tonight 18:00",
    tomorrow: "Tomorrow 09:00",
    nextEvent: "Next event",
  },
  commands: {
    signOffNext: "Follow-up: Sign off & next",
    signOff: "Follow-up: Sign off",
    laterTomorrow: "Follow-up: Snooze agent flag (tomorrow 09:00)",
  },
  settings: {
    language: {
      title: "Language",
      label: "Show Follow-up in",
      hint: "Changes only Follow-up's screens, not the rest of Paseo. Text not translated yet shows in English.",
      sameAsPaseo: "Same as Paseo",
      sameAsPaseoNow: "Same as Paseo ({{language}})",
    },
  },
} as const;

/** One note per key: where it shows and what it does, for translators (`npm run i18n:export`). */
export const CONTEXT: Record<TextKey, string> = {
  "moves.signOff": "Button. Clears the agent from Needs you (the developer read it and has nothing to add). Shown on the composer pill, Home's pane and phone dock, Catch up and the row menu.",
  "moves.signOffHint": "Screen-reader hint on the Sign off button: what pressing it does.",
  "moves.signOffNext": "Button. Signs this agent off and opens the next agent that needs the developer.",
  "moves.later": "Button or menu item. Puts the agent off until a chosen time; the choices follow it. Also the label in front of the choices on the pill.",
  "moves.laterOpen": "Button that opens the list of Later times (the ellipsis says a choice follows).",
  "moves.laterKey": "Tooltip on Catch up's Later icon; L is the keyboard key and stays L.",
  "moves.laterSheet": "Title of the phone sheet that lists the Later times.",
  "moves.laterBack": "Heading over the Later times in Catch up: the agent comes back to Needs you at that time.",
  "moves.laterUntil": "Menu hint on Later when the agent is already put off. {{time}} is a time like \"tomorrow 09:00\".",
  "moves.laterStatus": "Status word, not a button: the pill's label right after Later was pressed (with Undo beside it).",
  "moves.signedOff": "Status: the pill's title right after Sign off was pressed (with Undo beside it).",
  "moves.movedToLater": "Status: the pill's title right after Later was pressed (with Undo beside it).",
  "moves.snoozeFlag": "Button or menu item, in place of Later where questions need the developer too: it puts off only the agent's own flag. Also the label before the times on the pill, and the phone sheet's title.",
  "moves.snoozeFlagOpen": "The same as a button that opens the list of times (the ellipsis says a choice follows).",
  "moves.snoozeFlagShort": "The same under an icon or on a narrow phone dock, where space is short.",
  "moves.snoozeFlagKey": "Tooltip on Catch up's snooze icon; L is the keyboard key and stays L.",
  "moves.snoozeOthers": "Menu item on a workspace's row that has questions: puts off its other items (a paused follow-up, repairs to send), never the questions.",
  "moves.noLaterForAsks": "Tooltip on Catch up's disabled Later on a question or an unsent answer.",
  "moves.noLaterHere": "Tooltip on Catch up's disabled Later on a card that belongs to no agent's flag.",
  "moves.nothingToSnooze": "Toast after the command palette's snooze found no flag on the agent.",
  "moves.nothingMoved": "Toast after Later on a workspace row found only questions left there.",
  "laterChoices.hour": "A Later time: one hour from now.",
  "laterChoices.hourShort": "The same time on a phone, where space is short: one hour from now.",
  "laterChoices.tonight": "A Later time: today at 18:00 (hidden after 18:00). Keep the 24-hour time.",
  "laterChoices.tomorrow": "A Later time: tomorrow at 09:00.",
  "laterChoices.nextEvent": "A Later time: right after the developer's next calendar event.",
  "commands.signOffNext": "Command palette (⌘K) item. \"Follow-up\" is the product's name and stays as it is.",
  "commands.signOff": "Command palette (⌘K) item that signs off the current agent. \"Follow-up\" stays as it is.",
  "commands.laterTomorrow": "Command palette (⌘K) item that puts the current agent's flag off until tomorrow 09:00. Questions stay in Needs you.",
  "settings.language.title": "Settings section title (Settings → General).",
  "settings.language.label": "Settings row label for the language picker; the picked language completes the phrase.",
  "settings.language.hint": "Settings row hint under the language picker.",
  "settings.language.sameAsPaseo": "The picker's first choice: use whatever language the Paseo app is in.",
  "settings.language.sameAsPaseoNow": "The same choice when the app's language is known. {{language}} is that language in its own name, e.g. \"Français\".",
};

export type TextResource = { readonly [key: string]: string | TextResource };
type Leaves<T, P extends string = ""> = { [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Leaves<T[K], `${P}${K}.`> }[keyof T & string];
export type TextKey = Leaves<typeof EN>;
export type TextVars = { count?: number; [name: string]: string | number | undefined };
/** Looks up one key in the chosen language. */
export type Tr = (key: TextKey, vars?: TextVars) => string;

/**
 * The languages Follow-up ships, in the SDK's `resources` shape. English only for now; a translation adds its file
 * here (and to LANGUAGE_NAMES). Tests add a test-only locale to prove the switch.
 */
export const LOCALES: Record<string, TextResource> = { en: EN };

/**
 * The languages on offer now: LOCALES, plus any a render run hands the page (`scripts/screenshots.mjs --only i18n`
 * sets `__FOLLOW_UP_RENDER_LOCALES__` before the app loads, so the Language row can be rendered while only English
 * ships). Nothing in the product sets it.
 */
export function localesNow(): Record<string, TextResource> {
  const extra = (globalThis as { __FOLLOW_UP_RENDER_LOCALES__?: Record<string, TextResource> }).__FOLLOW_UP_RENDER_LOCALES__;
  return extra && typeof extra === "object" ? { ...extra, ...LOCALES } : LOCALES;
}

/** Settings shows the Language row only once there's a real choice: a second language besides English. */
export function languageRowShown(locales: Record<string, TextResource> = localesNow()): boolean {
  return Object.keys(locales).length > 1;
}
export const SOURCE_LOCALE = "en";
/** The Display `language` value that follows Paseo's app (also what an unset value means). */
export const SAME_AS_PASEO = "app";

/** Each language in its own name, for the picker. */
export const LANGUAGE_NAMES: Record<string, string> = {
  ar: "العربية", en: "English", es: "Español", fr: "Français", ja: "日本語", ko: "한국어", "pt-BR": "Português (Brasil)",
  ru: "Русский", tr: "Türkçe", "zh-CN": "简体中文",
};

/** A language's name in itself from Intl, capitalised ("eo" → "Esperanto"); the code when Intl can't say. */
export function languageName(code: string): string {
  if (LANGUAGE_NAMES[code]) return LANGUAGE_NAMES[code];
  try { const name = new Intl.DisplayNames([code], { type: "language" }).of(code); if (name && name !== code) return name[0].toLocaleUpperCase(code) + name.slice(1); } catch { /* old engines */ }
  return code;
}

/**
 * The picker's choices: Same as Paseo (naming the app's language when known, so it says what it resolves to), then
 * every shipped language in its own name.
 */
export function languageOptions(t: Tr, locales: Record<string, TextResource> = localesNow(), appLocale?: string): { value: string; label: string }[] {
  return [{ value: SAME_AS_PASEO, label: appLocale ? t("settings.language.sameAsPaseoNow", { language: languageName(appLocale) }) : t("settings.language.sameAsPaseo") },
    ...Object.keys(locales).sort().map(code => ({ value: code, label: languageName(code) }))];
}

/** True when `value` is a Display `language` set_display accepts: Same as Paseo or a shipped language. */
export function isLanguageChoice(value: unknown, locales: Record<string, TextResource> = LOCALES): value is string {
  return value === SAME_AS_PASEO || (typeof value === "string" && Object.hasOwn(locales, value));
}

/** The locale Follow-up shows: the setting's language, or (Same as Paseo, unset) the app's, else English. */
export function resolveLocale(setting: string | null | undefined, appLocale: string | null | undefined): string {
  if (setting && setting !== SAME_AS_PASEO) return setting;
  return appLocale || SOURCE_LOCALE;
}

/** "pt-BR" → ["pt-BR", "pt", "en"]: the locales a key is looked up in, in order. */
export function localeChain(locale: string): string[] {
  const chain = [locale];
  const base = locale.split("-")[0];
  if (base && base !== locale) chain.push(base);
  if (!chain.includes(SOURCE_LOCALE)) chain.push(SOURCE_LOCALE);
  return chain;
}

function find(resource: TextResource | undefined, path: string): string | undefined {
  let at: TextResource | string | undefined = resource;
  for (const part of path.split(".")) {
    if (!at || typeof at === "string" || !Object.hasOwn(at, part)) return undefined;
    at = at[part];
  }
  return typeof at === "string" && at.trim() ? at : undefined;
}

function plural(locale: string, count: number): string {
  try { return new Intl.PluralRules(locale).select(count); } catch { return "other"; }
}

const fill = (text: string, vars: TextVars | undefined) =>
  text.replace(/{{\s*-?\s*([^}\s,]+)[^}]*}}/g, (_, name: string) => vars?.[name] === undefined ? "" : String(vars[name]));

/**
 * A lookup in `locale` that falls back key by key (`pt-BR`, then `pt`, then English) and never shows a raw key: a
 * key missing everywhere reads as nothing, not as "moves.signOff".
 */
export function translator(locale: string, locales: Record<string, TextResource> = localesNow()): Tr {
  const chain = localeChain(locale);
  return (key, vars) => {
    for (const code of chain) {
      const resource = locales[code];
      const count = vars?.count;
      const text = (typeof count === "number" ? find(resource, `${key}_${plural(code, count)}`) ?? find(resource, `${key}_other`) : undefined) ?? find(resource, key);
      if (text !== undefined) return fill(text, vars);
    }
    return "";
  };
}

/** English, for pure code with no locale in reach and for tests. */
export const english: Tr = translator(SOURCE_LOCALE);

/** Every key of a resource, flattened ("moves.signOff"). */
export function flatKeys(resource: TextResource, prefix = ""): string[] {
  return Object.entries(resource).flatMap(([key, value]) => typeof value === "string" ? [`${prefix}${key}`] : flatKeys(value, `${prefix}${key}.`));
}

const placeholders = (text: string) => [...new Set([...text.matchAll(/{{\s*-?\s*([^}\s,]+)[^}]*}}/g)].map(m => m[1]))].sort().join(",");

/**
 * What's wrong with a locale's file against English: keys English doesn't have (a plural form counts as its base),
 * placeholders that differ, empty strings. Empty means it's fine. Missing keys are fine: they fall back to English.
 */
export function localeProblems(locale: string, resource: unknown): string[] {
  if (!resource || typeof resource !== "object" || Array.isArray(resource)) return [`${locale}: not an object of strings`];
  const problems: string[] = [];
  const walk = (node: Record<string, unknown>, prefix: string) => {
    for (const [key, value] of Object.entries(node)) {
      const path = `${prefix}${key}`;
      if (value && typeof value === "object" && !Array.isArray(value)) { walk(value as Record<string, unknown>, `${path}.`); continue; }
      if (typeof value !== "string") { problems.push(`${locale}: ${path} is not a string`); continue; }
      const base = path.replace(/_(zero|one|two|few|many|other)$/, "");
      const source = find(EN, path) ?? find(EN, base) ?? find(EN, `${base}_other`);
      if (source === undefined) { problems.push(`${locale}: unknown key ${path}`); continue; }
      if (!value.trim()) problems.push(`${locale}: ${path} is empty`);
      else if (placeholders(value) !== placeholders(source)) problems.push(`${locale}: ${path} placeholders differ from English (${placeholders(source) || "none"})`);
    }
  };
  walk(resource as Record<string, unknown>, "");
  return problems;
}

/** The translators' file: every English string with its note, keyed like the resource. */
export function exportEnglish(): { locale: string; strings: Record<string, { text: string; context: string }> } {
  return { locale: SOURCE_LOCALE, strings: Object.fromEntries(flatKeys(EN).map(key => [key, { text: find(EN, key)!, context: CONTEXT[key as TextKey] }])) };
}

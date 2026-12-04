import * as sdk from "@getpaseo/plugin/client";
import { useMemo, useSyncExternalStore } from "react";
import { english, localesNow, resolveLocale, translator, type Tr } from "../shared/i18n";
import { displayValues, subscribeDisplay } from "./display";

/**
 * Follow-up's text in its own language (invariant 199, docs/translations.md): Display `language`, or with Same as
 * Paseo the app's language, read from the SDK's translation runtime. Paseo 0.15 has none, and a surface outside a
 * plugin contribution has no provider: both read English, never a crash.
 */
let probe: unknown = null;
export function useAppLocale(): string | undefined {
  const use = (sdk as { useTranslation?: (messages: never) => { locale: string } }).useTranslation;
  if (typeof use !== "function") return undefined;
  try {
    probe ??= (sdk as { defineTranslations: (d: unknown) => unknown }).defineTranslations({ resources: { en: { language: "English" } } });
    return use(probe as never).locale;
  } catch { return undefined; }
}

/** Display `language` as this client last read it, live. */
export function useLanguageSetting(): string | undefined {
  return useSyncExternalStore(subscribeDisplay, () => displayValues()?.language, () => undefined);
}

/** The lookup every Follow-up surface reads its words through. */
export function useText(): Tr {
  const app = useAppLocale();
  const setting = useLanguageSetting();
  const locale = resolveLocale(setting, app);
  // The locales are read at render time, so a language added under test or by a render run reaches the next render.
  const resource = localesNow()[locale];
  return useMemo(() => locale === "en" ? english : translator(locale), [locale, resource]);
}

let appLocaleNow: () => string | undefined = () => undefined;
/** index.client.tsx hands the host's language here (Paseo 0.16's `client.i18n.locale`; absent on 0.15). */
export function setAppLocaleSource(source: () => string | undefined) { appLocaleNow = source; }

/** Outside React (⌘K items, the row menu's builder): the setting's language, or the app's from the host. */
export function textNow(): Tr {
  let app: string | undefined;
  try { app = appLocaleNow(); } catch { app = undefined; }
  return translator(resolveLocale(displayValues()?.language, app));
}

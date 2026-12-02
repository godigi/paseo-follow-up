# Translations

Follow-up's UI text goes through one layer, `shared/i18n.ts`, in the language of its own Language setting
(invariant 199). Phase 1 converted the moves (Sign off, Sign off & next, Later and its times) and the setting itself;
the rest of the UI moves to keys after the workspace view redesign. Only English ships today.

## Why Follow-up has its own setting

Paseo's app offers its own list of languages, and the plugin SDK's `useTranslation` resolves a plugin's text in the
app's language, so a language Paseo doesn't offer would never show. Follow-up's Display field `language` is `app`
(Same as Paseo, the default) or any language Follow-up ships; the client reads the app's language from the SDK's
translation runtime (Paseo 0.16) and the host's `client.i18n.locale` where no hook can run (⌘K items, the row menu).
Paseo 0.15 has neither, so Same as Paseo reads English there.

Settings → General shows the Language row only once a second language ships (`languageRowShown`): with English alone
it would be a picker with one real choice. The setting, `display_settings`/`set_display` and the lookup exist either
way. `scripts/screenshots.mjs --only i18n` renders the row by handing the page a bracketed pseudo-locale
(`__FOLLOW_UP_RENDER_LOCALES__`, read by `localesNow`); nothing in the product sets it.

## The layer

- `EN` is the source. Keys name a meaning, not a word: `moves.later` is the move, `moves.laterStatus` the status the
  pill shows after it, so a language can word them apart. Every key has a note in `CONTEXT` (where it shows, what it
  does); the test fails on a key without one.
- `LOCALES` holds every shipped language in the SDK's `defineTranslations` resource shape (nested strings, `{{name}}`
  placeholders, `_one`/`_other` plurals); `tests/i18n.test.ts` loads them through the SDK to keep them compatible.
- `translator(locale)` looks a key up in `pt-BR`, then `pt`, then English, key by key, and never shows a raw key.
- Client code reads `useText()` (`client/i18n.tsx`); pure code takes a `t` (`rowMenu`, `laterChoices`), English when
  absent; `textNow()` serves code outside React.
- Agent-facing text (tool descriptions, hook text, `set_display`'s help) stays English and never goes through it.

## For translators

`npm run i18n:export` (`scripts/i18n-export.ts`) writes `locales/en.json` (English in the resource shape a translation
copies) and `locales/en.context.json` (every string with its note), then checks every `locales/<code>.json` has only
keys English has, with the same placeholders. A missing key is fine: it shows in English. Shipping a language means
adding its file to `LOCALES` and its own name to `LANGUAGE_NAMES`.

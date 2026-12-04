// @getpaseo/plugin/client under the strict native stand-in: hooks a rendered component may call, inert.
/** Every URL the client opened in the system browser, for tests (tests/link-open.test.ts). */
export const opened = [];
export const openExternalUrl = async url => { opened.push(url); };
export const useAgent = () => null;
/** What usePaseo returns: inert by default; `paseoHost.set(api)` hands a fake (tests/chat-keeps.test.ts). */
let paseoApi = {};
export const usePaseo = () => paseoApi;
export const paseoHost = { set(api) { paseoApi = api; } };
/** Every RPC a rendered component made, in order, with its input; `rpcReply` answers them (default: a sent answer). */
export const rpcCalls = [];
export const rpc = { reply: (_name, _input) => ({ question: { answer: { delivery: { state: "sent" } } } }) };
// Stable per contract, as Paseo's own useRpc is (a useCallback): an effect that depends on it doesn't re-run each render.
const callers = new Map();
export const useRpc = contract => {
  if (!callers.has(contract)) callers.set(contract, async input => { rpcCalls.push({ name: contract?.name, input }); return rpc.reply(contract?.name, input); });
  return callers.get(contract);
};
export const useSettings = () => ({ data: undefined });
// Paseo's signature: (tab, schema, defaultState) -> [state, set].
/** `tabState.override` replaces every tab's default state (a test that opens every fold, tests/phone-tab.test.ts). */
export const tabState = { override: null };
export const useTabState = (_tab, _schema, init) => [tabState.override ?? init, () => {}];
/**
 * Paseo's dictation hook: absent by default, as on a Paseo without it (0.16). `dictationHost.set(hook)` adds a fake,
 * `set(undefined)` removes it again; the live binding is what `import * as client` reads.
 */
export let usePaseoDictation = undefined;
export const dictationHost = { set(hook) { usePaseoDictation = hook; } };
/**
 * Paseo 0.16's translations: absent by default, as on Paseo 0.15. `translationHost.set("fr")` stands in for an app in
 * that language (useTranslation's `locale`), `set(undefined)` removes it again (tests/i18n.test.ts).
 */
export let useTranslation = undefined;
export const defineTranslations = definition => ({ resources: definition.resources, message: () => ({}) });
export const translationHost = { set(locale) { useTranslation = locale === undefined ? undefined : () => ({ locale, t: () => "" }); } };
/**
 * Paseo 0.16's composers: absent by default, as on Paseo 0.15. `composersHost.set(hook)` adds a fake. Set it before the
 * client modules are imported: whether the host has composers is read once (client/put-in-chat.ts).
 */
export let useComposers = undefined;
export const composersHost = { set(hook) { useComposers = hook; } };

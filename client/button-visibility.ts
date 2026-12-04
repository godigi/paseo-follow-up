import type { PluginClientContext, PluginButtonRegistration } from "@getpaseo/plugin/client";
import { displayValues, subscribeDisplay } from "./display";

export function withButtonVisibility(client: PluginClientContext) {
  const entries = new Set<{ reconcile(): void; remove(): void }>();
  // off-means-fully-off: a Display document read before this subscribed (the last client's kept copy, invariant 213)
  // decides from the first registration, so an off pill or header button never flashes on.
  const known = displayValues();
  let enableHeader = known ? known.enable_header_button !== false : true;
  // Unknown is not off: older saved documents predate the pill preference.
  let enableComposer = known ? known.enable_composer_pill !== false : true;
  function gated<K extends "addHeaderButton" | "addComposerPill">(method: K, input: Parameters<PluginClientContext[K]>[0]): PluginButtonRegistration {
    let descriptor = input.button;
    let registration: PluginButtonRegistration | undefined;
    const entry = {
      reconcile() {
        const enabled = method === "addHeaderButton" ? enableHeader : enableComposer;
        if (enabled && !registration) registration = (client[method] as (value: typeof input) => PluginButtonRegistration)({ ...input, button: descriptor });
        if (!enabled && registration) { registration.remove(); registration = undefined; }
      },
      remove() { registration?.remove(); registration = undefined; entries.delete(entry); },
    };
    entries.add(entry);
    entry.reconcile();
    return { remove: entry.remove, update(patch) { descriptor = { ...descriptor, ...patch }; registration?.update(patch); } };
  }
  const buttons = Object.create(client) as PluginClientContext;
  buttons.addHeaderButton = input => gated("addHeaderButton", input);
  buttons.addComposerPill = input => gated("addComposerPill", input);
  const unsubscribe = subscribeDisplay(values => {
    enableHeader = values.enable_header_button;
    // Unknown is not off: older saved documents predate the pill preference.
    enableComposer = values.enable_composer_pill !== false;
    for (const entry of entries) entry.reconcile();
  });
  return { client: buttons, dispose() { unsubscribe(); for (const entry of [...entries]) entry.remove(); } };
}

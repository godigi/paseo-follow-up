import type { PluginClientContext, PluginSidebarItemContribution, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { displayFeed, inboxListRpc, trustBypassRpc } from "../shared/contracts";
import { openFeed } from "./feeds";
import { SettingsAction, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { isMac, searchShortcutHint, searchShortcutOf, searchShortcutOptions, type SearchShortcut , isDesktopApp, newShortcutHint, newShortcutOptions, newShortcutPreset, type NewShortcut} from "../shared/search-key";
import { useEffect, useSyncExternalStore } from "react";
import { ActivityIndicator, Platform, View } from "react-native";
import { Text } from "./text";
import { sharedRead } from "./shared-read";
import { BRIEF_NUDGE_HINT, DEFAULT_OPEN_WORKSPACE_ON, displayPreferences, displayRpc, trustCountText, type OpenWorkspaceOn } from "../shared/display";
import { sidebarVisibility } from "./sidebar-visibility";
import { appVisible, onVisible } from "./visibility";
import { NEW_NAME } from "../shared/new-name";
import { isLanguageChoice, languageOptions, languageRowShown, localesNow, SAME_AS_PASEO } from "../shared/i18n";
import { useAppLocale, useText } from "./i18n";
import { recallLastKnown, registerLastKnown } from "./last-known";

type Display = import("zod").infer<typeof displayPreferences.schema>;
const listeners = new Set<(values: Display) => void>();
export function subscribeDisplay(listener: (values: Display) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
/** The last Display values this client read (null until the first read): for choices made on a click, like where to open a workspace. */
let latest: Display | null = null;
listeners.add(values => { latest = values; });
export const displayValues = (): Display | null => latest;
/** Hands Display values to every follower (the settings screen's read, the feed, tests). */
export function publishDisplay(values: Display) { for (const listener of listeners) listener(values); }
/**
 * Display enable_cards as this client last read it, live: false only once a read said off (unknown is on, invariant 7).
 * Every place that draws an agent's card, or a link to one, asks this, so off draws none (docs/cards.md).
 */
/** Display enable_new_workspace_view (invariant 220): the index-and-reader view. Off until the document says on. */
export function useNewView(): boolean {
  return useSyncExternalStore(subscribeDisplay, () => latest?.enable_new_workspace_view === true, () => false);
}
export function useCardsOn(): boolean {
  return useSyncExternalStore(subscribeDisplay, () => latest?.enable_cards !== false, () => true);
}
/**
 * Display enable_summaries, live (off-means-fully-off): false only once a read said off. Off, no surface asks the worker
 * for a Summary, draws one or offers Rewrite.
 */
export function useSummariesOn(): boolean {
  return useSyncExternalStore(subscribeDisplay, () => latest?.enable_summaries !== false, () => true);
}
/**
 * Display enable_chat_cards as this client last read it (off-means-fully-off): false only once a read said off. Every
 * timeline transformer and renderer Follow-up adds to a chat asks this, so off leaves Paseo's own rows.
 */
export const chatCardsOn = (): boolean => latest?.enable_chat_cards !== false;
export function useChatCardsOn(): boolean {
  return useSyncExternalStore(subscribeDisplay, chatCardsOn, () => true);
}
/**
 * The Display document as it arrives (the feed's push or a read), for Home's order (client/home-view.ts): one
 * follow.display-feed per client, the Display store's (invariant 142). A late follower gets the last document at once.
 */
type DisplayDoc = { status: string; values?: unknown };
let latestDoc: DisplayDoc | null = null;
const docFollowers = new Set<(doc: DisplayDoc) => void>();
export function followDisplayDoc(follower: (doc: DisplayDoc) => void) { docFollowers.add(follower); if (latestDoc) follower(latestDoc); return () => { docFollowers.delete(follower); }; }

/** R2's measurement, where it's cheap to look: how often agents stated what they need on a flagged turn. */
export function briefShareText(stats: { days: number; total: number; tool: number; structured: number; fallback: number } | undefined): string {
  if (!stats) return "";
  if (!stats.total) return `No flagged turns in the last ${stats.days} days yet.`;
  const pct = Math.round((stats.tool / stats.total) * 100);
  const rest = [stats.structured ? `${stats.structured} from a permission, pause, error or PR` : "", stats.fallback ? `${stats.fallback} with nothing stated` : ""].filter(Boolean).join(", ");
  return `Last ${stats.days} days: agents stated what they need on ${stats.tool} of ${stats.total} flagged turns (${pct}%).${rest ? ` ${rest[0].toUpperCase()}${rest.slice(1)}.` : ""}`;
}

function TrustCount({ theme, inCard = false }: Pick<PluginSurfaceProps, "theme"> & { inCard?: boolean }) {
  const read = useRpc(trustBypassRpc);
  const stats = useQuery({ queryKey: ["follow-up", "trust-bypass"], queryFn: () => read({}), refetchInterval: 60_000 });
  const text = trustCountText(stats.data);
  if (!text) return null;
  return <View style={inCard ? { paddingHorizontal: 16, paddingVertical: 10 } : { paddingHorizontal: 4 }}>
    <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{text}</Text>
  </View>;
}

/**
 * The Overseer and AI priority switches, at the top of their cards in Settings → Agents. Same Display preferences as
 * before (enable_overseer, enable_ranker); only where they show moved.
 */
/**
 * Permissions, in Settings → Following after Defaults: Trust bypass agents and how many prompts it approved.
 * Same Display preference as before (enable_trust_bypass); only where it shows moved.
 */
export function PermissionsSection({ theme }: Pick<PluginSurfaceProps, "theme">) {
  const settings = useSettings(displayPreferences);
  if (settings.status !== "ready") return null;
  // The hint stands on its own (the tooltip only adds who still asks); the count sits inside the card, under its switch.
  return <SettingsSection title="Permissions" info="Agents in any other mode still ask, and so do questions and plan approval.">
    <SettingsCard>
      <SettingsSwitch label="Trust bypass agents" hint="Claude Code in Bypass and Codex in Full access still stop on some tool calls. This approves them while the agent is in that mode. Questions and plan approval still come to you." value={settings.values.enable_trust_bypass} disabled={settings.saving}
        onValueChange={enable_trust_bypass => void settings.save({ ...settings.values, enable_trust_bypass }, settings.revision)} />
      {settings.values.enable_trust_bypass && <TrustCount theme={theme} inCard />}
    </SettingsCard>
    {settings.saveError && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text>}
  </SettingsSection>;
}

/**
 * Settings → General → Language (invariant 199): Follow-up's own language. Same as Paseo follows the app; any other
 * choice is only Follow-up's, so a language Paseo doesn't offer can still show here. Each language in its own name.
 */
export function LanguageSection({ theme }: Pick<PluginSurfaceProps, "theme">) {
  const settings = useSettings(displayPreferences);
  const t = useText();
  const app = useAppLocale();
  // With English the only language, a picker has one real choice: no row (the setting and set_display still exist).
  if (settings.status !== "ready" || !languageRowShown()) return null;
  const locales = localesNow();
  const value = isLanguageChoice(settings.values.language, locales) ? settings.values.language : SAME_AS_PASEO;
  return <SettingsSection title={t("settings.language.title")}>
    <SettingsCard>
      <SettingsSelect label={t("settings.language.label")} hint={t("settings.language.hint")} value={value} options={languageOptions(t, locales, app)} disabled={settings.saving}
        onValueChange={(language: string) => void settings.save({ ...settings.values, language }, settings.revision)} />
    </SettingsCard>
    {settings.saveError && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text>}
  </SettingsSection>;
}

/** The Chats & display tab: In your chats, Where it shows, Opening and Keyboard (what each switch touches). */
export function DisplaySections({ theme }: Pick<PluginSurfaceProps, "theme">) {
  const settings = useSettings(displayPreferences);
  const list = useRpc(inboxListRpc);
  const share = useQuery({ queryKey: ["follow-up", "brief-share"], queryFn: () => list({}), refetchInterval: 60_000 });
  const values = settings.status === "ready" ? settings.values : undefined;
  useEffect(() => {
    if (values !== undefined) publishDisplay(values);
  }, [values]);

  if (settings.status === "loading") return <ActivityIndicator accessibilityLabel="Loading display settings" color={theme.colors.foregroundMuted} />;
  if (settings.status !== "ready") return (
    <View style={{ gap: 12 }}>
      <Text style={{ color: theme.colors.statusDanger }}>{settings.error}</Text>
      <SettingsCard>
        <SettingsAction label="Try loading the saved settings again" actionLabel="Retry" onPress={() => void settings.reload()} />
        {settings.status === "invalid" && <SettingsAction label="Replace invalid display settings with defaults" actionLabel="Reset" disabled={settings.saving} onPress={() => void settings.reset()} />}

      </SettingsCard>
      {settings.saveError && <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text>}
    </View>
  );

  const save = (patch: Partial<Display>) => void settings.save({ ...settings.values, ...patch }, settings.revision);
  return (
    <>
    <SettingsSection title="In your chats" info="What Follow-up adds to your agents' chats and what it tells agents. Off takes a feature away completely: nothing drawn, no words to agents, no extra turns. Needs you and Home still list everything.">
      <SettingsCard>
        <SettingsSwitch label="Composer pill" hint="One pill above the message box, only while that agent or its workspace needs you." value={settings.values.enable_composer_pill} disabled={settings.saving} onValueChange={(enable_composer_pill) => save({ enable_composer_pill })} />
        <SettingsSwitch label="Cards in chats" hint="The card at the end of a turn saying what the agent needs, and cards for repairs, answers and Done. Off: chats show Paseo's own rows." value={settings.values.enable_chat_cards} disabled={settings.saving} onValueChange={(enable_chat_cards) => save({ enable_chat_cards })} />
        <SettingsSwitch label="Ask agents to state what they need" hint={BRIEF_NUDGE_HINT} value={settings.values.enable_brief_nudge} disabled={settings.saving || !settings.values.enable_inbox} onValueChange={(enable_brief_nudge) => save({ enable_brief_nudge })} />
        <SettingsSwitch label="Agent cards" hint="Screenshots, benchmarks and reports agents show in the workspace view. Off: none are shown and agents can't add them." value={settings.values.enable_cards} disabled={settings.saving} onValueChange={(enable_cards) => save({ enable_cards })} />
        <SettingsSwitch label="Questions you ask in chat" hint="They land in Your questions with the answer. Off: they stay in the chat. /ask still adds one." value={settings.values.enable_chat_questions} disabled={settings.saving} onValueChange={(enable_chat_questions) => save({ enable_chat_questions })} />
      </SettingsCard>
      {settings.values.enable_inbox && !!share.data?.briefStats && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17, paddingHorizontal: 4 }}>{briefShareText(share.data.briefStats)}</Text>}
      {settings.saveError && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text>}
    </SettingsSection>
    <SettingsSection title="Where it shows" info="Command-K (Ctrl-K on Windows and Linux) works whatever you hide here. Agents stay in Needs you until you sign them off or write to them; opening an agent doesn't clear it.">
      <SettingsCard>
        <SettingsSwitch label="Sidebar item" hint="Opens Follow-up with Needs you first. Its badge counts the agents that need you." value={settings.values.showSidebar} disabled={settings.saving} onValueChange={(showSidebar) => save({ showSidebar })} />
        <SettingsSwitch label="Workspace header button" hint="An icon in each workspace header. A dot appears when that workspace needs you." value={settings.values.enable_header_button} disabled={settings.saving} onValueChange={(enable_header_button) => save({ enable_header_button })} />
        <SettingsSwitch label="Needs-you inbox" hint="Off: no agent is flagged. The pill still shows workspace items, and the sidebar badge counts workspaces instead." value={settings.values.enable_inbox} disabled={settings.saving} onValueChange={(enable_inbox) => save({ enable_inbox })} />
        <SettingsSwitch label="Flag merged and closed PRs" hint="At the lowest priority, as the cue to archive." value={settings.values.enable_inbox_pr_closed} disabled={settings.saving || !settings.values.enable_inbox} onValueChange={(enable_inbox_pr_closed) => save({ enable_inbox_pr_closed })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Opening from the sidebar and Home" info="A workspace in Follow-up's sidebar list or Home's Open. Cmd or Ctrl-click opens the other one.">
      <SettingsCard>
        <SettingsSelect label="Open a workspace on" hint="Its workspace view: PRs, what the agents are doing and a reply box. Or its main agent's chat."
          value={settings.values.open_workspace_on ?? DEFAULT_OPEN_WORKSPACE_ON} options={[{ value: "view", label: "Workspace view" }, { value: "chat", label: "Main agent's chat" }]} disabled={settings.saving}
          onValueChange={(open_workspace_on: OpenWorkspaceOn) => save({ open_workspace_on })} />
        <SettingsSwitch label="Show Follow-up beside the chat" hint="Opening a chat from Follow-up also opens its workspace view in the side panel. Off: just the chat." value={settings.values.enable_dock_beside_chat} disabled={settings.saving} onValueChange={(enable_dock_beside_chat) => save({ enable_dock_beside_chat })} />
        <SettingsSwitch label="New workspace view (beta)" hint="Everything in the workspace as a list on the left, the item you pick read whole on the right. Off: the view you have today." value={settings.values.enable_new_workspace_view} disabled={settings.saving} onValueChange={(enable_new_workspace_view) => save({ enable_new_workspace_view })} />
      </SettingsCard>
      {settings.saveError && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text>}
    </SettingsSection>
    {Platform.OS === "web" && <SettingsSection title="Keyboard" info="Follow-up's key never takes one Paseo uses, and inside a code editor the editor keeps it. Pick None to keep it free.">
      <SettingsCard>
        <SettingsSelect label="Search from anywhere" hint={searchShortcutHint}
          value={searchShortcutOf(settings.values.search_shortcut)} options={searchShortcutOptions(isMac())} disabled={settings.saving}
          onValueChange={(search_shortcut: SearchShortcut) => save({ search_shortcut })} />
        <SettingsSelect label={`${NEW_NAME} from anywhere`} hint={newShortcutHint(isDesktopApp(), isMac())}
          value={newShortcutPreset(settings.values.new_shortcut, isDesktopApp())} options={newShortcutOptions(isMac())} disabled={settings.saving}
          onValueChange={(new_shortcut: NewShortcut) => save({ new_shortcut })} />
      </SettingsCard>
    </SettingsSection>}
    </>
  );
}

/** Settings notifications reach mounted screens; poll for changes made on other clients. */
export function contributeDisplay(client: PluginClientContext, item: PluginSidebarItemContribution) {
  const sidebar = sidebarVisibility(() => client.addSidebarHeaderItem(item));
  // Paseo 0.10.1 memoizes sidebar route resolution when an installation mounts.
  // Register synchronously, then reconcile the saved preference, so that an
  // already-open sidebar route can resolve its surface during that first render.
  sidebar.set(true);
  let disposed = false;
  let pending = false;
  let generation = 0;
  const update = (values: Display) => { generation += 1; sidebar.set(values.showSidebar); };
  listeners.add(update);
  const refresh = async () => {
    if (disposed || pending) return;
    pending = true;
    const currentGeneration = generation;
    try {
      const result = await sharedRead("settings.display.read", () => client.rpc(displayRpc.read, {}));
      if (generation === currentGeneration) apply(result);
    } catch {
      // Retain the last valid preference through temporary disconnects.
    } finally { pending = false; }
  };
  const apply = (result: DisplayDoc) => {
      if (!disposed && result.status === "ready") {
        latestDoc = result; for (const follower of docFollowers) follower(result);
        const parsed = displayPreferences.schema.safeParse(result.values);
        if (parsed.success) { sidebar.set(parsed.data.showSidebar); publishDisplay(parsed.data); }
      }
  };
  // Changes made on this client notify at once. Paseo 0.16 pushes other clients' and agents' changes
  // (follow.display-feed); on 0.15 they're picked up within a minute, and not at all while the app is hidden (it reads
  // once on return).
  let timer: ReturnType<typeof setInterval> | null = null;
  const pollDisplay = () => { if (timer) return; void refresh(); timer = setInterval(() => { if (appVisible()) void refresh(); }, 60_000); };
  const stopPoll = () => { if (timer) clearInterval(timer); timer = null; };
  // The feed went down (the worker restarted): read now and poll until it is back.
  // a-client-restart-never-blanks-follow-up (invariant 213): the last client's Display document draws the first frame
  // (the header button and pill wait on these values); the feed's first event replaces it.
  const kept = recallLastKnown("display", displayFeed.event);
  if (kept) apply(kept);
  const offKeep = registerLastKnown("display", () => latestDoc);
  const feed = openFeed(client, displayFeed, {}, { event: doc => { generation += 1; apply(doc); }, down: pollDisplay, up: stopPoll });
  if (!feed) pollDisplay();
  const offVisible = onVisible(() => { if (!feed?.live) void refresh(); });
  return () => {
    disposed = true; offKeep(); feed?.stop();
    if (timer) clearInterval(timer); offVisible();
    listeners.delete(update); latestDoc = null;
    sidebar.dispose();
  };
}

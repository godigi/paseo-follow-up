import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { onboardingKey } from "./install-scope";
import { openLink } from "./open-link";
import { Animated, Easing, Platform, View, type ViewStyle, type ScrollView as NativeScrollView } from "react-native";
import { Pressable, Text } from "./text";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { followSettingsRpc, onboardingChecksRpc, setFollowSettingsRpc, setOnboardingRpc } from "../shared/contracts";
import { BRIEF_NUDGE_HINT, displayPreferences } from "../shared/display";
import { ONBOARDING_STEPS, autoSendWrites, checksSummary, type Check, type Checks, type OnboardingStep, type OnboardingView } from "../shared/onboarding";
import { Button, IconButton, errorText, text, type Theme } from "./kit";
import { JobRows } from "./job-rows";
import { SETUP_JOBS } from "../shared/job-rows";
import { Spinner, useReducedMotion } from "./motion";
import { raised, runningColor, tint, withAlpha, type Colors } from "./theme";
import { DoneBody, FooterLink, SETUP_TITLE, SetupShell, WelcomeBody, type DoneFact } from "./setup-dialog";
import { closeSetup, setupSession, useSetupSession } from "./setup-ui";

/**
 * Getting started: the steps that take a fresh install to a configured Follow-up. Shown in Home's place while the
 * server says so (fresh install, or "Set up Follow-up again"), never forced on an existing install.
 * Every switch writes through the Settings screen's own RPC or settings document as it changes; the flow itself only
 * saves which step it's on, so a reload resumes there.
 */

export { onboardingKey };
const checksKey = ["follow-up", "onboarding-checks"];
const followKey = ["follow-up", "follow-settings"];

export { useOnboarding } from "./onboarding-read";

export type SetupDeps = {
  /** Opens Follow-up's settings, on a category when given (agents, reviewers, following). */
  openSettings(category?: string): void;
  /** Opens Follow-up's Home (the done page's Go to Home). */
  openHome?(): void;
  /** The plugin's display name, for the welcome page. */
  name?: string;
  /** What's new, one click away on the welcome and done pages: the installed version and how to open the notes. */
  whatsNew?: { version: string; open(): void } | null;
};

export const TITLES: Record<OnboardingStep, string> = {
  intro: "Follow-up keeps your agents' PRs moving",
  setup: "Choose what Follow-up does",
};

export function Setup({ theme, compact, view, deps }: { theme: Theme; compact: boolean; view: OnboardingView; deps: SetupDeps }) {
  const c = theme.colors; const t = text(c);
  const act = useRpc(setOnboardingRpc); const cache = useQueryClient(); const toast = useToast();
  const [saved, setStep] = useState<OnboardingStep>(view.step);
  const scroll = useRef<NativeScrollView>(null);
  const follow = useFollowSettings();
  // Checks start on the first frame so step 2 usually opens with its answers in. One cached call, never polled.
  const checks = useChecks();
  // Two pages: the welcome and the one step (setup-asks-only-what-must-be-chosen). Everything else is in Settings.
  const steps = ONBOARDING_STEPS;
  const step = saved;
  const index = steps.indexOf(step);
  const move = useMutation({
    mutationFn: (input: Parameters<typeof act>[0]) => act(input),
    // Every answer goes in the cache, so the popup opened again (Finish setup) starts on the step it was left on.
    onSuccess: next => cache.setQueryData(onboardingKey, next),
    onError: error => toast.error(errorText(error)),
  });
  const go = (next: OnboardingStep) => { setStep(next); scroll.current?.scrollTo({ y: 0, animated: false }); move.mutate({ action: "step", step: next }); };
  // Finish holds the done page up: the server already says setup is over, so the session keeps it (setup-ui.ts).
  const finish = () => { setupSession.set({ done: true }); move.mutate({ action: "finish" }, { onError: () => setupSession.set({ done: false }) }); };
  const ui = useSetupSession();
  // Close only puts the popup away: say where it went, once, in words (the a11y hint says the same).
  const closeUi = () => {
    // Close is the host's (setup-never-shows-twice): put away on every device, not only this one.
    // A finished setup reopened by Set up again goes back to finished: nothing to come back to, so no Finish setup line.
    if (view.reopened) {
      cache.setQueryData<OnboardingView>(onboardingKey, v => v && { ...v, show: false, reopened: false });
      move.mutate({ action: "close" });
      return;
    }
    closeSetup(); cache.setQueryData<OnboardingView>(onboardingKey, v => v && { ...v, closed: true }); move.mutate({ action: "close" });
    toast.show("Setup stays where you left it. Finish setup on Home opens it again."); };
  const closeDone = () => { setupSession.set({ done: false }); deps.openHome?.(); };
  const skip = () => move.mutate({ action: "skip" }, { onSuccess: () => toast.show("Setup skipped. Set it up any time from Follow-up settings, General.") });
  const last = index === steps.length - 1;
  const failing = step === "setup" && checks.data ? checksSummary(checks.data.checks).state === "fail" : false;

  const body = step === "intro" ? null : <SetupStep theme={theme} compact={compact} checks={checks} deps={deps} held={view.holdsAutoSends} />;
  const lead: Record<OnboardingStep, string> = {
    intro: "It follows your agents' pull requests until the work is done, sends what needs fixing back to them as repairs, and asks you only for decisions.",
    setup: "Good defaults are on. Each switch saves as you go, and Settings has the same ones.",
  };

  const gh0 = checks.data?.checks.find(row => row.id === "gh");
  const followed = follow.data?.workspaces.filter(w => w.enable_tracking && !w.optedOut).length ?? 0;
  const facts: DoneFact[] = [
    { icon: "Radar", tone: "success", line: followed ? `Following ${followed} workspace${followed === 1 ? "" : "s"}` : "Following the next workspace you create" },
    { icon: "Send", line: follow.data?.enable_auto_sends_default ? "Repairs go to the agent on their own, once it's idle" : "Repairs wait for your click" },
    { icon: "GitPullRequest", tone: gh0?.state === "ok" ? "success" : "muted", line: gh0?.state === "ok" ? "GitHub connected: Follow-up follows your PRs" : "GitHub not connected: Follow-up works without it" },
  ];
  const whatsNewLink = deps.whatsNew && <FooterLink theme={theme} compact={compact} icon="Gift" title={compact ? "What's new" : `What's new in ${deps.whatsNew.version}`} onPress={deps.whatsNew.open} />;
  if (ui.done) return <SetupShell theme={theme} compact={compact} open page={{ kind: "cover" }} onClose={closeDone} scrollRef={scroll}
    footer={<>{whatsNewLink}<View style={{ flex: 1 }} /><Button theme={theme} compact={compact} grow={compact} kind="primary" title={compact ? "Done" : "Go to Home"} onPress={closeDone} /></>}>
    <StepFade key="done" style={{}}><DoneBody theme={theme} compact={compact} facts={facts} following={followed > 0} /></StepFade>
  </SetupShell>;
  if (step === "intro") return <SetupShell theme={theme} compact={compact} open page={{ kind: "cover" }} onClose={closeUi} scrollRef={scroll}
    footer={<>{whatsNewLink}<View style={{ flex: 1 }} /><Button theme={theme} compact={compact} grow={compact} kind="primary" title={SETUP_TITLE} accessibilityHint="About a minute. Nothing is sent on its own until you finish." onPress={() => go(steps[1])} /></>}>
    <StepFade key="intro" style={{}}><WelcomeBody theme={theme} compact={compact} name={deps.name ?? "Follow-up"} /></StepFade>
  </SetupShell>;
  return <SetupShell theme={theme} compact={compact} open page={{ kind: "step", index, count: steps.length }} onClose={closeUi} scrollRef={scroll}
    footer={<>
      {!compact && <FooterLink theme={theme} compact={compact} title="Skip setup" hint="Leaves setup. Every setting keeps its current value." onPress={skip} />}
      {compact && <IconButton theme={theme} compact icon="ChevronLeft" label="Back" onPress={() => go(steps[index - 1])} />}
      <View style={{ flex: compact ? 0 : 1 }} />
      {!compact && <Button theme={theme} kind="ghost" icon="ChevronLeft" title="Back" onPress={() => go(steps[index - 1])} />}
      <Button theme={theme} compact={compact} grow={compact} kind="primary" icon={last ? "Check" : undefined}
        title={last ? "Finish" : failing ? "Continue anyway" : "Continue"} loading={last && move.isPending}
        onPress={() => last ? finish() : go(steps[index + 1])} />
    </>}>
    <StepFade key={step} style={{ gap: compact ? 14 : 16 }}>
      <View style={{ gap: 6 }}>
        <Text accessibilityRole="header" style={{ color: c.foreground, fontSize: 20, lineHeight: 26, fontWeight: "600" }}>{TITLES[step]}</Text>
        <Text style={[t.body, { color: c.foregroundMuted }]}>{lead[step]}</Text>
      </View>
      {body}
    </StepFade>
  </SetupShell>;
}

/** Step change: a short fade and rise; reduced motion gets the content at once. */
function StepFade({ children, style }: { children: ReactNode; style: ViewStyle | ViewStyle[] }) {
  const reduced = useReducedMotion();
  const v = useRef(new Animated.Value(reduced ? 1 : 0)).current;
  // Follows `reduced`: if the setting arrives (or changes) mid-fade, the content snaps into place.
  useEffect(() => {
    if (reduced) { v.setValue(1); return; }
    const animation = Animated.timing(v, { toValue: 1, duration: 180, easing: Easing.out(Easing.cubic), useNativeDriver: Platform.OS !== "web" });
    animation.start();
    return () => animation.stop();
  }, [reduced]);
  return <Animated.View style={[style as ViewStyle, { opacity: v, transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) }] }]}>{children}</Animated.View>;
}

function useFollowSettings() {
  const read = useRpc(followSettingsRpc);
  return useQuery({ queryKey: followKey, queryFn: () => read({}) });
}
function useChecks() {
  const read = useRpc(onboardingChecksRpc);
  const pendingSince = useRef(0);
  // While Paseo is still loading a provider, ask again every few seconds (fresh), at most a minute; never otherwise.
  return useQuery({ queryKey: checksKey, queryFn: () => read(pendingSince.current ? { fresh: true } : {}), staleTime: 60_000, refetchOnWindowFocus: false, retry: false,
    refetchInterval: q => {
      const pending = !!(q.state.data as Checks | undefined)?.checks.some(row => row.state === "pending" && row.id.startsWith("provider-"));
      if (!pending) { pendingSince.current = 0; return false; }
      pendingSince.current ||= Date.now();
      return Date.now() - pendingSince.current < 60_000 ? 3000 : false;
    } });
}

const Panel = ({ c, children }: { c: Colors; children: ReactNode }) =>
  <View style={{ ...raised(c), borderRadius: 10, backgroundColor: c.surface1, overflow: "hidden" }}>{children}</View>;

// ---------- 1. what it is ----------

// ---------- 2. checks ----------

function ChecksStep({ theme, compact, checks, deps }: { theme: Theme; compact: boolean; checks: ReturnType<typeof useChecks>; deps: SetupDeps }) {
  const c = theme.colors; const t = text(c);
  const read = useRpc(onboardingChecksRpc); const cache = useQueryClient();
  const again = useMutation({ mutationFn: () => read({ fresh: true }), onSuccess: data => cache.setQueryData(checksKey, data) });
  const busy = checks.isPending || again.isPending;
  const rows = checks.data?.checks ?? null;
  const summary = rows ? checksSummary(rows) : null;
  return <View style={{ gap: 10 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Text style={[t.meta, { flex: 1 }]}>{busy ? "Checking…" : summary?.line ?? ""}</Text>
      <Button theme={theme} compact={compact} kind="secondary" icon="RefreshCw" title="Check again" loading={again.isPending} disabled={busy} onPress={() => again.mutate()} />
    </View>
    {(checks.error || again.error) && <Text accessibilityRole="alert" style={[t.meta, { color: c.statusDanger }]}>{errorText(checks.error ?? again.error)}</Text>}
    <Panel c={c}>
      {rows ? rows.map((row, i) => <CheckRow key={row.id} theme={theme} compact={compact} row={row} first={i === 0} checking={again.isPending} deps={deps} />)
        : ["GitHub", "Claude", "Codex", "Agent tools"].map((label, i) => <CheckRow key={label} theme={theme} compact={compact} first={i === 0} checking deps={deps} row={{ id: label, label, state: "pending", detail: "Checking…", fix: null }} />)}
    </Panel>
    {summary?.state === "fail" && <Text style={t.meta}>You can continue anyway. Following and Needs you work without what's missing; each row says what it affects.</Text>}
  </View>;
}

const GLYPH: Record<Check["state"], string> = { ok: "CircleCheck", warn: "CircleAlert", fail: "CircleX", pending: "CircleDashed", off: "CircleMinus" };
function CheckRow({ theme, compact, row, first, checking, deps }: { theme: Theme; compact: boolean; row: Check; first: boolean; checking: boolean; deps: SetupDeps }) {
  const c = theme.colors; const t = text(c); const toast = useToast();
  // The row that blocks everything (no provider at all) opens with its fix; optional and note rows fold theirs.
  const [open, setOpen] = useState(row.id === "providers");
  const folds = row.state === "warn" || row.state === "off";
  const color = row.state === "ok" ? c.statusSuccess : row.state === "warn" ? c.statusWarning : row.state === "fail" ? c.statusDanger : c.foregroundMuted;
  return <View accessibilityLabel={`${row.label}: ${row.detail}`} style={{ flexDirection: "row", gap: 10, paddingHorizontal: compact ? 14 : 16, paddingVertical: 12, borderTopWidth: first ? 0 : 1, borderTopColor: c.border }}>
    <View style={{ paddingTop: 1 }}>{checking ? <Spinner color={c.foregroundMuted} size={16} /> : <Icon name={GLYPH[row.state]} size={16} color={color} />}</View>
    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <Text style={t.label}>{row.label}</Text>
      <Text style={t.meta}>{row.detail}</Text>
      {row.fix && folds && !open && <Pressable accessibilityRole="button" accessibilityState={{ expanded: false }} onPress={() => setOpen(true)} style={{ minHeight: compact ? 44 : 28, justifyContent: "center", alignSelf: "flex-start" }}>
        <Text style={[t.meta, { color: c.foreground, textDecorationLine: "underline" }]}>{row.state === "off" ? "How to turn it on" : "How to fix"}</Text>
      </Pressable>}
      {row.fix && (!folds || open) && <View style={{ gap: 6, marginTop: 4 }}>
        <Text style={[t.meta, { color: c.foreground }]}>{row.fix.text}</Text>
        {row.fix.url && <Button theme={theme} compact={compact} kind="ghost" icon="ExternalLink" title="Get the GitHub CLI" accessibilityLabel={`Get the GitHub CLI at ${row.fix.url}`} onPress={() => { void openLink(row.fix!.url!).catch(() => toast.error("Couldn't open the link here")); }} />}
        {row.fix.command && <View style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start", maxWidth: "100%", paddingLeft: 10, borderRadius: 6, backgroundColor: c.surface2 }}>
          <Text selectable numberOfLines={1} style={{ flexShrink: 1, color: c.foreground, fontSize: 12, lineHeight: 17, fontFamily: Platform.OS === "ios" ? "Menlo" : "ui-monospace, SFMono-Regular, Menlo, monospace" }}>{row.fix.command}</Text>
          <IconButton theme={theme} compact={compact} icon="Copy" label={`Copy ${row.fix.command}`} onPress={() => { void copyText(row.fix!.command!).then(() => toast.show("Copied", { variant: "success" }), () => toast.error("Couldn't copy here")); }} />
        </View>}
        {row.fix.settings && <Button theme={theme} compact={compact} kind="ghost" icon="Settings" title="Open Settings → Agents" onPress={() => deps.openSettings(row.fix!.settings!)} />}
      </View>}
    </View>
  </View>;
}

// ---------- 3. what it does on its own ----------

function SwitchRow({ theme, compact, label, hint, value, onChange, disabled, first, children }: { theme: Theme; compact: boolean; label: string; hint: string; value: boolean | null; onChange: (v: boolean) => void; disabled?: boolean; first?: boolean; children?: ReactNode }) {
  const c = theme.colors; const t = text(c);
  const on = !!value;
  return <View style={{ borderTopWidth: first ? 0 : 1, borderTopColor: c.border }}>
    <Pressable accessibilityRole="switch" accessibilityState={{ checked: on, disabled: disabled || value === null }} aria-checked={on} accessibilityLabel={label} accessibilityHint={hint}
      disabled={disabled || value === null} onPress={() => onChange(!on)}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: compact ? 14 : 16, paddingVertical: 12, minHeight: compact ? 56 : 48, backgroundColor: pressed ? c.surface2 : "transparent" })}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={t.label}>{label}</Text>
        <Text style={t.meta}>{hint}</Text>
      </View>
      <View style={{ width: 36, height: 22, borderRadius: 11, padding: 2, backgroundColor: on ? c.accent : c.surface2, borderWidth: on ? 0 : 1, borderColor: c.border, justifyContent: "center", opacity: value === null ? 0.4 : 1 }}>
        <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: on ? c.accentForeground : c.foregroundMuted, alignSelf: on ? "flex-end" : "flex-start" }} />
      </View>
    </Pressable>
    {children}
  </View>;
}

/** A group's quiet heading inside the step: what its switches touch. */
function GroupTitle({ c, title, line }: { c: Colors; title: string; line?: string }) {
  const t = text(c);
  return <View style={{ gap: 2, paddingHorizontal: 2 }}>
    <Text accessibilityRole="header" style={[t.label, { color: c.foreground }]}>{title}</Text>
    {line && <Text style={t.meta}>{line}</Text>}
  </View>;
}

/**
 * A line of text with one Settings link in it: "… in Settings → Following." One text run with the link nested inline,
 * so a narrow screen wraps it like any sentence: no link dropped onto its own line, no gap under the words before it.
 */
function SettingsLink({ theme, before, label, after = ".", category, deps }: { theme: Theme; compact: boolean; before: string; label: string; after?: string; category: string; deps: SetupDeps }) {
  const c = theme.colors; const t = text(c);
  return <Text style={t.meta}>
    {before}
    <Text accessibilityRole="link" accessibilityLabel={`Open Follow-up settings, ${label.replace("Settings → ", "")}`} onPress={() => deps.openSettings(category)} style={{ color: c.foreground, textDecorationLine: "underline" }}>{label}</Text>
    {after}
  </Text>;
}

/**
 * The one step (setup-asks-only-what-must-be-chosen): what Follow-up needs (the checks), then the choices that change
 * the developer's chats, then the ones that spend their model usage, each with its cost in plain words. Every switch
 * writes what Settings writes (CHOICE_WRITES). The rest is a line that says where it is.
 */
function SetupStep({ theme, compact, checks, deps, held }: { theme: Theme; compact: boolean; checks: ReturnType<typeof useChecks>; deps: SetupDeps; held: boolean }) {
  const c = theme.colors; const t = text(c);
  const follow = useFollowSettings(); const write = useRpc(setFollowSettingsRpc); const cache = useQueryClient(); const toast = useToast();
  const display = useSettings(displayPreferences);
  const change = useMutation({
    mutationFn: async (inputs: Parameters<typeof write>[0][]) => { let last = null; for (const input of inputs) last = await write(input); return last; },
    onSuccess: value => { if (value) cache.setQueryData(followKey, value); void cache.invalidateQueries({ queryKey: ["follow-up", "project-settings"] }); },
    onError: error => toast.error(errorText(error)),
  });
  const data = follow.data;
  const list = data?.workspaces ?? [];
  const followed = list.filter(w => w.enable_tracking && !w.optedOut).length;
  const values = display.status === "ready" ? display.values : null;
  const saveDisplay = (patch: Partial<typeof displayPreferences.schema._output>) => {
    if (display.status !== "ready") return;
    void display.save({ ...display.values, ...patch }, display.revision).catch(e => toast.error(errorText(e)));
  };
  const flag = (key: "enable_chat_cards" | "enable_composer_pill" | "enable_brief_nudge" | "enable_trust_bypass") => values ? values[key] !== false : null;
  return <View style={{ gap: compact ? 14 : 18 }}>
    <View style={{ gap: 8 }}>
      <GroupTitle c={c} title="What Follow-up needs" />
      <ChecksStep theme={theme} compact={compact} checks={checks} deps={deps} />
    </View>
    <View style={{ gap: 8 }}>
      <GroupTitle c={c} title="In your chats" line="What Follow-up adds to your agents' chats. Off takes it away completely." />
      <Panel c={c}>
        <SwitchRow first theme={theme} compact={compact} label="Cards in chats" value={flag("enable_chat_cards")}
          hint="A card at the end of a turn saying what the agent needs, and cards for repairs and answers. Off: Paseo's own rows."
          onChange={v => saveDisplay({ enable_chat_cards: v })} />
        <SwitchRow theme={theme} compact={compact} label="Composer pill" value={flag("enable_composer_pill")}
          hint="One pill above the message box, only while that agent or its workspace needs you."
          onChange={v => saveDisplay({ enable_composer_pill: v })} />
        <SwitchRow theme={theme} compact={compact} label="Ask agents to state what they need" value={flag("enable_brief_nudge")}
          hint={BRIEF_NUDGE_HINT}
          onChange={v => saveDisplay({ enable_brief_nudge: v })} />
        <SwitchRow theme={theme} compact={compact} label="Trust bypass agents" value={flag("enable_trust_bypass")}
          hint="An agent you started in bypass or full access sometimes still stops on a tool prompt. Follow-up approves those and logs each one."
          onChange={v => saveDisplay({ enable_trust_bypass: v })} />
      </Panel>
    </View>
    <View style={{ gap: 8 }}>
      <GroupTitle c={c} title="On its own, with your model usage" line="These start turns or model calls without a click. Each says what it costs." />
      {follow.error && <Text accessibilityRole="alert" style={[t.meta, { color: c.statusDanger }]}>{errorText(follow.error)}</Text>}
      <Panel c={c}>
        <SwitchRow first theme={theme} compact={compact} label="Follow every workspace" value={data?.enable_follow_every ?? null} disabled={change.isPending}
          hint={list.length ? `New and existing workspaces: ${followed} followed now. Reading PRs costs no model usage.` : "Every workspace, from the first one you create. Reading PRs costs no model usage."}
          onChange={v => change.mutate([{ enable_follow_every: v }])} />
        <SwitchRow theme={theme} compact={compact} label="Auto-send repairs" value={data?.enable_auto_sends_default ?? null} disabled={change.isPending}
          hint={`Review threads and failed checks that appear from now on go to the workspace's agent once it's idle. Each repair is a turn of that agent, a few at a time; what's already failing waits for your Send.${held ? " Nothing goes out until you finish setup." : ""}`}
          onChange={v => change.mutate(autoSendWrites(v, list))} />
      </Panel>
      <Panel c={c}><JobRows theme={theme} compact={compact} order={SETUP_JOBS} preselect brief /></Panel>
    </View>
    <View style={{ gap: 4 }}>
      <SettingsLink theme={theme} compact={compact} deps={deps} before="Which workspaces, shipping and reviewers: " label="Settings → Following" category="following" />
      <SettingsLink theme={theme} compact={compact} deps={deps} before="Models, the Overseer and limits: " label="Settings → Agents" category="agents" />
      <SettingsLink theme={theme} compact={compact} deps={deps} before="Updates install on their own when no agent is busy: " label="Settings → General" category="general" />
      <SettingsLink theme={theme} compact={compact} deps={deps} before="Where Follow-up shows and its keys: " label="Settings → Chats & display" category="display" />
    </View>
  </View>;
}

// ---------- existing installs ----------

/** The one quiet line an existing install sees on Home, for a day at most. */
export function SetupOffer({ theme, compact, view }: { theme: Theme; compact: boolean; view: OnboardingView | undefined }) {
  const c = theme.colors; const t = text(c);
  const act = useRpc(setOnboardingRpc); const cache = useQueryClient(); const toast = useToast();
  const run = useMutation({ mutationFn: (action: "restart" | "dismiss-offer") => act({ action }), onSuccess: next => cache.setQueryData(onboardingKey, next), onError: e => toast.error(errorText(e)) });
  if (!view?.offer) return null;
  // Phones: one row in the list's gutter. A title and one meta line that never wrap; the row opens setup, the ✕ beside
  // it dismisses. No second row of buttons under the text.
  if (compact) return <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 16, borderRadius: 10, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Open setup" accessibilityHint="A two-minute setup that checks GitHub and shows what Follow-up does on its own" disabled={run.isPending}
      onPress={() => run.mutate("restart")}
      style={state => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 10, minHeight: 56, paddingLeft: 14, paddingRight: 4, paddingVertical: 10, borderTopLeftRadius: 10, borderBottomLeftRadius: 10, backgroundColor: state.pressed ? c.surface2 : "transparent" })}>
      {run.isPending && run.variables === "restart" ? <Spinner color={c.foregroundMuted} size={14} label="Opening setup" /> : <Icon name="ListChecks" size={16} color={c.foregroundMuted} />}
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} style={text(c, true).label}>Two-minute setup</Text>
        <Text numberOfLines={1} style={text(c, true).meta}>Checks GitHub, shows what runs on its own</Text>
      </View>
    </Pressable>
    <IconButton theme={theme} compact icon="X" label="Dismiss the setup offer" onPress={() => run.mutate("dismiss-offer")} />
  </View>;
  return <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: compact ? 6 : 10, marginHorizontal: compact ? 12 : 16, paddingLeft: 12, paddingRight: 4, paddingVertical: 4, borderRadius: 8, backgroundColor: c.surface1 }}>
    <View style={{ flex: compact ? undefined : 1, flexDirection: "row", alignItems: "center", gap: 8, paddingTop: compact ? 8 : 0 }}>
      <Icon name="ListChecks" size={14} color={c.foregroundMuted} />
      <Text style={[t.meta, { flex: 1 }]}>Follow-up has a two-minute setup that checks GitHub and shows what it does on its own.</Text>
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 2, justifyContent: compact ? "flex-end" : undefined }}>
      <Button theme={theme} compact={compact} kind="ghost" title="Open setup" loading={run.isPending && run.variables === "restart"} onPress={() => run.mutate("restart")} />
      <IconButton theme={theme} compact={compact} icon="X" label="Dismiss the setup offer" onPress={() => run.mutate("dismiss-offer")} />
    </View>
  </View>;
}

/** Settings and ⌘K: "Set up Follow-up again" starts the flow from the top and shows it on Home. */
export function useRestartSetup() {
  const act = useRpc(setOnboardingRpc); const cache = useQueryClient();
  return useMemo(() => async () => { const next = await act({ action: "restart" }); cache.setQueryData(onboardingKey, next); return next; }, [act, cache]);
}

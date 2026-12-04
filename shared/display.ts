import { defineSettings, settingsRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { DEFAULT_SORT, isSortMode, SORT_MODES, type SortMode } from "./sort";
import { homeViewSchema, parseHomeView, type HomeView } from "./home-arrange";
import { DEFAULT_SEARCH_SHORTCUT, NEW_SHORTCUTS, SEARCH_SHORTCUTS } from "./search-key";

/** Home's right pane as a share of Home's width: the default and the range set_display and the divider accept. */
/**
 * AI priority (the ranker) on or off. Unset means the install's default (fresh-installs-start-ranker-off): a fresh
 * install starts with it off, since with only GitHub signed in it would run hourly on workdays with little to rank,
 * and an upgrade keeps what it had (on). An unknown install counts as an upgrade (invariant 7).
 */
export const rankerEnabled = (values: { enable_ranker?: boolean } | null | undefined, install: "fresh" | "existing" | null | undefined): boolean =>
  values?.enable_ranker ?? install !== "fresh";

export const HOME_DETAIL_DEFAULT = 0.42;
export const HOME_DETAIL_MIN = 0.2;
export const HOME_DETAIL_MAX = 0.8;
/** Catch up's queue rail on desktop (side-panes-are-resizable): its share of the width. */
export const CATCH_UP_RAIL_DEFAULT = 0.28;
export const CATCH_UP_RAIL_MIN = 0.16;
export const CATCH_UP_RAIL_MAX = 0.5;

/** Where opening a workspace lands (Display `open_workspace_on`): its workspace view's tab, or its main agent's chat. */
export const OPEN_WORKSPACE_ON = ["view", "chat"] as const;
export type OpenWorkspaceOn = typeof OPEN_WORKSPACE_ON[number];
export const DEFAULT_OPEN_WORKSPACE_ON: OpenWorkspaceOn = "view";

/**
 * Where a picked row opens (Display `open_workspace_on`, invariant 135): a row with a workspace opens it on its
 * workspace view's tab (the default) or its agent's chat; Cmd/Ctrl-click opens the other one. A row with no workspace
 * opens its chat.
 */
export function rowOpens(row: { agentId: string | null; workspaceId: string | null }, setting: OpenWorkspaceOn | undefined, modified: boolean): "view" | "chat" | null {
  if (!row.workspaceId) return row.agentId ? "chat" : null;
  const want = setting ?? DEFAULT_OPEN_WORKSPACE_ON;
  const pick = modified ? (want === "view" ? "chat" : "view") : want;
  return pick === "chat" && !row.agentId ? "view" : pick;
}

/** One step of opening a picked row, in order (`rowOpenSteps`). */
export type OpenStep =
  | { kind: "agent"; agentId: string }
  | { kind: "workspace"; workspaceId: string }
  | { kind: "view"; workspaceId: string }
  | { kind: "side"; workspaceId: string };

/**
 * The steps that open a picked row (invariant 135), the one plan every surface runs: the workspace view's tab
 * (`workspace` then `view`), or the agent's chat with Follow-up docked in the side panel beside it (`agent` then
 * `side`; a phone has no side panel, and `dock` false, Display `enable_dock_beside_chat` off, opens the chat alone). 2.6.0-beta.11: the chat opens docked a tab instead of the side panel, or nothing.
 */
export function rowOpenSteps(row: { agentId: string | null; workspaceId: string | null }, setting: OpenWorkspaceOn | undefined, modified: boolean, compact: boolean, dock?: boolean): OpenStep[] {
  const opens = rowOpens(row, setting, modified);
  if (opens === "view" && row.workspaceId) return [{ kind: "workspace", workspaceId: row.workspaceId }, { kind: "view", workspaceId: row.workspaceId }];
  if (opens !== "chat" || !row.agentId) return [];
  const steps: OpenStep[] = [{ kind: "agent", agentId: row.agentId }];
  // Display enable_dock_beside_chat: off opens the chat alone. Unset or unknown docks (invariant 7).
  if (row.workspaceId && !compact && dock !== false) steps.push({ kind: "side", workspaceId: row.workspaceId });
  return steps;
}

export const displayPreferences = defineSettings({
  id: "display",
  scope: "host",
  version: 1,
  // Fields only ever gain defaults, so documents saved by older versions keep parsing unchanged.
  schema: z.object({ enable_header_button: z.boolean().default(true), showSidebar: z.boolean().default(true), enable_composer_pill: z.boolean().default(true),
    // Needs-you inbox (beta). Off means nothing flags and no pill or header item shows.
    enable_inbox: z.boolean().default(true),
    // 1.2.0-beta.1 removed "Show the sidebar item at zero" (enable_inbox_header_when_empty): the one Follow-up
    // item always shows and hides only its badge at zero. zod drops the old key on read, so saved documents parse.
    // D6: a merged or closed PR flags its agent at the lowest priority.
    enable_inbox_pr_closed: z.boolean().default(true),
    // R2: Claude Code root agents that end a turn without needs_you are asked once to state what you need.
    enable_brief_nudge: z.boolean().default(true),
    // 1.4.0-beta.0: the Overseer row on Home and its per-turn digest. Off never archives an existing Overseer.
    enable_overseer: z.boolean().default(true),
    // 1.4.0-beta.0: the ranker behind Home's Priority sort (Linear, Slack, GitHub reviews, the CPO's plan).
    // 2.7: no default here. Unset reads off on a fresh install and on for an upgrade (`rankerEnabled`); a value the
    // developer or an agent saved always wins.
    enable_ranker: z.boolean().optional(),
    // Trust bypass agents: a plain tool permission from an agent whose current mode is bypassPermissions (Claude) or
    // full-access (Codex) is approved automatically. Off restores the prompt.
    enable_trust_bypass: z.boolean().default(true),
    // 2.1: Home's order (the sidebar view's too until 2.6, which gave it sidebar_sort), on the host so it follows the developer across
    // devices and set_display covers it. Absent until first chosen: the first client to load writes the order it kept
    // per device before (client/home-view.ts), then everyone reads it from here.
    home_sort: z.enum(SORT_MODES).optional(),
    // 2.6: the sidebar view's own order, so the sidebar can read Recent while Home reads Priority. Absent until the
    // first client reads it: that read copies home_sort into it once (`homeSortSync`), so nothing changes until the
    // developer changes one. Each surface's sort control writes only its own key.
    sidebar_sort: z.enum(SORT_MODES).optional(),
    // 2.6: one-time notices closed with Got it, once per host (Home's notice slot, shared/outside-run.ts runNotice):
    // notice key → when. set_display merges it, so an agent's Got it keeps the others.
    notices_seen: z.record(z.string().min(1).max(60), z.string().max(40)).optional(),
    // 2.5: how Home and the sidebar view arrange their rows (shared/home-arrange.ts): Grouping, Title, Show, the Project
    // and Labels filters and Show background, the choices of Paseo's own sidebar menu. One value for both lists.
    home_view: homeViewSchema.optional(),
    // 2.1: the share of Home's width the right pane (the brief or the selected item) takes, set by dragging the divider
    // (client/split.tsx). A fraction, so it carries across window sizes; absent means HOME_DETAIL_DEFAULT.
    home_detail_fraction: z.number().min(HOME_DETAIL_MIN).max(HOME_DETAIL_MAX).optional(),
    // 2.2: the share of Catch up's width its queue rail takes on desktop (client/catch-up.tsx, client/split.tsx).
    // Absent means CATCH_UP_RAIL_DEFAULT.
    catch_up_rail_fraction: z.number().min(CATCH_UP_RAIL_MIN).max(CATCH_UP_RAIL_MAX).optional(),
    // 2.1: the key that opens Home with the cursor in its search from anywhere in Paseo (shared/search-key.ts).
    // Absent means DEFAULT_SEARCH_SHORTCUT (⌘⇧K or Ctrl+Shift+K); "none" turns it off.
    // The retired preset must not invalidate the entire saved Display document.
    search_shortcut: z.preprocess(value => value === "mod-slash" ? DEFAULT_SEARCH_SHORTCUT : value, z.enum(SEARCH_SHORTCUTS).optional()),
    /** New from anywhere (docs/dispatch.md); absent: ⌘⇧N in Paseo's desktop app, ⌘⇧O in a browser tab. */
    new_shortcut: z.enum(NEW_SHORTCUTS).optional(),
    // 2.4: the sidebar's New row (client/new-entry.tsx). Off removes the row; New stays on Home, in ⌘K and on its key
    // (new-row-is-optional). Settings → New work and setup's tour show it; set_display sets it.
    enable_new_sidebar_row: z.boolean().default(true),
    // 2.x (invariant 135): what opening a workspace from Follow-up's sidebar list (and Home's Open) shows: its
    // workspace view as a tab in the main area ("view", the default when absent) or its main agent's chat ("chat").
    open_workspace_on: z.enum(OPEN_WORKSPACE_ON).optional(),
    // 2.6 (settings-turn-features-off): every chat Follow-up opens (a row, Home's Enter, Open chat) docks Follow-up in
    // the side panel beside it; off opens the chat alone.
    enable_dock_beside_chat: z.boolean().default(true),
    // 2.6: agents show their work as cards in the workspace view (show_card). Off: no agent is offered show_card or told
    // about it, and no card is drawn; the cards stay saved and come back when it's on.
    enable_cards: z.boolean().default(true),
    // 2.6: a question the developer asks in an agent's chat lands in Your questions (note_question). Off: no agent is
    // offered note_question or told about it. Asking from the panel, Home or /ask still works.
    enable_chat_questions: z.boolean().default(true),
    // 2.7 (off-means-fully-off): the Summary, one sentence under each workspace's title written by a small model. Off:
    // no Summary job runs (on open, ahead of time or on Rewrite), none is drawn and none reaches an agent or a job.
    enable_summaries: z.boolean().default(true),
    // 2.7 (off-means-fully-off): Follow-up's cards in agents' chats: the card at the end of a turn saying what the agent
    // needs, and the cards for repairs, answers, Done, created agents and Follow-up's tool rows. Off: the worker appends
    // no card to any chat and the client draws Paseo's own rows; Needs you, Home and the pill still show everything.
    enable_chat_cards: z.boolean().default(true),
    // 2.7 beta (invariant 220, new-view-is-opt-in): the workspace view as an index and a reader (client/view-r.tsx).
    // Off, the default: the view users have today, unchanged. Unset or unreadable reads as off (the default).
    enable_new_workspace_view: z.boolean().default(false),
    // Follow-up's own language (invariant 199, shared/i18n.ts): "app" (Same as Paseo, also what unset means) or a
    // language Follow-up ships. Any string parses, so a language a later version stops shipping never invalidates the
    // document; it reads as English key by key. set_display accepts only shipped ones (isLanguageChoice).
    language: z.string().min(1).max(35).optional() }),
});

/** Every Display key, set or not: what set_display accepts. */
export const DISPLAY_KEYS = Object.keys(displayPreferences.schema.shape);

export const displayRpc = settingsRpc(displayPreferences.id);

/** "3 prompts approved today · latest Bash: cd repo && git status". Nothing until the first approval. */
export function trustCountText(stats: { today: number; recent: { summary: string }[] } | undefined): string | null {
  if (!stats) return null;
  // On but unused reads differently from loading or failed (both blank).
  if (!stats.today && !stats.recent.length) return "None approved yet";
  const count = stats.today ? `${stats.today} ${stats.today === 1 ? "prompt" : "prompts"} approved today` : "None approved today";
  const last = stats.recent[0]?.summary;
  return `${count}${last ? ` · latest ${last}` : ""}`;
}

/** Anything that calls plugin RPCs (the client context; a fake in tests). */
export type DisplayClient = { rpc: (contract: never, input: never) => Promise<unknown> };

/**
 * Merges `patch` into the Display document, re-reading once when another write got there first. Every client write
 * of a Display field goes through here (Home's order, Home's pane width), so one never drops another's field.
 * True when it saved.
 */
export async function writeDisplay(client: DisplayClient, patch: Record<string, unknown> | ((values: Record<string, unknown>) => Record<string, unknown>)): Promise<boolean> {
  const call = (contract: unknown, input: unknown) => client.rpc(contract as never, input as never);
  for (let attempt = 0; attempt < 2; attempt++) {
    const doc = await call(displayRpc.read, {}) as { status: string; revision: string; values: unknown };
    if (doc.status !== "ready") return false;
    const values = (doc.values ?? {}) as Record<string, unknown>;
    const out = await call(displayRpc.write, { revision: doc.revision, values: { ...values, ...(typeof patch === "function" ? patch(values) : patch) } }) as { status: string };
    if (out.status !== "conflict") return out.status === "saved";
  }
  return false;
}
/** Each surface's saved order: Home's `home_sort`, the sidebar view's `sidebar_sort` (until set, Home's). */
export function surfaceSorts(values: { home_sort?: unknown; sidebar_sort?: unknown }): { home: SortMode | null; sidebar: SortMode | null } {
  const home = isSortMode(values.home_sort) ? values.home_sort : null;
  return { home, sidebar: isSortMode(values.sidebar_sort) ? values.sidebar_sort : home };
}

/**
 * The patch that saves one surface's order and leaves the other's where the developer sees it: the other key is
 * written too when it isn't stored yet (with what that surface shows now), so a change on Home never moves a sidebar
 * still reading Home's order, and the other way round.
 */
export function sortPatch(surface: "home" | "sidebar", next: SortMode, shown: { home: SortMode; sidebar: SortMode }) {
  return (values: Record<string, unknown>): Record<string, unknown> => surface === "home"
    ? { home_sort: next, ...(isSortMode(values.sidebar_sort) ? {} : { sidebar_sort: shown.sidebar }) }
    : { sidebar_sort: next, ...(isSortMode(values.home_sort) ? {} : { home_sort: shown.home }) };
}

type SortSlot = { current: () => SortMode; adopt: (sort: SortMode) => void };
/**
 * Home's and the sidebar view's orders against the Display settings `home_sort` and `sidebar_sort`. `read` takes the
 * host's orders (true when it changed this device's); with no `home_sort` stored yet, this device's old per-device
 * choice becomes everyone's, once; with `home_sort` and no `sidebar_sort`, the sidebar's is seeded from Home's, once
 * (2.6: nothing changes until the developer changes one). `write` saves Home's order, `writeSidebar` the sidebar's,
 * each re-reading once when another write got there first.
 */
export function homeSortSync(client: DisplayClient, current: () => SortMode, adopt: (sort: SortMode) => void, view?: { current: () => HomeView; adopt: (v: HomeView) => void }, sidebar?: SortSlot) {
  const call = (contract: unknown, input: unknown) => client.rpc(contract as never, input as never);
  const shown = () => ({ home: current(), sidebar: sidebar?.current() ?? current() });
  const write = async (next: SortMode) => { await writeDisplay(client, sortPatch("home", next, shown())); };
  const writeSidebar = async (next: SortMode) => { await writeDisplay(client, sortPatch("sidebar", next, shown())); };
  /** Applies a Display document (read, or pushed by follow.display-feed): true when this device's orders or view changed. */
  const apply = async (doc: { status: string; values?: unknown }): Promise<boolean> => {
    if (doc.status !== "ready") return false;
    const values = doc.values as { home_sort?: unknown; sidebar_sort?: unknown; home_view?: unknown };
    let stored = values.home_sort, storedSidebar = values.sidebar_sort;
    let storedView = values.home_view === undefined ? undefined : parseHomeView(values.home_view);
    // "By project" was a sort until 2.5; it is Grouping › Project now, with Priority inside each project.
    const legacy = legacyProjectSort(values);
    if (legacy) { stored = legacy.home_sort; storedSidebar = legacy.sidebar_sort ?? storedSidebar; storedView = legacy.home_view; await writeDisplay(client, legacy); }
    let changed = false;
    if (view && storedView && JSON.stringify(storedView) !== JSON.stringify(view.current())) { view.adopt(storedView); changed = true; }
    if (!isSortMode(stored)) {
      if (current() !== DEFAULT_SORT) await writeDisplay(client, { home_sort: current(), sidebar_sort: current() });
      return changed;
    }
    // 2.6's one-time seed: the sidebar keeps reading what it read before, now as its own setting.
    if (!isSortMode(storedSidebar)) { storedSidebar = stored; await writeDisplay(client, values => isSortMode(values.sidebar_sort) ? {} : { sidebar_sort: isSortMode(values.home_sort) ? values.home_sort : stored }); }
    changed = changed || stored !== current();
    adopt(stored);
    if (sidebar && isSortMode(storedSidebar)) { changed = changed || storedSidebar !== sidebar.current(); sidebar.adopt(storedSidebar); }
    return changed;
  };
  const read = async (): Promise<boolean> => apply(await call(displayRpc.read, {}) as { status: string; values: unknown });
  return { read, write, writeSidebar, apply };
}

/** A saved `home_sort: "project"` (before 2.5) as the patch that replaces it: Grouping › Project, Priority inside. */
export function legacyProjectSort(values: { home_sort?: unknown; sidebar_sort?: unknown; home_view?: unknown }): { home_sort: SortMode; sidebar_sort?: SortMode; home_view: HomeView } | null {
  if (values.home_sort !== "project") return null;
  return { home_sort: DEFAULT_SORT, ...(values.sidebar_sort === "project" ? { sidebar_sort: DEFAULT_SORT } : {}), home_view: { ...parseHomeView(values.home_view), grouping: "project" } };
}

/**
 * "Ask agents to state what they need" (enable_brief_nudge), the one copy Settings and setup show. What it costs, as
 * a turn end works since #495: a turn that made its turn-end calls gets nothing; one that skipped needs_you is asked
 * once. Claude Code continues that turn (a reminder, never an error row), Codex's Stop hook asks before it stops, and
 * other providers get one queued message after a turn the developer started (server/turn-end.ts).
 */
export const BRIEF_NUDGE_HINT = "An agent that ends a turn without saying what you need is asked once to state it: one short extra turn, only when it skipped that. Claude Code and Codex are asked as the turn ends; other providers get one message after a turn you started.";

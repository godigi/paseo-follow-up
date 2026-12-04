import * as sdk from "@getpaseo/plugin/client";
import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { useCallback, useMemo, useState, useSyncExternalStore, type ComponentType } from "react";
import { Platform, View } from "react-native";
import { displayValues } from "./display";
import { rowOpenSteps } from "../shared/display";
import { dockBesideChat, runOpenSteps } from "./open-steps";
import { Text } from "./text";
import { UndoBar, useInbox, useSidebarViewMounted } from "./inbox";
import { livePeekQuestion, useRowChipActions, type ChipRow } from "./row-chips";
import { PeekHost } from "./turn-view";
import { HomeList, OVERSEER_KEY, type OverseerRowState } from "./home-list";
import { sidebarSelected, withAlpha } from "./theme";
import { DisplayMenu, FilterAgainLine, FilterField, filterKey, FilterLine, LayoutNotice, OVERSEER_FIRST, StatusBadges, useListFilter } from "./home-chrome";
import { searchFooter } from "../shared/search";
import { homeViewFiltered } from "../shared/home-arrange";
import type { HomeGroupId } from "../shared/home";
import { useArranged, useHomeCounts, useHomeModel, type HomeSources } from "./home-data";
import { useRowMenu } from "./row-actions";
import { RenameHost } from "./rename";
import { resortHome, type Workstream } from "../shared/home";
import { listOverseerRow, overseerRowTarget } from "../shared/overseer";
import type { SearchKey } from "./search-key";

/**
 * Phase 2: Home's list as Paseo's sidebar (the same HomeList component Home uses). `addSidebarView` and the ref queries exist on Paseo main
 * (merged 2026-11-07) but not in 0.15.2 or the published SDK, so they are typed here and used only
 * when the host provides them. On older hosts nothing is registered and nothing else changes.
 */
type Ref = { readonly kind: string; readonly hostId: string; readonly id: string; readonly key: string };
export type SidebarViewProps = Pick<PluginHostProps, "theme" | "layout"> & {
  active: { workspace: Ref | null; agent: Ref | null };
  navigation: { openWorkspace(ref: Ref): void; openAgent(ref: Ref): void; openTerminal(ref: Ref): void; openProject(ref: Ref): void };
  dismiss(): void;
};
type Query<T> = { hosts?: string[]; where?: (item: T) => boolean; orderBy?: unknown };
type RefSdk = {
  useAgents(query?: Query<{ id: string }>): readonly Ref[];
  useWorkspaces(query?: Query<{ pinnedAt: string | null; project: Ref | null }>): readonly Ref[];
  useProjects(query?: { orderBy?: unknown }): readonly Ref[];
  useWorkspace(ref: Ref): { title: string | null; name: string; indicatorLabel?: string; pinnedAt?: string | null } | null;
  useProject(ref: Ref): { displayName: string } | null;
};
type SidebarViewHost = { addSidebarView(contribution: { id: string; title: string; description?: string; Component: ComponentType<SidebarViewProps> }): () => void };

export function sidebarViewHost(client: PluginClientContext): SidebarViewHost | null {
  const candidate = client as unknown as Partial<SidebarViewHost>;
  const hooks = sdk as unknown as Partial<RefSdk>;
  return typeof candidate.addSidebarView === "function" && typeof hooks.useAgents === "function" && typeof hooks.useWorkspaces === "function" ? candidate as SidebarViewHost : null;
}

/**
 * Cmd/Ctrl on the click that picked a row (web): the list hands its pick over as a key only, so the modifiers of the
 * last pointer press are read here, within a moment of it.
 */
let lastPress = { at: 0, modified: false };
if (Platform.OS === "web") (globalThis as { document?: { addEventListener(t: string, f: (e: { metaKey?: boolean; ctrlKey?: boolean }) => void, capture?: boolean): void } }).document
  ?.addEventListener("pointerdown", e => { lastPress = { at: Date.now(), modified: !!(e.metaKey || e.ctrlKey) }; }, true);
const modifiedPick = () => lastPress.modified && Date.now() - lastPress.at < 1_000;

/**
 * `openOverseerHome`: Follow-up Home with the Overseer selected, where Start and Restart live. `openView`: a workspace's
 * view tab. `dockSide`: the workspace view in the side panel, beside a chat (invariant 135).
 */
const noSubscribe = () => () => undefined;
const noLabel = () => null;
export function inboxSidebarView(sources: HomeSources, openOverseerHome: () => void, openView: (workspaceId: string) => void, dockSide: (workspaceId: string) => void, searchKey?: SearchKey) {
  return function NeedsYouSidebar(view: SidebarViewProps) {
    const refs = sdk as unknown as RefSdk;
    useSidebarViewMounted();
    // The search key's label: its first press lands in the filter (the-search-key-tries-the-sidebar-filter-first).
    const keyLabel = useSyncExternalStore(searchKey?.subscribe ?? noSubscribe, searchKey?.label ?? noLabel, searchKey?.label ?? noLabel);
    // The sidebar keeps its own order (`sidebar_sort`): the shared model re-sorted, never rebuilt (resortHome).
    const sidebarSort = useSyncExternalStore(sources.extras.subscribe, sources.extras.sidebarSort, sources.extras.sidebarSort);
    const home = useHomeModel(sources);
    const full = useMemo(() => resortHome(home, sidebarSort), [home, sidebarSort]);
    // Home's pinned Overseer row, the same state (one-row-everywhere); a filter keeps it only when it's about it.
    const overseerStatus = useSyncExternalStore(sources.extras.subscribe, sources.extras.overseer, sources.extras.overseer);
    const overseerInbox = useInbox(sources.inbox, () => sources.inbox.overseer());
    // "Filter workspaces": while it holds a query, Home's search results for it (sidebar-filter-uses-home-search). The
    // Overseer row, when the query is about it, is drawn first and is the first stop of the arrows and Enter.
    const filter = useListFilter(full, sources, q => !!listOverseerRow(overseerStatus, overseerInbox, q));
    const model = full;
    const [filterFocused, setFilterFocused] = useState(false);
    // Display's Pinned (Paseo's own pins), grouping and filters, the same arrangement as Home (shared/home-arrange.ts).
    const { arranged, view: display, facts } = useArranged(sources, model);
    // The status badges: counts as the list shows them, and the one-group filter Home's strip sets.
    const [status, setStatus] = useState<HomeGroupId | null>(null);
    const counts = useHomeCounts(sources, model);
    const rank = useSyncExternalStore(sources.extras.subscribe, sources.extras.rank, sources.extras.rank);
    const agents = refs.useAgents({});
    const workspaces = refs.useWorkspaces({});
    const agentRef = useMemo(() => new Map(agents.map(r => [r.id, r])), [agents]);
    const workspaceRef = useMemo(() => new Map(workspaces.map(r => [r.id, r])), [workspaces]);
    const overseer: OverseerRowState | null = listOverseerRow(overseerStatus, overseerInbox, filter.query);
    const overseerAgent = overseerStatus?.agentId ?? null;
    const touch = view.layout.compact;
    const c = view.theme.colors;
    const activeAgent = view.active.agent?.id ?? null;
    const activeWorkspace = view.active.workspace?.id ?? null;
    const selectedKey = useMemo(() => {
      if (overseer && activeAgent && activeAgent === overseerAgent) return OVERSEER_KEY;
      const all = [...full.byKey.values()];
      return all.find(s => activeAgent && s.agentId === activeAgent)?.key ?? all.find(s => activeWorkspace && s.workspaceId === activeWorkspace)?.key ?? null;
    }, [full, activeAgent, activeWorkspace, overseer, overseerAgent]);
    const onSelect = useCallback((key: string) => {
      if (key === OVERSEER_KEY) {
        // A live Overseer opens its chat like any row; Start and a failed restart need Home's Overseer pane.
        const ref = overseerAgent ? agentRef.get(overseerAgent) : undefined;
        if (overseer && overseerRowTarget(overseer.state) === "chat" && ref) view.navigation.openAgent(ref); else openOverseerHome();
        return;
      }
      const s = full.byKey.get(key);
      // An archived hit (as on Home's search): no live row, so its workspace's Follow-up view.
      if (!s && key.startsWith("ws:")) { const workspace = workspaceRef.get(key.slice(3)); if (workspace) view.navigation.openWorkspace(workspace); openView(key.slice(3)); return; }
      const agent = s?.agentId ? agentRef.get(s.agentId) : undefined;
      const workspace = s?.workspaceId ? workspaceRef.get(s.workspaceId) : undefined;
      if (!s) return;
      const steps = rowOpenSteps({ agentId: agent ? s.agentId : null, workspaceId: s.workspaceId }, displayValues()?.open_workspace_on, modifiedPick(), touch, dockBesideChat());
      if (steps.length) runOpenSteps(steps, { agent: () => agent && view.navigation.openAgent(agent), workspace: () => workspace && view.navigation.openWorkspace(workspace), view: openView, side: dockSide });
      else if (workspace) view.navigation.openWorkspace(workspace);
    }, [full, agentRef, workspaceRef, view.navigation, overseer, overseerAgent, touch]);
    // The row menu, as on Home (rename among it). No omnibox here, so no Ask; Open and Answer go to the chat.
    const openKey = (s: Workstream) => onSelect(s.key);
    const menu = useRowMenu({ sources, openFull: openKey, openQuestion: openKey, overseerOn: false });
    // #397: chips act in place; +N opens the row (its workspace view shows the question).
    const onChip = useRowChipActions(sources.inbox, useCallback((s: ChipRow) => onSelect(s.key), [onSelect]));
    // Read opens the question card as a sheet here: the sidebar is too narrow for a peek beside the row, and a row's own click opens its chat.
    const peekQuestion = useMemo(() => livePeekQuestion(sources.live), []);
    if (!sources.inbox.enabled()) return <View style={{ padding: 12 }}><Text style={{ color: c.foregroundMuted, fontSize: 12 }}>The Needs-you inbox is off. Turn it on in Follow-up's display settings.</Text></View>;
    return <View style={{ flex: 1 }}>
      <PeekHost where="panel" theme={view.theme} compact lines={false} questions={peekQuestion}>
      <HomeList model={model} onChip={onChip} results={filter.results} activeResult={filter.active} onResult={item => onSelect(item.key)} overseerInResults overseerActive={filter.overseerActive}
        // The keyboard cursor in the results: a light tint, lighter than the open chat's fill, on the sidebar's background.
        activeBg={withAlpha(c.foreground, 0.06)} theme={view.theme} dense touch={touch} selectedKey={selectedKey} onSelect={onSelect} menu={menu} overseer={overseer} stackOverseer
        arranged={arranged} view={display} facts={facts} filter={status}
        // Each open loads a chat and moves the main pane, so the keys move the focus and Enter opens.
        keys={{ mode: "focus", onOpen: onSelect }}
        // The open chat's row wears Paseo's own selected-item fill, so it reads like a selected native item.
        selectedBg={sidebarSelected(c)}
        // One control row: the filter takes the width, the sort is an icon. A layout hint may sit below. zIndex keeps the
        // sort menu above the list on web, where every View is its own stacking context.
        top={<View style={{ zIndex: 10, paddingHorizontal: touch ? 12 : 8, paddingVertical: touch ? 8 : 6, borderBottomWidth: 1, borderBottomColor: c.border }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: touch ? 8 : 4 }}><FilterField theme={view.theme} filter={filter} dense={touch} step={sources.extras.filterStep} searchKey={keyLabel} onFocusChange={setFilterFocused} onEnter={key => onSelect(key === OVERSEER_FIRST ? OVERSEER_KEY : key)} />
          <DisplayMenu theme={view.theme} mode={full.sort} onSort={sources.extras.setSidebarSort} view={display} onView={sources.extras.setView} projects={arranged.projects} labels={arranged.labels} rankedAt={full.rankedAt} touch={touch} rank={rank} onRerank={sources.extras.rankNow} /></View>
          <FilterAgainLine theme={view.theme} keyLabel={filterKey(touch, sources.extras.filterStep, keyLabel)} shown={filterFocused} />
          {/* As on Home, a search lists past Display's filters, so their line steps aside while it shows. */}
          {!filter.results && <FilterLine theme={view.theme} view={display} onView={sources.extras.setView} touch={touch} />}
          <LayoutNotice theme={view.theme} query={filter.layoutHint} dense={touch} />
          {/* Home hides its status strip while search results show; so does the sidebar. */}
          {!filter.results && <StatusBadges theme={view.theme} counts={counts} filter={status} onFilter={setStatus} touch={touch} />}
        </View>}
        // A search lists every workspace, archived ones and those Display's filters hide too, so the footer says so.
        footer={filter.results ? <Text style={{ color: c.foregroundMuted, fontSize: touch ? 13 : 11, paddingHorizontal: 8, paddingTop: 10, paddingBottom: 32 }}>{searchFooter(homeViewFiltered(display), touch)}</Text> : undefined} />
      <View style={{ position: "absolute", left: 8, right: 8, bottom: 8 }}><UndoBar store={sources.inbox} theme={view.theme} touch={touch} /></View>
      <RenameHost theme={view.theme} compact={touch} />
      </PeekHost>
    </View>;
  };
}

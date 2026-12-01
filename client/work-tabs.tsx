import { type ReactNode } from "react";
import { View } from "react-native";
import { Pressable, Text } from "./text";
import { CardInTab, text, type Theme } from "./kit";
import { raised } from "./theme";
import { useKept } from "./kept";
import { followUpObligations } from "../shared/follow-up";
import { finishedTask } from "../shared/finished";
import type { Workspace } from "../shared/model";

export type WorkTab = "prs" | "tasks" | "activity";
export const WORK_TABS: readonly WorkTab[] = ["prs", "tasks", "activity"];

/** The tab's label and its count: open PRs, open tasks; Activity has none. */
export function workTabLabels(w: Pick<Workspace, "prs" | "obligations">): Record<WorkTab, { label: string; count: number | null }> {
  const open = w.prs.filter(p => p.snapshot?.state === "OPEN").length;
  const tasks = followUpObligations(w as Workspace).filter(o => !finishedTask(o)).length;
  return { prs: { label: "Pull requests", count: open || null }, tasks: { label: "Tasks", count: tasks || null }, activity: { label: "Activity", count: null } };
}

/** Which tab shows, kept for the app session across workspaces and remounts (client/kept.ts). */
export function useWorkTab(): [WorkTab, (tab: WorkTab) => void] {
  return useKept<WorkTab>("work-tab", "prs");
}

/**
 * Pull requests, Tasks and Activity as one card with three tabs (invariant 196, fixed-regions): one of them draws at a
 * time, in the same place, so the view's work column never grows by three lists and the two hidden ones cost nothing.
 * Each tab's body is its own card drawn in tab mode (`CardInTab`): its controls (search, Timeline/Questions) stay,
 * its title and fold go, since the tab is both.
 */
export function WorkTabs({ workspace: w, theme, compact, tab, onTab, body }: {
  workspace: Workspace; theme: Theme; compact: boolean; tab: WorkTab; onTab: (tab: WorkTab) => void;
  /** The selected tab's body; only that one is built. */ body: (tab: WorkTab) => ReactNode;
}) {
  const c = theme.colors; const t = text(c, compact);
  const labels = workTabLabels(w);
  return <View testID="follow-up-work-tabs" style={[{ marginHorizontal: compact ? 16 : 12, marginTop: 12, borderRadius: 8, overflow: "hidden", backgroundColor: c.surface0 }, raised(c)]}>
    <View accessibilityRole="tablist" style={{ flexDirection: "row", paddingHorizontal: compact ? 6 : 4, paddingRight: tab === "prs" ? (compact ? 52 : 36) : undefined, borderBottomWidth: 1, borderBottomColor: c.border }}>
      {WORK_TABS.map(k => {
        const on = k === tab; const { label, count } = labels[k];
        return <Pressable key={k} accessibilityRole="tab" aria-selected={on} accessibilityState={{ selected: on }} accessibilityLabel={count ? `${label}, ${count} open` : label} onPress={() => onTab(k)}
          style={state => ({ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0, gap: 4, paddingHorizontal: compact ? 8 : 6, minHeight: compact ? 44 : 36, borderBottomWidth: 2, marginBottom: -1,
            borderBottomColor: on ? c.foreground : "transparent", backgroundColor: (state as { hovered?: boolean }).hovered && !on ? c.surface1 : "transparent" })}>
          <Text numberOfLines={1} style={[t.label, { flexShrink: 1, fontSize: 13, color: on ? c.foreground : c.foregroundMuted }]}>{label}</Text>
          {count !== null && <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 16, fontVariant: ["tabular-nums"] }}>{count}</Text>}
        </Pressable>;
      })}
    </View>
    {/* Pull requests' one control (search) sits at the bar's free end instead of taking a row of its own. */}
    <CardInTab.Provider value={tab === "prs" ? "bar" : true}>{body(tab)}</CardInTab.Provider>
  </View>;
}

import { useEffect, useSyncExternalStore, type RefObject } from "react";
import { Platform } from "react-native";
import { TabShowing, watchShown } from "../shared/tab-showing";

/** One per client: the tab instances report here, the side panel reads (`shared/tab-showing.ts`). */
const tabs = new TabShowing();

/** Whether this workspace's Follow-up tab is on screen; false when unknown. */
export function useTabShowing(workspaceId: string): boolean {
  return useSyncExternalStore(l => tabs.subscribe(l), () => tabs.showing(workspaceId), () => false);
}

/** The tab instance: reports whether its root is visible, web only; cleaned up on unmount. */
export function useReportTabShowing(workspaceId: string, root: RefObject<unknown>, enabled: boolean): void {
  useEffect(() => {
    const el = root.current as { isConnected?: boolean; offsetParent?: unknown } | null;
    if (!enabled || Platform.OS !== "web" || !el || typeof el.isConnected !== "boolean") return;
    const report = tabs.report(workspaceId);
    const stop = watchShown(el as { isConnected: boolean; offsetParent: unknown }, report.set);
    return () => { stop(); report.dispose(); };
  }, [workspaceId, root, enabled]);
}

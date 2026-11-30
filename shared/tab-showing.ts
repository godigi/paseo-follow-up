/**
 * Whether a workspace's Follow-up tab is on screen (invariant 135, Q198): the side panel draws one line instead of a
 * second copy while it is. Paseo 0.18.1 gives a panel no visibility signal, so each tab instance reports its own root
 * (`watchShown`, web only) and the side panel reads the answer here. Unknown is not shown: a tab that hasn't measured,
 * a phone and a host without IntersectionObserver all leave the side panel's full view.
 */
export class TabShowing {
  private readonly shown = new Map<string, Map<symbol, boolean>>();
  private readonly listeners = new Set<() => void>();

  showing(workspaceId: string): boolean {
    for (const v of this.shown.get(workspaceId)?.values() ?? []) if (v) return true;
    return false;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** One tab instance: `set` what its root shows, `dispose` on unmount. */
  report(workspaceId: string): { set: (shown: boolean) => void; dispose: () => void } {
    const key = Symbol(workspaceId);
    const change = (fn: (m: Map<symbol, boolean>) => void) => {
      const before = this.showing(workspaceId);
      const m = this.shown.get(workspaceId) ?? new Map<symbol, boolean>();
      fn(m);
      if (m.size) this.shown.set(workspaceId, m); else this.shown.delete(workspaceId);
      if (this.showing(workspaceId) !== before) for (const l of this.listeners) l();
    };
    return { set: shown => change(m => m.set(key, shown)), dispose: () => change(m => m.delete(key)) };
  }
}

type ShownEnv = {
  IntersectionObserver?: new (cb: (entries: readonly { isIntersecting: boolean }[]) => void) => { observe(el: unknown): void; disconnect(): void };
  document?: { visibilityState: string; addEventListener(kind: string, f: () => void): void; removeEventListener(kind: string, f: () => void): void };
};
type ShownElement = { isConnected: boolean; offsetParent: unknown };

/**
 * Watches a tab's root: shown while it intersects the viewport and is laid out (Paseo hides a tab behind another with
 * `display: none`, which has no offsetParent). Returns the cleanup; without IntersectionObserver it reports nothing.
 */
export function watchShown(el: ShownElement, onChange: (shown: boolean) => void, env: ShownEnv = globalThis as ShownEnv): () => void {
  const IO = env.IntersectionObserver; const doc = env.document;
  if (!IO) return () => undefined;
  let intersecting = false;
  const emit = () => onChange(intersecting && el.isConnected && el.offsetParent != null && doc?.visibilityState !== "hidden");
  const io = new IO(entries => { const last = entries[entries.length - 1]; if (last) intersecting = last.isIntersecting; emit(); });
  io.observe(el);
  const onVisibility = () => emit();
  doc?.addEventListener("visibilitychange", onVisibility);
  return () => { io.disconnect(); doc?.removeEventListener("visibilitychange", onVisibility); };
}

// Measures the workspace view's open and update cost (run directly for numbers: npx tsx tests/support/view-cost.ts [root]).
import { createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { testQueryClient } from "./query-client";
import { bundleView, newProbe, type ViewProbe } from "./view-probe";
import { busyWorkspace, withNewQuestion } from "./view-seed";

const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => { update(el: unknown): void; unmount(): void }; act: (f: () => Promise<void> | void) => Promise<void> };
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export async function measure(root: string, tag: string, width: number, place: string) {
  const probe: ViewProbe = newProbe();
  (globalThis as { __viewProbe?: ViewProbe }).__viewProbe = probe;
  const { WorkspaceView } = await bundleView(root, tag);
  const theme = { colors: new Proxy({}, { get: () => "#000" }) };
  const open = new Set<string>(["needs", "prs", "tasks", "activity", "messages", "questions"]);
  const w = busyWorkspace();
  const props = (workspace: unknown) => ({ theme, layout: { compact: false }, workspace, folds: { isOpen: (k: string) => open.has(k), toggle: () => undefined, version: [...open].join("|") }, openSettings: () => undefined, openOverview: () => undefined, resize: null, place });
  const client = testQueryClient({ defaultOptions: { queries: { retry: false } } });
  const el = (workspace: unknown) => createElement(QueryClientProvider, { client }, createElement(WorkspaceView as never, props(workspace) as never));
  let r!: { update(el: unknown): void; unmount(): void };
  const snap = () => ({ texts: probe.texts, views: probe.views, rpcs: Object.values(probe.rpcs).reduce((a, b) => a + b, 0) });
  const diff = (a: ReturnType<typeof snap>) => { const b = snap(); return { texts: b.texts - a.texts, views: b.views - a.views, rpcs: b.rpcs - a.rpcs }; };
  let s = snap();
  await act(() => { r = create(el(w)); });
  const view = probe.layouts.filter(l => l.testID === `follow-up-view-${place}`).at(-1)!;
  await act(() => { view.onLayout({ nativeEvent: { layout: { width, height: 900, x: 0, y: 0 } } }); });
  await act(async () => { await new Promise(res => setTimeout(res, 50)); });
  const opened = diff(s); const rpcNames = { ...probe.rpcs };
  s = snap();
  await act(() => { r.update(el(withNewQuestion(w))); });
  await act(async () => { await new Promise(res => setTimeout(res, 50)); });
  const asked = diff(s);
  const inputs = probe.inputs.filter(i => i.onChangeText);
  const reply = inputs.filter(i => /message|reply/i.test(i.label ?? "")).at(-1) ?? null;
  let typed = null;
  if (reply) { s = snap(); await act(() => { reply.onChangeText!("a"); }); typed = diff(s); }
  await act(() => { r.unmount(); });
  client.clear();
  return { opened, rpcNames, asked, typed, inputs: [...new Set(inputs.map(i => i.label))] };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[2] ?? process.cwd();
  for (const [width, place] of [[1440, "tab"], [1280, "tab"], [440, "panel"]] as const) console.log(width, place, JSON.stringify(await measure(root, `view-cost-${width}`, width, place)));
}

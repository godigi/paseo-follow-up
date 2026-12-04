// Home's list cost with the Needs-you chips (invariant 200, tests/home-cost.test.ts): 20 question rows drawn by the real
// HomeList, before (no chip line) and after (chips, Read, the question host), and what Read's open costs. A Text drawn
// is a unit of render work, an RPC a read. Run directly for the numbers: npx tsx tests/support/home-cost.ts [root].
import { createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { testQueryClient } from "./query-client";
import { bundleClient, newProbe, type ViewProbe } from "./view-probe";
import { workspace, clock } from "../fixtures";
import { questionSchema } from "../../shared/questions";
import { buildHome } from "../../shared/home";
import type { Workspace } from "../../shared/model";

const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => { update(el: unknown): void; unmount(): void }; act: (f: () => Promise<void> | void) => Promise<void> };
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = (m: number) => new Date(clock - m * 60_000).toISOString();
const LONG = "We can ship the fallback three ways. ".repeat(12) + "\n\nThe catalog has 41 locales; 9 have gaps over 5 %. See https://example.com/acme/locales for the coverage table.\n\n" + "Each choice changes what support sees. ".repeat(8);
const ask = (n: number) => questionSchema.parse({ id: "Q1", title: n === 0 ? "Locale fallback for untranslated strings" : `Pick a rollout window for step ${n}`,
  question: n === 0 ? LONG : `Which window should step ${n} run in?`,
  options: (n === 0 ? "ABCDE" : "AB").split("").map((letter, i) => ({ letter, label: `${n === 0 ? "Fall back to the base language, then to English for the rest" : "Tonight"} ${letter}`, consequence: n === 0 ? "Support sees mixed-language pages for a week while translators catch up. ".repeat(2) : "Low traffic." })),
  recommend: "B", askedBy: `agent-${n}`, askedAt: at(30 + n), mode: "stop" });

export function seed(rows = 20): Workspace[] {
  return Array.from({ length: rows }, (_, n) => workspace({ id: `acme-${n}`, title: `acme-${n} storefront`, mainAgentId: `agent-${n}`, questions: [ask(n)], updatedAt: at(n) }));
}

export async function measureHome(root: string, tag: string, layout: "wide" | "touch") {
  const probe: ViewProbe = { ...newProbe(), presses: [] };
  (globalThis as { __viewProbe?: ViewProbe }).__viewProbe = probe;
  const m = await bundleClient(root, tag, `export { HomeList } from "./client/home-list"; export { PeekHost } from "./client/turn-view"; export { livePeekQuestion } from "./client/row-chips";`) as Record<string, (...a: never[]) => unknown>;
  const theme = { colors: new Proxy({}, { get: () => "#000" }) };
  const tracked = seed();
  const model = buildHome({ now: clock, rows: [], tracked, paseo: [] });
  const live = { get: (id: string) => tracked.find(w => w.id === id) };
  const questions = (m.livePeekQuestion as (l: unknown) => unknown)(live);
  const touch = layout === "touch";
  const list = (chips: boolean) => createElement(m.HomeList as never, { model, theme, touch, dense: false, selectedKey: null, onSelect: () => undefined, menu: { build: () => [], pick: () => undefined }, ...(chips ? { onChip: () => undefined } : {}) } as never);
  const client = testQueryClient({ defaultOptions: { queries: { retry: false } } });
  const snap = () => ({ texts: probe.texts, views: probe.views, rpcs: Object.values(probe.rpcs).reduce((a, b) => a + b, 0) });
  const diff = (a: ReturnType<typeof snap>) => { const b = snap(); return { texts: b.texts - a.texts, views: b.views - a.views, rpcs: b.rpcs - a.rpcs }; };
  const draw = async (el: unknown) => { const s = snap(); let r!: { unmount(): void; }; probe.layouts.length = 0; await act(() => { r = create(createElement(QueryClientProvider, { client }, el as never)); }); await act(async () => { await new Promise(res => setTimeout(res, 30)); }); return { r, cost: diff(s) }; };
  const before = await draw(list(false)); await act(() => { before.r.unmount(); });
  probe.presses!.length = 0;
  const after = await draw(createElement(m.PeekHost as never, { where: "main", theme, compact: true, lines: false, questions, children: list(true) } as never));
  // The layout pass a real screen runs: every line measured (a phone's chip line about 330 px, a wide one 600), so the
  // chips refit from the estimate to what fits: one more render of each chip line, counted on its own ("fit").
  const s0 = snap();
  await act(() => { for (const l of probe.layouts.splice(0)) l.onLayout({ nativeEvent: { layout: { width: touch ? 330 : 600, height: 32, x: 0, y: 0 } } }); });
  const fit = diff(s0);
  // Read on the long question: the whole card opens from the list's own copy.
  const read = probe.presses!.filter(p => /^Read Q1 in full: Locale fallback/.test(p.label ?? "")).at(-1);
  if (!read) throw new Error(`no Read chip (${probe.presses!.map(p => p.label).slice(0, 8).join(" | ")})`);
  const s = snap();
  await act(() => { read.onPress!({ nativeEvent: { detail: 1 } }); });
  await act(async () => { await new Promise(res => setTimeout(res, 30)); });
  const opened = diff(s);
  const fields = probe.inputs.length;
  await act(() => { after.r.unmount(); });
  // Home drawn again (a remount, a row arriving): the line width is known, so the chips draw once, right, with no refit.
  const again = await draw(createElement(m.PeekHost as never, { where: "main", theme, compact: true, lines: false, questions, children: list(true) } as never));
  const s1 = snap();
  await act(() => { for (const l of probe.layouts.splice(0)) l.onLayout({ nativeEvent: { layout: { width: touch ? 330 : 600, height: 32, x: 0, y: 0 } } }); });
  const againFit = diff(s1);
  await act(() => { again.r.unmount(); });
  client.clear();
  return { rows: model.groups.find(g => g.id === "needs")?.items.length ?? 0, before: before.cost, after: after.cost, fit, read: opened, again: again.cost, againFit, fields, rpcNames: { ...probe.rpcs } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[2] ?? process.cwd();
  for (const layout of ["wide", "touch"] as const) console.log(layout, JSON.stringify(await measureHome(root, `home-cost-${layout}`, layout)));
}

// Needs-you rows item 7 (invariant 249, one-ask-reads-the-same-everywhere): an Action card has its Done on every
// surface. Home's detail pane and Catch up passed `embedded`, which also dropped the card's moves (a leftover from Home's
// old Overview pane, 0889c016, which had its own action bar), so "Check the reminder emails after #12" had no Done there
// while the workspace tab's card and the chat's had one. The real BriefCard under the native stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as ce } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { testQueryClient } from "./support/query-client";
import { briefSchema } from "../shared/brief";
import { clock, workspace } from "./fixtures";
const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, any>; children: unknown[]; parent: Node | null };
type Rendered = { root: Node & { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void };
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => Rendered; act: (f: () => Promise<void> | void) => Promise<void> };
const { BriefCard } = await import("../client/brief");
const { rpc } = await import("./support/native/plugin-client.mjs" as string) as { rpc: { reply: (name: string, input: unknown) => unknown } };
const colors = new Proxy({}, { get: () => "#888888" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = new Date(clock).toISOString();
const w = workspace({});
const b = briefSchema.parse({ id: "brief:a1", source: "agent", kind: "action", ask: "Check the reminder emails in production after #1", at, workspaceId: w.id, questionIds: [], decisions: [],
  moves: [{ kind: "done", label: "Done", prKey: null, url: null, agentId: null }] });
rpc.reply = name => name === "follow.inbox-brief" ? { brief: b } : null;
const clients: QueryClient[] = [];
test.after(() => { for (const c of clients) c.clear(); });
const deps = { signOff() {}, openNext() {}, openAgent() {}, openPanel() {}, workspace: () => w };

async function done(props: Record<string, unknown>): Promise<number> {
  let r!: Rendered;
  const orig = console.error; console.error = () => {};
  try { await act(async () => { r = create(createElement(QueryClientProvider, { client: clients[clients.push(testQueryClient({ defaultOptions: { queries: { retry: false } } })) - 1] }, createElement(BriefCard, { item: { data: b }, theme: { colors }, layout: { compact: false }, agentId: "main-agent", deps, ...props }))); }); }
  finally { console.error = orig; }
  try { return r.root.findAll(n => typeof n.type === "string" && typeof n.props.onPress === "function" && /^Done\b/.test(String(n.props.accessibilityLabel ?? ""))).length; }
  finally { await act(() => r.unmount()); }
}

test("7: an Action card has one Done in the chat, the workspace tab, Home's pane and Catch up", async () => {
  assert.equal(await done({}), 1, "the chat's card");
  assert.equal(await done({ bare: true }), 1, "the workspace tab's Needs you block");
  assert.equal(await done({ embedded: true, bare: true }), 1, "Home's detail pane (1280 and 390)");
  assert.equal(await done({ embedded: true }), 1, "Catch up's card");
});

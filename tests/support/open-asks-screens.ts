// The open-questions screen tests' harness: the real screens under the native stand-in, over the real client live store
// (so answers and removals in flight are overlaid and settled as in the app) with a fake worker behind it.
// Register tests/support/native/hooks.mjs before importing this file. Fictional data only.
import assert from "node:assert/strict";
import { createElement as ce } from "react";
import { testQueryClient } from "./query-client";
import { until } from "./until";
import { listEntry } from "../../shared/list";
import { DEFAULT_HOME_VIEW } from "../../shared/home-arrange";
import type { InboxRow } from "../../shared/inbox";
import type { Workspace } from "../../shared/model";
import { W } from "./open-asks";

export const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));
type Node = { type: unknown; props: Record<string, any>; children: unknown[] };
type Rendered = { root: { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void };
export const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => Rendered; act: (f: () => Promise<void> | void) => Promise<void> };
export const native = await import("./native/plugin-client.mjs" as string) as { rpcCalls: { name: string; input: any }[]; rpc: { reply: (name: string, input: any) => unknown }; paseoHost: { set(api: unknown): void } };
const { QueryClientProvider } = await import("@tanstack/react-query");
const { createLiveStore } = await import("../../client/live");
const { createWebSearchFocus } = await import("../../client/search-focus");
const { forgetKept } = await import("../../client/kept");

const colors = new Proxy({}, { get: () => "#888888" });
export const theme = new Proxy({ colors }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : colors) }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const error = console.error, warn = console.warn; console.error = () => {}; console.warn = () => {};
  try { return await work(); } finally { console.error = error; console.warn = warn; }
}

export type Moves = { name: string; args: unknown[] }[];
/** One fake worker holding `server`, and the app's stores over it. */
export function app(server: Workspace, initial: InboxRow[], moves: Moves = []) {
  forgetKept();
  let held = server, revision = 1;
  const live = createLiveStore({ rpc: async () => ({ full: true, revision, workspaces: [listEntry(held)], reads: {} }) } as never);
  let rows = initial, version = 1;
  const listeners = new Set<() => void>();
  const bump = () => { version++; for (const l of listeners) l(); };
  const log = (name: string) => async (...args: unknown[]) => { moves.push({ name, args }); return 1; };
  const nothing = () => undefined;
  const listed: never[] = [];
  const usage = { resources: undefined, accounts: listed };
  const queue = { needs: listed, revision: "" };
  const still = () => () => {};
  const inbox = new Proxy({ subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; }, version: () => version, rows: () => rows, enabled: () => true, overseer: () => null, recent: () => null, refresh: () => {},
    snooze: log("snooze"), unsnooze: log("unsnooze"), signOff: log("signOff"), noteLater: (...args: unknown[]) => { moves.push({ name: "noteLater", args }); }, doneWindow: () => false } as Record<string, unknown>, { get: (t, k) => k in t ? t[k as string] : nothing });
  const extras = new Proxy({ subscribe: still, version: () => 1, sort: () => "urgency", sidebarSort: () => "urgency", view: () => DEFAULT_HOME_VIEW, priorities: () => listed, usage: () => usage, rank: () => null, overseer: () => null,
    context: () => listed, dispatches: () => listed, prStatsOn: () => false, queue: () => queue, compass: () => undefined, refreshContext: async () => {}, askContext: async () => ({}), agents: () => listed, onActivity: still, watchAgent: still, searchFocus: createWebSearchFocus() } as Record<string, unknown>, { get: (t, k) => k in t ? t[k as string] : nothing });
  const sources = { inbox, live, extras, paseo: { subscribe: still, version: () => 1, all: () => listed, get: () => undefined } } as never;
  return {
    sources, live, inbox,
    /** The worker's copy changes and the app reads it. */
    async server(next: Workspace) {
      held = { ...next, updatedAt: new Date(Date.parse(held.updatedAt) + 1_000).toISOString() }; revision++;
      await quietly(() => act(async () => { live.refresh(); await new Promise(res => setImmediate(res)); }));
    },
    now: () => held,
    async rows(next: InboxRow[]) { rows = next; await quietly(() => act(async () => { bump(); })); },
    stop: () => live.stop(),
  };
}

export type Sent = { agentId: string; text: string };
export function agents(sent: Sent[] = [], permissions: Record<string, unknown[]> = {}) {
  native.paseoHost.set({ agents: { subscribe: () => () => {}, list: () => [], get: () => null, ref: (id: string) => ({ id, status: "idle", pendingPermissions: permissions[id] ?? [], current: () => null,
    refresh: async () => null, subscribe: () => () => {}, timeline: { refetch: async () => ({ entries: [] }) }, send: async (text: string) => { sent.push({ agentId: id, text }); } }) } });
}

/** `hangs`: a read or write in this screen never answers, so there is none to wait for. */
export async function mount(el: unknown, { hangs = false } = {}) {
  let r!: Rendered;
  const client = testQueryClient({ defaultOptions: { queries: { retry: false } } });
  await quietly(() => act(async () => { r = create(createElement(QueryClientProvider, { client }, el)); }));
  const turn = () => quietly(() => act(async () => { await new Promise(res => setImmediate(res)); }));
  /** What the last act started has answered: no read or write in flight, and its renders are drawn. */
  const settle = async () => { await turn(); await turn(); if (!hangs) await until(async () => { await turn(); return !client.isFetching() && !client.isMutating(); }, "the screen's reads"); };
  await settle();
  const all = (f: (n: Node) => boolean) => r.root.findAll(n => typeof n.type !== "string" && f(n));
  const texts = () => r.root.findAll(n => n.type === "Text").flatMap(n => (n.children ?? []).filter(c => typeof c === "string")).join(" ");
  const labelled = (label: RegExp, disabled = false) => all(x => typeof x.props.onPress === "function" && !!x.props.disabled === disabled && label.test(String(x.props.accessibilityLabel ?? x.props.title ?? "")));
  /**
   * The controls matching, by name. Assert on these, never on the rendered nodes: a failing assert diffs what it is
   * given, and diffing a rendered tree takes memory without bound.
   */
  const names = (label: RegExp, disabled = false) => [...new Set(labelled(label, disabled).map(n => String(n.props.accessibilityLabel ?? n.props.title)))];
  const press = async (label: RegExp) => { const n = labelled(label)[0]; assert.ok(n, `a control labelled ${label}`); await quietly(() => act(async () => { await n.props.onPress(); })); await settle(); };
  /** A press whose whole outcome (a reply that is already there) lands before React renders any of it. */
  const pressWhole = async (label: RegExp) => { const n = labelled(label)[0]; assert.ok(n, `a control labelled ${label}`); await quietly(() => act(async () => { n.props.onPress(); await new Promise(res => setImmediate(res)); })); await settle(); };
  return { all, texts, names, press, pressWhole, settle, unmount: () => quietly(() => act(() => r.unmount())) };
}

/** Replies for the reads these screens make; anything else is the caller's. */
export const reads = (a: { now(): Workspace }, other: (name: string, input: any) => unknown = () => null) => (name: string, input: any) =>
  name === "follow.get" ? { workspace: a.now(), error: null } : name === "follow.cards" ? { cards: [], removed: [] } : other(name, input);
export { until, W };

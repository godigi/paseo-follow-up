// setup-never-shows-twice (invariant 244): setup's popup opens only when the host says setup is under way and nobody
// put it away, never while either is unknown, and a settled setup goes back to under way only on the developer's
// Set up again. A phone opening Paseo used to pop the welcome page: the device's saved Close loads after the first
// paint (the gate decided on "not closed" meanwhile), Close was per device (the desktop's never reached the phone), and
// a settled host record could sit on the welcome page again. Fixtures are fictional.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Fragment, createElement as ce } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { testQueryClient } from "./support/query-client";
import { tempDir } from "./support/store-temp-dir";
import { applyOnboarding, initialOnboarding, onboardingView, repairReopened, type OnboardingFile, type OnboardingView } from "../shared/onboarding";
import { SETUP_CLOSED_KEY, finishSetupLine, setupPopup } from "../shared/setup-popup";
import { OnboardingStore } from "../server/onboarding";
const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, unknown> };
type Root = { root: { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void };
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown, o?: unknown) => Root; act: (f: () => Promise<void> | void) => Promise<void> };
const { rpc, rpcCalls } = await import("./support/native/plugin-client.mjs" as string) as { rpc: { reply: (name: string, input: unknown) => unknown }; rpcCalls: { name: string; input: unknown }[] };
const { SetupGate, resetSetupSession } = await import("../client/setup-gate");
const { deviceStorage, setDeviceBackend, setViewStatus } = await import("../shared/settings-nav");

const view = (over: Partial<OnboardingView> = {}): OnboardingView => ({ install: "fresh", status: "active", step: "setup", show: true, offer: false, holdsAutoSends: false, closed: false, reopened: false, ...over });
const T0 = new Date("2031-04-02T08:00:00Z");
const later = (min: number) => new Date(T0.getTime() + min * 60_000);
const settledFile = (): OnboardingFile => ({ ...initialOnboarding("fresh", T0), status: "done", step: "setup", settledAt: later(5).toISOString(), updatedAt: later(5).toISOString() });

// ---------- the rules ----------

test("never decides while this device's Close is still loading", () => {
  assert.equal(setupPopup({ view: view(), closed: undefined, done: false }), "none", "unknown is not open");
  assert.equal(finishSetupLine(view(), undefined), null);
  assert.equal(setupPopup({ view: view(), closed: true, done: false }), "closed", "a Close already cached decides at once");
  assert.equal(setupPopup({ view: view(), closed: false, done: false }), "open");
});

test("a Close made on any device keeps the popup away on every device", () => {
  assert.equal(setupPopup({ view: view({ closed: true }), closed: false, done: false }), "closed");
  assert.equal(setupPopup({ view: view({ closed: true }), closed: undefined, done: false }), "closed");
  assert.deepEqual(finishSetupLine(view({ closed: true }), false), { label: "Finish setup", step: "setup" });
});

test("a settled setup goes back to under way only on an explicit restart", () => {
  for (const status of ["done", "skipped"] as const) {
    const file = { ...settledFile(), status };
    for (const action of ["start", "close", "dismiss-offer"] as const)
      assert.equal(onboardingView(applyOnboarding(file, action, null, later(9)), later(9).getTime()).show, false, `${status} + ${action}`);
    assert.equal(onboardingView(applyOnboarding(file, "step", "setup", later(9)), later(9).getTime()).show, false, `${status} + step`);
    const restarted = applyOnboarding(file, "restart", null, later(9));
    assert.equal(restarted.status, "active");
    assert.equal(restarted.reopenedAt, later(9).toISOString(), "a restart of a settled setup is recorded");
  }
});

test("Close is the host's: kept on its step, cleared by Finish setup (start), Finish, Skip and Set up again", () => {
  const open = { ...initialOnboarding("fresh", T0), status: "active" as const, step: "setup" as const };
  const closed = applyOnboarding(open, "close", null, later(1));
  assert.deepEqual([closed.status, closed.step, onboardingView(closed, later(1).getTime()).closed], ["active", "setup", true]);
  const resumed = applyOnboarding(closed, "start", null, later(2));
  assert.deepEqual([resumed.status, resumed.step, resumed.closed], ["active", "setup", false], "Finish setup opens it on its step");
  for (const action of ["finish", "skip", "restart"] as const) assert.equal(applyOnboarding(closed, action, null, later(3)).closed, false, action);
  assert.equal(onboardingView({ ...closed, status: "done" }, later(4).getTime()).closed, false, "no Close once setup is over");
});

test("Set up again closed without finishing puts the host back as it was, on every device", () => {
  for (const status of ["done", "skipped"] as const) {
    const reopened = applyOnboarding({ ...settledFile(), status }, "restart", null, later(9));
    assert.equal(onboardingView(reopened, later(9).getTime()).reopened, true);
    const moved = applyOnboarding(reopened, "step", "setup", later(10));
    const closed = applyOnboarding(moved, "close", null, later(11));
    assert.deepEqual([closed.status, closed.closed, closed.reopenedFrom], [status, false, null], `${status}: back as it was, no Close left`);
    const v = onboardingView(closed, later(11).getTime());
    assert.deepEqual([v.show, v.closed, v.reopened], [false, false, false], "no popup and no Finish setup line on any device");
    assert.equal(finishSetupLine(v, false), null);
  }
  const finished = applyOnboarding(applyOnboarding(settledFile(), "restart", null, later(9)), "finish", null, later(12));
  assert.deepEqual([finished.status, finished.reopenedFrom], ["done", null], "finishing it again ends the reopen");
  const first = applyOnboarding({ ...initialOnboarding("fresh", T0), status: "active", step: "setup" }, "close", null, later(1));
  assert.deepEqual([first.status, first.closed], ["active", true], "a first setup's Close keeps it under way, with Finish setup");
});

test("repair: a settled setup back on its welcome page with no recorded restart returns to done, once", () => {
  const reopened: OnboardingFile = { ...settledFile(), status: "active", step: "intro", repaired: false };
  const fixed = repairReopened(reopened)!;
  assert.deepEqual([fixed.status, fixed.repaired, fixed.settledAt], ["done", true, reopened.settledAt]);
  assert.equal(repairReopened(fixed), null, "never runs twice");
  // Left alone: a recorded restart, a setup moved past its welcome page, one never settled, a fresh install.
  const keep = (file: OnboardingFile, why: string) => { const r = repairReopened(file); assert.equal(r?.status, file.status, why); assert.equal(r?.repaired, true); };
  keep({ ...reopened, reopenedAt: later(7).toISOString() }, "recorded restart");
  keep({ ...reopened, step: "setup" }, "moved past the welcome page");
  keep({ ...reopened, settledAt: null }, "never settled");
  assert.equal(repairReopened(initialOnboarding("fresh", T0)), null, "a new record needs no repair");
});

test("the store repairs an older host record at worker start, and a restart after that stays", async (t: TestContext) => {
  const dir = await tempDir(t, "follow-setup-twice-");
  const { reopenedAt: _r, repaired: _p, closed: _c, ...older } = { ...settledFile(), status: "active" as const, step: "intro" as const };
  await writeFile(join(dir, "onboarding.json"), JSON.stringify(older));
  const store = new OnboardingStore(dir, () => later(30));
  assert.equal((await store.init()).status, "done");
  assert.equal((await store.view()).show, false);
  assert.equal(JSON.parse(await readFile(join(dir, "onboarding.json"), "utf8")).status, "done", "written back");
  assert.equal((await store.act("restart")).show, true, "Set up again still reopens it");
  const next = new OnboardingStore(dir, () => later(40));
  assert.equal((await next.init()).status, "active", "a recorded restart is never repaired");
});

// ---------- the gate, rendered (phone) ----------

const colors = new Proxy({}, { get: () => "#888888" });
const theme = new Proxy({ colors }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : colors) }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let current = view();
rpc.reply = (name: string, input: unknown) => {
  if (name === "follow.onboarding") return current;
  if (name === "follow.set-onboarding") {
    const { action } = input as { action: string };
    if (action === "close") current = current.reopened ? { ...current, status: "done", show: false, reopened: false } : { ...current, closed: true };
    return current;
  }
  if (name === "follow.onboarding-checks") return { checks: [], checkedAt: T0.toISOString() };
  if (name === "follow.pr-workflow") return { repos: [] };
  // The one step draws the Summaries and AI priority job rows (SETUP_JOBS), so it reads the agent settings too.
  if (name === "follow.agent-settings") return { roles: [], invalid: [], catalog: null };
  if (name === "follow.updates") return { installKind: "git", phase: { kind: "idle" } };
  if (name === "follow.follow-settings") return { workspaces: [], enable_follow_every: true, enable_auto_sends_default: false };
  if (name === "follow.release-notes") return { version: "9.1.0", name: "Follow-up", installKind: "npm", previous: null, updatedAt: null, hostSeen: null, enable_whats_new: true, notes: [], releases: null };
  return {};
};
const tick = (ms = 40) => act(async () => { await new Promise(res => setTimeout(res, ms)); });
async function mount(el: unknown): Promise<Root> {
  let r: Root | undefined;
  const orig = console.error; console.error = () => {};
  try { await act(async () => { r = create(createElement(QueryClientProvider, { client: testQueryClient({ defaultOptions: { queries: { retry: false } } }) }, el)); }); await tick(); } finally { console.error = orig; }
  return r!;
}
// The phone's sheet: the kit's Modal titled "Set up Follow-up", open.
const dialogs = (r: Root) => r.root.findAll(n => typeof n.props.title === "string" && (n.props.title as string).startsWith("Set up Follow-up") && n.props.open === true && typeof n.props.onOpenChange === "function").length;
const phone = true;

test("phone: the popup a device put away never flashes while its device document loads", async () => {
  // The phone's local cache is empty (no localStorage in the app); its device document, loading, holds the Close.
  current = view(); resetSetupSession(); setDeviceBackend(null); setViewStatus("none"); deviceStorage.set(SETUP_CLOSED_KEY, "");
  setViewStatus("loading");
  const gate = await mount(createElement(SetupGate, { surface: "home", theme, compact: phone }));
  assert.equal(dialogs(gate), 0, "nothing opens while this device's Close is unknown");
  const doc = new Map([[SETUP_CLOSED_KEY, "1"]]);
  await act(async () => { setDeviceBackend({ get: k => doc.get(k) ?? null, set: (k, v) => { doc.set(k, v); } }); }); await tick();
  assert.equal(dialogs(gate), 0, "the document says closed: still nothing");
  assert.deepEqual(rpcCalls.filter(c => c.name === "follow.set-onboarding").at(-1)?.input, { action: "close" }, "the device's Close reaches the host once");
  await act(async () => { gate.unmount(); });
  setDeviceBackend(null); setViewStatus("none"); deviceStorage.set(SETUP_CLOSED_KEY, "");
});

test("phone: a Close from the desktop keeps the popup away on a phone that never closed it", async () => {
  current = view({ closed: true }); resetSetupSession(); setViewStatus("none"); deviceStorage.set(SETUP_CLOSED_KEY, "");
  const gate = await mount(createElement(SetupGate, { surface: "home", theme, compact: phone }));
  assert.equal(dialogs(gate), 0);
  await act(async () => { gate.unmount(); });
});

test("phone: setup still opens once the device is known and nobody closed it", async () => {
  current = view(); resetSetupSession(); setViewStatus("none"); deviceStorage.set(SETUP_CLOSED_KEY, "");
  setViewStatus("loading");
  const gate = await mount(createElement(SetupGate, { surface: "home", theme, compact: phone }));
  assert.equal(dialogs(gate), 0);
  await act(async () => { setDeviceBackend({ get: () => null, set: () => undefined }); }); await tick();
  assert.equal(dialogs(gate), 1, "under way, not closed anywhere: it opens");
  await act(async () => { gate.unmount(); });
  setDeviceBackend(null); setViewStatus("none");
});

test("phone: Close on a reopened setup leaves no popup and no Finish setup line, and tells the host", async () => {
  current = view({ install: "existing", step: "intro", reopened: true }); resetSetupSession(); setViewStatus("none"); deviceStorage.set(SETUP_CLOSED_KEY, "");
  const { FinishSetupLine } = await import("../client/setup-gate");
  const gate = await mount(createElement(Fragment, null, createElement(SetupGate, { surface: "home", theme, compact: phone }), createElement(FinishSetupLine, { theme, compact: phone })));
  assert.equal(dialogs(gate), 1);
  const close = gate.root.findAll(n => typeof n.props.onOpenChange === "function" && n.props.open === true).at(0)!;
  await act(async () => { (close.props.onOpenChange as (open: boolean) => void)(false); }); await tick();
  assert.equal(dialogs(gate), 0);
  assert.deepEqual(rpcCalls.filter(c => c.name === "follow.set-onboarding").at(-1)?.input, { action: "close" });
  assert.equal(gate.root.findAll(n => n.props.accessibilityLabel === "Finish setup").length, 0, "nothing to finish: it is done again");
  assert.notEqual(deviceStorage.get(SETUP_CLOSED_KEY), "1", "no device Close left behind");
  await act(async () => { gate.unmount(); });
});

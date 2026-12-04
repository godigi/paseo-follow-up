import test from "node:test";
import assert from "node:assert/strict";
import { needsYou } from "../shared/attention";
import { questionSchema } from "../shared/questions";
import { clock, workspace } from "./fixtures";

// Needs-you rows (invariant 249, one-ask-reads-the-same-everywhere): the same ask is one row, counted once, in the same
// words, icon and buttons on Home, the sidebar, the new view and the side panel. One test per reported gap; each
// failed on the code before the fix. Modules are imported dynamically so a missing export fails its own test only.

const ask = (id: string, patch: Record<string, unknown> = {}) => questionSchema.parse({ id, title: `${id} title`, question: `${id} in full`, recommend: "A", askedBy: "main-agent",
  askedAt: new Date(clock - 60_000).toISOString(), mode: "stop", options: ["A", "B"].map(letter => ({ letter, label: `Option ${letter}`, consequence: `What ${letter} costs` })), ...patch });

test("4: the new view's index lists a decision brief and its own question as one row (invariant 79)", async () => {
  const { needsEntries, needsCount } = await import("../shared/view-r");
  const { needsYouBlock } = await import("../shared/needs-block");
  const w = workspace({ prs: [], questions: [ask("Q1"), ask("Q2")] });
  const brief = { questionIds: ["Q1"], kind: "decision" };
  const entries = needsEntries(needsYou(w, clock), { permissions: 0, brief, questions: w.questions } as never);
  assert.equal(entries.length, 2, "the brief folds into Q1; Q2 is its own row");
  assert.equal(entries.filter(e => e.kind === "brief").length, 0, "no separate brief row beside its question");
  assert.equal(needsCount(needsYou(w, clock), { permissions: 0, brief, questions: w.questions } as never), needsYouBlock(needsYou(w, clock), brief, w.questions).count, "the view counts what the panel's block counts");
});

test("5: the new view's index gives each kind its own icon and words, as Home's rows do", async () => {
  const m = await import("../shared/view-r");
  assert.equal(typeof m.needLook, "function", "one shared look per Needs-you entry");
  const review = m.needLook({ kind: "brief", briefKind: "review" });
  assert.notEqual(review.icon, "MessageCircleQuestion", "a Review isn't a question");
  assert.doesNotMatch(review.state, /question/);
  const repair = m.needLook({ kind: "item", item: { kind: "send", key: "send:b1", batchId: "b1", what: "1 repair", title: "Merge conflict to fix on #12", detail: "" } as never });
  assert.notEqual(repair.icon, "MessageCircleQuestion");
  assert.doesNotMatch(repair.state, /question/);
  const w = workspace({ prs: [], questions: [ask("Q1", { mode: "keep-building" })] });
  const q = m.needLook(m.needsEntries(needsYou(w, clock), { permissions: 0, brief: null })[0]!);
  assert.equal(q.icon, "MessageCircleQuestion");
  assert.equal(q.state, "a question waits");
  // The reader's header wears the row's glyph too (the Send row read "Send" in the index and a wrench above its message).
  const { readFile } = await import("node:fs/promises");
  assert.doesNotMatch(await readFile(new URL("../client/view-r.tsx", import.meta.url), "utf8"), /head\("Wrench"/);
  // The folded header's words follow the first row's kind.
  assert.doesNotMatch(m.sectionSummary("needs", w, clock, { rows: [], needs: [], cards: [], links: 0, permissions: 0, brief: { questionIds: [], kind: "review" } } as never).state ?? "", /question/);
});

test("5: a message from another agent reads \"From <agent>\" once in the side panel's chat", async () => {
  const m = await import("../shared/turn");
  assert.equal(typeof m.messageHead, "function", "one head for a message row");
  assert.equal(m.messageHead({ kind: "message", from: "From Billing agent", text: "hi" }), "From Billing agent");
  assert.equal(m.messageHead({ kind: "message", from: "Billing agent finished", text: "done" }), "Billing agent finished");
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../client/turn-view.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /`From \$\{r\.from\}`/, "the row draws the sender label as given");
});

test("1: a Home row keeps the PR number an ask names, even beside that PR's chip", async () => {
  const { buildHome } = await import("../shared/home");
  const w = workspace({ questions: [ask("Q1", { title: "Ship #1 now or wait for the reminder fix?", question: "Ship #1 now or wait for the reminder fix?" })] });
  const model = buildHome({ rows: [], tracked: [w], paseo: [{ id: w.id, name: "Reminder emails", project: "acme", activityAt: null } as never], now: clock });
  const row = model.byKey.get(`ws:${w.id}`)!;
  assert.equal(row.pr?.label, "#1", "the row's chip names #1");
  assert.match(row.line, /#1\b/, "the agent's own words keep their PR number");
  // Follow-up's own words still drop the ref the chip shows (say-it-once).
  const { rowLine } = await import("../shared/headline");
  assert.equal(rowLine({ line: "Merge conflict to fix on #1" }, { chip: "#1" }), "Merge conflict to fix");
});

test("1: every Home-level Needs-you number reads one count (Display's filters applied, like the strip)", async () => {
  const { readFile } = await import("node:fs/promises");
  const { readdir } = await import("node:fs/promises");
  const dir = new URL("../client/", import.meta.url);
  for (const f of await readdir(dir)) {
    if (!/\.tsx?$/.test(f)) continue;
    const src = await readFile(new URL(f, dir), "utf8");
    assert.doesNotMatch(src, /\bhomeCounts\(/, `client/${f}: a Needs-you count reads useHomeCounts, never the unfiltered model`);
    assert.doesNotMatch(src, /rows\(\)\.filter\(r => r\.needs/, `client/${f}: counts flagged inbox rows on its own`);
    if (f !== "home-data.ts") assert.doesNotMatch(src, /\barrangedCounts\(/, `client/${f}: counts through useHomeCounts`);
  }
  // The brief pane's line and headline say the count they are given.
  const { briefPane, buildHome } = await import("../shared/home");
  const w = workspace({ questions: [ask("Q1"), ask("Q2")] });
  const model = buildHome({ rows: [], tracked: [w], paseo: [], now: clock });
  const pane = briefPane({ model, rows: [], tracked: [w], now: clock, counts: { needs: 3 } as never });
  assert.equal(pane.counts.needs, 3);
  assert.match(pane.headline, /2 other things/);
});

test("2: after Ask again, a finish row says the Done check is out, never \"No ask stated\" (Home, inbox_list, the pill)", async () => {
  const { buildHome, rowFlagHeadline } = await import("../shared/home");
  const { pillState } = await import("../shared/headline");
  const { finishLine } = await import("../shared/status");
  const { batchSchema } = await import("../shared/model");
  const check = batchSchema.parse({ id: "again", tasks: [{ key: "completion", kind: "completion", target: "workspace", title: "Check the work is finished", fingerprint: "f" }], state: "sent",
    createdAt: new Date(clock - 30_000).toISOString(), sentAt: new Date(clock - 20_000).toISOString(), settledAt: null, messageId: "again-message", attempts: 1, result: "", recipientAgentId: null });
  const w = workspace({ prs: [], batches: [check], doneCheckResult: null });
  const at = new Date(clock - 60_000).toISOString();
  const row = { agentId: w.mainAgentId, workspaceId: w.id, title: "Main", workspaceTitle: w.title, multiRoot: false, status: "idle", delegatedFrom: null, resumesAt: null, lastActivityAt: at,
    needs: { reasons: [{ reason: "finished", at, detail: "", dedupeKey: "finished" }], since: at }, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true,
    brief: { id: "b1", kind: "unknown", state: "open", source: "none", ask: "", questionIds: [] } } as never;
  const out = finishLine(w, clock);
  assert.ok(out && /checking/.test(out), "the check out with the agent has its own line");
  const home = buildHome({ rows: [row], tracked: [w], paseo: [{ id: w.id, name: w.title, project: "acme", activityAt: null } as never], now: clock }).byKey.get(`agent:${w.mainAgentId}`)!;
  assert.equal(home.line, out, "Home's row");
  assert.equal(rowFlagHeadline(row, w, clock)?.line, out, "inbox_list and the Overseer");
  const pill = pillState({ row, items: [], recent: null, now: clock, doneLine: finishLine(w, clock) });
  assert.equal(pill?.mode === "flag" ? pill.headline.line : null, out, "the pill");
});

test("6: an approved PR whose agent is still running is a Merge need with \"· 1 running\", not a plain Working row", async () => {
  const { buildHome } = await import("../shared/home");
  const { pr: mkPr, snapshot } = await import("./fixtures");
  const w = workspace({ prs: [mkPr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "READY_TO_MERGE" }) })] });
  assert.ok(needsYou(w, clock).some(i => i.kind === "merge"), "the workspace asks for the merge");
  const row = { agentId: w.mainAgentId, workspaceId: w.id, title: "Main", workspaceTitle: w.title, multiRoot: false, status: "running", delegatedFrom: null, resumesAt: null,
    lastActivityAt: new Date(clock - 60_000).toISOString(), needs: null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null } as never;
  const model = buildHome({ rows: [row], tracked: [w], paseo: [{ id: w.id, name: w.title, project: "acme", activityAt: null } as never], now: clock });
  const needs = model.groups.find(g => g.id === "needs")?.items ?? [];
  assert.equal(needs.length, 1, "one Needs-you row");
  assert.equal(needs[0]!.word, "Merge");
  assert.equal(needs[0]!.running, 1, "it says the agent is still on it");
  assert.equal(model.groups.find(g => g.id === "running")?.items.length ?? 0, 0, "the Working row folds into it (one row per workspace)");
});

test("3: a fresh install's backlog is one Needs-you line that counts once and opens to its workspaces", async () => {
  const { buildHome, homeCounts } = await import("../shared/home");
  const { listEntries } = await import("../shared/list-entries");
  const { batchSchema } = await import("../shared/model");
  const repair = (id: string, n: number) => batchSchema.parse({ id, tasks: Array.from({ length: n }, (_, i) => ({ key: `checks:example/app#${i + 1}`, kind: "checks", target: `example/app#${i + 1}`, title: `Fix the failing checks on #${i + 1}`, fingerprint: `f${i}` })),
    state: "pending", createdAt: new Date(clock - 3_600_000).toISOString(), sentAt: null, settledAt: null, messageId: `${id}-message`, attempts: 0, result: "", recipientAgentId: null });
  const backlog = (i: number, n: number) => workspace({ id: `ws-${i}`, mainAgentId: `main-${i}`, title: `Backlog ${i}`, prs: [], enable_auto_sends: true, autoSendsBaseline: { keys: null } as never, batches: [repair(`b${i}`, n)] });
  const ws = [backlog(1, 2), backlog(2, 1), backlog(3, 3), workspace({ id: "asks", mainAgentId: "main-asks", prs: [], questions: [ask("Q1")] })];
  assert.ok(needsYou(ws[0]!, clock).every(i => i.kind === "send" && i.backlog), "the backlog is a Send that waits for the developer");
  const model = buildHome({ rows: [], tracked: ws, paseo: ws.map(w => ({ id: w.id, name: w.title, project: "acme", activityAt: null }) as never), now: clock });
  assert.equal(homeCounts(model).needs, 2, "the question and one backlog line");
  assert.equal(model.needs, 2);
  const entries = (open: boolean) => listEntries({ model, closed: new Set(), openProjects: new Set(open ? ["backlog"] : []), pages: {}, briefLine: undefined, results: null, hits: null, filter: null, overseer: false, touch: false, afterNeeds: false });
  const shut = entries(false);
  const line = shut.filter(e => e.type === "backlog");
  assert.equal(line.length, 1, "one line, not one row per workspace");
  assert.deepEqual(line.map(e => e.type === "backlog" ? [e.repairs, e.workspaces] : null), [[6, 3]]);
  assert.equal(shut.find(e => e.type === "header" && e.group === "needs")?.type === "header" ? (shut.find(e => e.type === "header" && e.group === "needs") as { count: number }).count : null, 2, "the header counts it once");
  assert.equal(shut.filter(e => e.type === "row").length, 1, "folded, only the question's row");
  assert.equal(entries(true).filter(e => e.type === "row").length, 4, "open, every backlog workspace with its own Send");
});

// The coordinator's two cases, from another branch's renders (fictional data).
const finishedMain = (w: ReturnType<typeof workspace>, brief: Record<string, unknown> | null) => {
  const at = new Date(clock - 60_000).toISOString();
  return { agentId: w.mainAgentId, workspaceId: w.id, title: "Main", workspaceTitle: w.title, multiRoot: false, status: "idle", delegatedFrom: null, resumesAt: null, lastActivityAt: at,
    needs: { reasons: [{ reason: "finished", at, detail: "", dedupeKey: "finished" }], since: at }, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief } as never;
};
const mergeAsk = { id: "b341", kind: "action", state: "open", source: "agent", ask: "Merge #341 so declined trials pause from tomorrow", questionIds: [] };

test("1: an Action that names its PR keeps \"#341\" on Home's row, beside the #341 chip", async () => {
  const { buildHome } = await import("../shared/home");
  const { pr: mkPr, snapshot } = await import("./fixtures");
  const w = workspace({ prs: [mkPr({ key: "example/app#341", number: 341, snapshot: snapshot({ reviewDecision: "APPROVED" }) })] });
  const model = buildHome({ rows: [finishedMain(w, mergeAsk)], tracked: [w], paseo: [{ id: w.id, name: "Trial pauses", project: "acme", activityAt: null } as never], now: clock });
  const row = model.byKey.get(`agent:${w.mainAgentId}`) ?? model.byKey.get(`ws:${w.id}`)!;
  assert.equal(row.line, "Merge #341 so declined trials pause from tomorrow", "never \"Merge so declined trials pause\"");
});

test("1: an Action beside Ready to finish: the view's header, its Needs you section and the panel's block all say 2", async () => {
  const { needsCount, sectionSummary } = await import("../shared/view-r");
  const { needsYouBlock } = await import("../shared/needs-block");
  const { batchSchema } = await import("../shared/model");
  const finish = batchSchema.parse({ id: "fin", tasks: [{ key: "completion", kind: "completion", target: "workspace", title: "Check the work is finished", fingerprint: "f" }], state: "pending",
    createdAt: new Date(clock - 30_000).toISOString(), sentAt: null, settledAt: null, messageId: "fin-message", attempts: 0, result: "", recipientAgentId: null });
  const w = workspace({ prs: [], batches: [finish] });
  const items = needsYou(w, clock);
  assert.ok(items.some(i => i.kind === "send" && i.finish), "Ready to finish waits on you");
  const extra = { permissions: 0, brief: mergeAsk as never, questions: w.questions };
  const header = needsCount(items, extra);
  const section = sectionSummary("needs", w, clock, { rows: [], cards: [], links: 0, needs: items, ...extra }).count;
  assert.equal(header, 2, "the header: the Action and Ready to finish");
  assert.equal(section, header, "the Needs you section");
  assert.equal(needsYouBlock(items, mergeAsk as never, w.questions).count, header, "the panel's and Home pane's block");
  // Both surfaces build that brief from the one open-ask rule: the header never drops it while the block draws it.
  const { readFile } = await import("node:fs/promises");
  const panel = await readFile(new URL("../client/panel.tsx", import.meta.url), "utf8");
  assert.match(panel, /needsCount\(needsYou\(w, now\), \{ permissions: permissions\?\.count \?\? 0, brief: ask\?\.card \? ask\.brief : null/);
  assert.match(panel, /brief: ask\?\.card \? \{[^}]*ask: ask\.brief \}/);

  // One repair, one row: Follow-up's "Merge conflict to fix on #2152" brief folds into "Send 2 repairs · #2142, #2152",
  // before the send goes out, not only while it is sending (#480's renders: 6 rows for 5 asks).
  const repairs = batchSchema.parse({ id: "rep", tasks: [2142, 2152].map(n => ({ key: `conflict:acme/storefront#${n}`, kind: "conflict", target: `acme/storefront#${n}`, title: `Resolve the merge conflict on #${n}`, fingerprint: `c${n}` })),
    state: "pending", createdAt: new Date(clock - 30_000).toISOString(), sentAt: null, settledAt: null, messageId: "rep-message", attempts: 0, result: "", recipientAgentId: null });
  const conflictBrief = { kind: "review", source: "followup", questionIds: [], ask: "Merge conflict to fix on #2152", factsPr: null,
    moves: [{ kind: "open_pr", label: "Open PR", prKey: "acme/storefront#2152", url: "https://example.test/2152", agentId: null }] };
  const wc = workspace({ prs: [], batches: [repairs] });
  const cItems = needsYou(wc, clock);
  assert.ok(cItems.some(i => i.kind === "send" && !i.finish), "the repairs wait for Send");
  const cExtra = { permissions: 0, brief: conflictBrief as never, questions: [] };
  assert.equal(needsCount(cItems, cExtra), 1, "the conflict counts once, in its Send row");
  assert.equal(sectionSummary("needs", wc, clock, { rows: [], cards: [], links: 0, needs: cItems, ...cExtra }).count, 1);
  assert.equal(needsYouBlock(cItems, conflictBrief as never, []).count, 1, "the panel's and Home pane's block");
  // No Send row to fold into (Auto-send has the repair): the brief keeps its row.
  assert.equal(needsYouBlock([], conflictBrief as never, []).count, 1);
  // An agent's own Review about that PR is the agent's ask, never folded.
  assert.equal(needsYouBlock(cItems, { ...conflictBrief, source: "agent" } as never, []).count, 2);
});

// Round 2 (fictional acme-invoice-pdf): the main agent asks a Review, a repair waits for Send, and a contributor
// ("Letterhead assets") finished without an ask.
const invoicePdf = async (mainStatus: string, helper: { status?: string; brief?: unknown; reason?: string; delegatedFrom?: string | null } = {}) => {
  const { pr: mkPr, snapshot } = await import("./fixtures");
  const { batchSchema } = await import("../shared/model");
  const rep = batchSchema.parse({ id: "rep", tasks: [{ key: "conflict:example/app#477", kind: "conflict", target: "example/app#477", title: "Resolve merge conflicts", fingerprint: "c" }],
    state: "pending", createdAt: new Date(clock - 30_000).toISOString(), sentAt: null, settledAt: null, messageId: "rep-m", attempts: 0, result: "", recipientAgentId: null });
  const w = workspace({ prs: [mkPr({ key: "example/app#477", number: 477, snapshot: snapshot({ conflict: true }) })], batches: [rep], contributorAgentIds: ["letterhead"] } as never);
  const at = new Date(clock - 60_000).toISOString();
  const flag = (reason: string) => ({ reasons: [{ reason, at, detail: "", dedupeKey: reason }], since: at });
  const row = (agentId: string, status: string, reason: string, brief: unknown, title: string, delegatedFrom: string | null = null) => ({ agentId, workspaceId: w.id, title, workspaceTitle: w.title, multiRoot: true, status,
    delegatedFrom, resumesAt: null, lastActivityAt: at, needs: flag(reason), snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief, turnStartedAt: status === "running" ? at : null }) as never;
  const review = { kind: "review", source: "agent", state: "open", ask: "Check the letterhead on a sample invoice PDF", questionIds: [], at };
  const quiet = { kind: "unknown", source: "none", state: "open", ask: "No ask stated", questionIds: [] };
  const rows = [row(w.mainAgentId, mainStatus, "finished", review, "acme-invoice-pdf"),
    row("letterhead", helper.status ?? "idle", helper.reason ?? "finished", helper.brief ?? quiet, "Letterhead assets", helper.delegatedFrom ?? null)];
  return { w, rows, review };
};

test("c+e: Home, the new view and the panel give acme-invoice-pdf one list: the Review ask leads, Send follows, no helper row", async () => {
  const { buildHome } = await import("../shared/home");
  const { needsEntries, needLook } = await import("../shared/view-r");
  const { needsYouBlock } = await import("../shared/needs-block");
  for (const status of ["running", "idle"]) {
    const { w, rows, review } = await invoicePdf(status);
    const items = needsYou(w, clock);
    const entries = needsEntries(items, { permissions: 0, brief: review as never, questions: [] });
    const block = needsYouBlock(items, review as never, []);
    assert.deepEqual(entries.map(e => e.kind === "item" ? e.item.kind : e.kind), ["brief", "send"], "the view: Review, then Send");
    assert.deepEqual([...block.cards.map(c => c.kind), ...block.rows.map(r => r.kind)], ["brief", "send"], "the panel's block: the same");
    const home = [...buildHome({ rows, tracked: [w], paseo: [{ id: w.id, name: w.title, project: "acme", activityAt: null } as never], now: clock }).byKey.values()].filter(s => s.workspaceId === w.id);
    assert.equal(home.length, 1, `Home (main ${status}): one row, no "Letterhead assets · Finished · No ask stated"`);
    assert.equal(home[0]!.word, needLook(entries[0]!).word, "Home's row leads with the list's first ask, never Send over the agent's Review");
    assert.match(home[0]!.line, /letterhead on a sample invoice PDF/);
  }
});

test("c: a helper keeps its own row only for an ask, an error, a pause or a permission; a delegated child's quiet finish has none", async () => {
  const { buildHome } = await import("../shared/home");
  const { quietFinish } = await import("../shared/inbox");
  const keys = async (helper: Parameters<typeof invoicePdf>[1]) => { const { w, rows } = await invoicePdf("idle", helper);
    return [...buildHome({ rows, tracked: [w], paseo: [{ id: w.id, name: w.title, project: "acme", activityAt: null } as never], now: clock }).byKey.keys()]; };
  assert.ok(!(await keys({})).includes("agent:letterhead"));
  assert.ok((await keys({ reason: "error" })).includes("agent:letterhead"), "an error keeps its row");
  assert.ok((await keys({ brief: { kind: "action", source: "agent", state: "open", ask: "Approve the logo colours", questionIds: [] } })).includes("agent:letterhead"), "an ask keeps its row");
  const at = new Date(clock).toISOString();
  const child = { agentId: "child", needs: { reasons: [{ reason: "finished", at, detail: "", dedupeKey: "f" }], since: at }, brief: null, delegatedFrom: "parent" } as never;
  assert.equal(quietFinish(child, null), true, "a delegated child: its parent reports for it");
  assert.equal(quietFinish({ ...(child as object), delegatedFrom: null } as never, null), false, "an agent the developer started keeps its row");
});

test("d: \"· N running\" only when an agent really runs: never on a Finished row whose agent is idle, a helper's row counts only itself", async () => {
  const { buildHome } = await import("../shared/home");
  const { w, rows } = await invoicePdf("idle", { status: "running", reason: "error" });
  const model = buildHome({ rows, tracked: [w], paseo: [{ id: w.id, name: w.title, project: "acme", activityAt: null } as never], now: clock });
  const helper = model.byKey.get("agent:letterhead")!;
  assert.equal(helper.running, 1, "the running helper's own row");
  const { w: w2, rows: rows2 } = await invoicePdf("idle", { status: "running", reason: "finished" });
  const quietMain = { ...(rows2[0] as object), brief: { kind: "unknown", source: "none", state: "open", ask: "No ask stated", questionIds: [] } } as never;
  const m2 = buildHome({ rows: [quietMain, rows2[1]!], tracked: [{ ...w2, batches: [] } as never], paseo: [{ id: w2.id, name: w2.title, project: "acme", activityAt: null } as never], now: clock });
  const finished = [...m2.byKey.values()].find(s => s.word?.startsWith("Finished"));
  assert.ok(finished, "the main agent's Finished row");
  assert.equal(finished!.running ?? 0, 0, "idle main agent: no \"1 running\" beside Finished, though a helper runs");
});

test("b: Catch up counts what Needs you counts: one card per row (its lead ask), the backlog as one card", async () => {
  const { buildHome, homeCounts } = await import("../shared/home");
  const { deckCards } = await import("../shared/catch-up");
  const { batchSchema } = await import("../shared/model");
  const repair = (id: string, n: number) => batchSchema.parse({ id, tasks: Array.from({ length: n }, (_, i) => ({ key: `checks:example/app#${i + 1}`, kind: "checks", target: `example/app#${i + 1}`, title: `Fix the failing checks on #${i + 1}`, fingerprint: `f${i}` })),
    state: "pending", createdAt: new Date(clock - 3_600_000).toISOString(), sentAt: null, settledAt: null, messageId: `${id}-message`, attempts: 0, result: "", recipientAgentId: null });
  const backlog = (i: number) => workspace({ id: `ws-${i}`, mainAgentId: `main-${i}`, title: `Backlog ${i}`, prs: [], enable_auto_sends: true, autoSendsBaseline: { keys: null } as never, batches: [repair(`b${i}`, 2)] });
  const { w: invoice, rows } = await invoicePdf("idle");
  const asks = workspace({ id: "asks", mainAgentId: "main-asks", prs: [], questions: [ask("Q1", { mode: "keep-building" }), ask("Q2", { mode: "keep-building" })] });
  const ws = [backlog(1), backlog(2), backlog(3), asks, invoice];
  const model = buildHome({ rows, tracked: ws, paseo: ws.map(w => ({ id: w.id, name: w.title, project: "acme", activityAt: null }) as never), now: clock });
  const deck = deckCards({ model, rows: rows as never, items: id => { const w = ws.find(x => x.id === id); return w ? needsYou(w, clock) : []; } });
  assert.equal(homeCounts(model).needs, 3, "Needs you: the questions' row, acme-invoice-pdf and one backlog line");
  assert.equal(deck.length, homeCounts(model).needs, "Catch up: the same number");
  const invoiceCard = deck.find(c => c.s.workspaceId === invoice.id)!;
  assert.equal(invoiceCard.kind, "brief", "a row's card is its lead ask (the agent's Review), as its row headlines");
  assert.equal(deck.filter(c => c.item?.kind === "send" && (c.item as { backlog?: true }).backlog).length, 1, "the backlog is one card");
  // Display's filters: Catch up deals the rows Home shows (client/catch-up.tsx and Home's button read the arranged model).
  const { readFile } = await import("node:fs/promises");
  assert.match(await readFile(new URL("../client/catch-up.tsx", import.meta.url), "utf8"), /useArranged\(deps\.sources, homeModel\)/);
  assert.match(await readFile(new URL("../client/home.tsx", import.meta.url), "utf8"), /deckCards\(\{ model: \{ groups: arranged\.byGroup \}/);
});

test("f: the row a brief folds into carries its words: the Send row its conflict brief rode on, the question it points at", async () => {
  const { needsEntries } = await import("../shared/view-r");
  const { batchSchema } = await import("../shared/model");
  const repairs = batchSchema.parse({ id: "rep", tasks: [2142, 2152].map(n => ({ key: `conflict:acme/storefront#${n}`, kind: "conflict", target: `acme/storefront#${n}`, title: `Resolve the merge conflict on #${n}`, fingerprint: `c${n}` })),
    state: "pending", createdAt: new Date(clock - 30_000).toISOString(), sentAt: null, settledAt: null, messageId: "rep-message", attempts: 0, result: "", recipientAgentId: null });
  const brief = { kind: "review", source: "followup", questionIds: [], ask: "Merge conflict to fix on #2152", context: "The receipt template changed on main this morning.", factsPr: null, moves: [] };
  const w = workspace({ prs: [], batches: [repairs] });
  const entries = needsEntries(needsYou(w, clock), { permissions: 0, brief: brief as never, questions: [] });
  const send = entries.find(e => e.kind === "item" && e.item.kind === "send");
  assert.ok(send && send.kind === "item" && send.withBrief, "the Send row carries the folded brief");
  const wq = workspace({ prs: [], questions: [ask("Q1", { mode: "keep-building" })] });
  const q = needsEntries(needsYou(wq, clock), { permissions: 0, brief: { questionIds: ["Q1"], kind: "decision" } as never, questions: wq.questions })[0]!;
  assert.ok(q.kind === "item" && q.withBrief, "the question carries it");
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../client/view-r.tsx", import.meta.url), "utf8");
  assert.equal((src.match(/\{briefWords\}/g) ?? []).length, 3, "the reader draws it under the question, Merge/reviewers and Send heads");
});

// The workspace view's cost on the packed example (invariant 220: the new view never costs more than today's): texts,
// views and reads on opening the view and on a new question arriving, with Display enable_new_workspace_view off and
// on, on one workspace with everything at once: three open questions
// (Q1 long, five options), six PRs in two stacks (merged, approved, failing, draft; in review, conflict), four tasks,
// the spec and five linked items, two helper agents, a milestone and eight cards of mixed kinds and ages.
// npx tsx tests/support/view-r-cost.ts <root> [tag] [off|on]  (root: the checkout whose client/panel is measured; a
// checkout without the setting measures today's view whatever the third argument says). Invented data only.
import { createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { testQueryClient } from "./query-client";
import { bundleView, newProbe, type ViewProbe } from "./view-probe";
import { workspace, pr, snapshot, clock } from "../fixtures";
import { obligationSchema, type Workspace } from "../../shared/model";
import { questionSchema } from "../../shared/questions";
import { cardSummary, cardContents } from "../../shared/cards";

const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => { update(el: unknown): void; unmount(): void }; act: (f: () => Promise<void> | void) => Promise<void> };
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const at = (h: number) => new Date(clock - h * 3600_000).toISOString();
const Q1 = "The retry worker needs to know, for each declined payment, how many attempts it has made and when the next one is due.\n\n1. `payment_attempts` has about 41 M rows ([payments data model](https://docs.acme.dev/payments/data-model)).\n2. The scheduler in [acme/storefront#2144](https://github.com/acme/storefront/pull/2144) polls every 30 s.\n3. Support's admin panel only reads Postgres ([ACME-431](https://example.com/acme/issues/ACME-431)).\n\nNothing may add more than 5 ms to the write path before the Dec 12 freeze.";
const ask = (id: string, title: string, question: string, options: string[], h: number, links: unknown[] = []) => questionSchema.parse({ id, title, question, links,
  options: options.map((label, i) => ({ letter: "ABCDE"[i], label, consequence: `What ${label.toLowerCase()} costs, in one sentence that runs long enough to wrap twice in the column.` })),
  recommend: "B", askedBy: "main-agent", askedAt: at(h), mode: "stop" });
const CARDS: [string, string, number, unknown[]][] = [
  ["retry-store", "Where retry state could live", 0.4, [{ type: "table", id: "t", columns: ["", "Backfill", "Admin"], rows: [["A", "52 min", "free"], ["B", "none", "join"], ["C", "none", "endpoint"], ["D", "none", "webhooks"], ["E", "none", "none"]] }]],
  ["rollout", "Rollout checklist · checkout retries", 0.1, [{ type: "list", id: "l", items: [{ state: "done", text: "Policy behind a flag" }, { state: "done", text: "Keys on staging" }, { state: "running", text: "Banner on 5%" }, { state: "todo", text: "Alerts on" }, { state: "todo", text: "Flag on" }] }]],
  ["renders-2143", "Renders · #2143 retry banner", 1.5, [{ type: "text", id: "t", md: "Order page, before and after." }]],
  ["retry-rate", "Retries per hour, last 24 h", 2.5, [{ type: "chart", id: "c", kind: "line", labels: ["00", "08", "16"], series: [{ name: "retries", values: [14, 31, 47] }] }]],
  ["decline-codes", "Decline codes we retry", 3.5, [{ type: "table", id: "d", columns: ["Code", "Tries"], rows: [["insufficient_funds", 3], ["processing_error", 3], ["try_again_later", 3]] }]],
  ["retry-explainer", "How a retry moves through checkout", 5, [{ type: "text", id: "t", md: "## From decline to settled\n\n1. Declined.\n2. Stored.\n3. Banner.\n4. Settled." }]],
  ["renders-2141", "Renders · #2141 retry policy settings", 50, [{ type: "text", id: "t", md: "Settings page." }]],
  ["staging-check", "Staging check · retry policy", 52, [{ type: "list", id: "l", items: [{ state: "done", text: "Decline 200 cards" }, { state: "failed", text: "No double charges" }] }]],
];
function viewCards() {
  return CARDS.map(([id, title, h, blocks]) => {
    const card = { id, title, blocks, by: "main-agent", byTitle: null, createdAt: at(h), updatedAt: at(h), changed: {}, keep: false } as never;
    const freshness = h > 24 ? { kind: "old", label: `${Math.round(h / 24)} d ago` } : { kind: "updated", label: `Updated ${h} h ago` };
    return { ...(card as object), freshness, summary: cardSummary(card), contents: cardContents(card), question: id === "retry-store" ? "Q1" : null };
  });
}
const linked = () => ({ items: [
  ["ACME-431", "issue", "https://example.com/acme/issues/ACME-431", "ACME-431 · Retry state survives deploys", "What Q1 decides"],
  ["slack:C0PAYMENTS/p2", "slack", "https://example.slack.com/archives/C0PAYMENTS/p2", "#support-payments: charged twice on retry?", "Where support raised it"],
  ["https://docs.acme.dev/payments/data-model", "doc", "https://docs.acme.dev/payments/data-model", "Payments data model", "The tables a retry touches"],
  ["https://claude.ai/artifact/acme-retry-states", "artifact", "https://claude.ai/artifact/acme-retry-states", "Retry states, drawn", "The state machine Q1 is about"],
  ["acme/payments-sdk#88", "pr", "https://github.com/acme/payments-sdk/pull/88", "acme/payments-sdk#88 · Expose decline codes", "The SDK change #2141 reads"],
].map(([key, kind, url, title, why]) => ({ key, kind, url, title, why, status: null, statusTone: null, origin: "registered", by: "main-agent", firstSeen: at(30), lastSeen: at(2), checkedAt: null, spec: false })), excluded: [], counts: {}, pending: 0, workspaceId: "workspace" });

function packed(): Workspace {
  const s = (n: number, title: string, patch: Record<string, unknown>) => snapshot({ title, url: `https://github.com/acme/storefront/pull/${n}`, ...patch } as never);
  const prs = [
    pr({ key: "acme/storefront#2141", repo: "acme/storefront", number: 2141, stack: "Checkout retries", snapshot: s(2141, "Retry policy for declined card payments", { state: "MERGED" }) }),
    pr({ key: "acme/storefront#2142", repo: "acme/storefront", number: 2142, stack: "Checkout retries", parent: "acme/storefront#2141", snapshot: s(2142, "Idempotency keys for payment retries", { reviewDecision: "APPROVED" }) }),
    pr({ key: "acme/storefront#2143", repo: "acme/storefront", number: 2143, stack: "Checkout retries", parent: "acme/storefront#2142", snapshot: s(2143, "Show retry progress on the order page", { failedChecks: ["unit (checkout)"] }) }),
    pr({ key: "acme/storefront#2144", repo: "acme/storefront", number: 2144, stack: "Checkout retries", parent: "acme/storefront#2143", snapshot: s(2144, "Retry scheduler and spike alerts", { draft: true, checksPending: true }) }),
    pr({ key: "acme/storefront#2151", repo: "acme/storefront", number: 2151, stack: "Guest receipts", snapshot: s(2151, "Send the guest receipt after the retry settles", {}) }),
    pr({ key: "acme/storefront#2152", repo: "acme/storefront", number: 2152, stack: "Guest receipts", parent: "acme/storefront#2151", snapshot: s(2152, "Retry line on the guest receipt", { conflict: true }) }),
  ];
  const questions = [
    ask("Q1", "Where should retry state live while a payment waits for its next attempt?", Q1, ["Postgres: two columns", "Postgres: a separate table", "Redis sorted set", "The gateway's retries", "Keep it in memory"], 1, [{ label: "Payments data model", url: "https://docs.acme.dev/payments/data-model" }, { label: "ACME-431", url: "https://example.com/acme/issues/ACME-431" }, { card: "retry-store" }]),
    ask("Q2", "Show the retry banner to guest shoppers too?", "Guests have no order page, only the confirmation screen and email.", ["Banner on the confirmation screen", "A second email"], 0.9),
    ask("Q3", "Alert threshold for retry spikes?", "Last week's peak was 2.7%.", ["4%", "6%", "Learn it first"], 0.8),
  ];
  const ob = (id: string, title: string, status: string, afterPrs: string[] = []) => obligationSchema.parse({ id, title, status, afterPrs, evidence: status === "done" ? "docs/runbooks/payment-retries.md" : "", enable_follow_up: true, revision: 0 });
  const obligations = [ob("t1", "Write the retry runbook for support", "done"), ob("t2", "Run the idempotency-key backfill after #2142 deploys", "waiting", ["acme/storefront#2142"]),
    ob("t3", "Verify retry metrics in production", "waiting", ["acme/storefront#2144"]), ob("t4", "Update the refund macro once guest receipts ship", "waiting", ["acme/storefront#2152"])];
  const w = workspace({ title: "Retry failed card payments at checkout", goal: "ACME-412 Retry declined card payments", prs, questions, obligations } as never);
  return { ...w, spec: { url: "https://docs.acme.dev/payments/checkout-retry-spec", title: "Checkout retry spec", source: "user", at: at(40) } as never,
    shownCards: CARDS.map(([id, title, h]) => ({ id, title, updatedAt: at(h), by: "main-agent", keep: false })) as never,
    taskAgents: { "helper-1": { title: "Retry metrics dashboard", state: "working" }, "helper-2": { title: "Decline code audit", state: "idle" } },
    milestones: { "main-agent": { now: "Writing the retry scheduler", done: ["Retry policy", "Idempotency keys"], next: ["Shopper banner", "Spike alerts"], at: at(0.2) } } as never };
}
const withQ4 = (w: Workspace): Workspace => ({ ...w, questions: [...w.questions, ask("Q4", "Retry guest payments on a saved card?", "Guests have no saved cards today.", ["No", "Yes, with consent"], 0)], updatedAt: new Date(clock + 60_000).toISOString() });

export async function measure(root: string, tag: string, width: number, place: string, compact: boolean, newView = false) {
  const probe: ViewProbe = newProbe();
  (globalThis as { __viewProbe?: ViewProbe }).__viewProbe = probe;
  (globalThis as { __viewProbeRpc?: unknown }).__viewProbeRpc = { "follow.cards": () => ({ cards: viewCards(), removed: [] }), "follow.linked-items": () => linked(), "follow.updates": () => ({ version: "2.6.0", phase: { kind: "current" } }) };
  const { WorkspaceView, display } = await bundleView(root, tag);
  display?.publishDisplay?.({ enable_new_workspace_view: newView, enable_cards: true });
  const theme = { colors: new Proxy({}, { get: () => "#000" }) };
  const open = new Set<string>(["needs", "prs", "tasks", "activity", "messages", "questions"]);
  const props = (w: unknown) => ({ theme, layout: { compact }, workspace: w, folds: { isOpen: (k: string) => open.has(k), toggle: () => undefined, version: [...open].join("|") }, openSettings: () => undefined, openOverview: () => undefined, resize: null, place });
  const client = testQueryClient({ defaultOptions: { queries: { retry: false } } });
  const el = (w: unknown) => createElement(QueryClientProvider, { client }, createElement(WorkspaceView as never, props(w) as never));
  let r!: { update(el: unknown): void; unmount(): void };
  const snap = () => ({ texts: probe.texts, views: probe.views, rpcs: Object.values(probe.rpcs).reduce((a, b) => a + b, 0) });
  const diff = (a: ReturnType<typeof snap>) => { const b = snap(); return { texts: b.texts - a.texts, views: b.views - a.views, rpcs: b.rpcs - a.rpcs }; };
  const w = packed();
  let s = snap();
  await act(() => { r = create(el(w)); });
  const view = probe.layouts.filter(l => l.testID === `follow-up-view-${place}`).at(-1)!;
  await act(() => { view.onLayout({ nativeEvent: { layout: { width, height: 900, x: 0, y: 0 } } }); });
  await act(async () => { await new Promise(res => setTimeout(res, 80)); });
  const opened = diff(s);
  s = snap();
  await act(() => { r.update(el(withQ4(w))); });
  await act(async () => { await new Promise(res => setTimeout(res, 80)); });
  const asked = diff(s);
  await act(() => { r.unmount(); });
  client.clear();
  return { opened, asked };
}

if (process.argv[1]?.endsWith("view-r-cost.ts")) {
const root = process.argv[2] ?? process.cwd();
const tag = process.argv[3] ?? "view";
const on = process.argv[4] === "on";
// The tab and the side panel, as #466's probes (a phone path needs the DOM, which this renderer has none of).
for (const [width, place, compact] of [[1440, "tab", false], [440, "panel", false]] as const) {
  const m = await measure(root, `view-r-cost-${tag}-${on ? "on" : "off"}-${width}`, width, place, compact, on);
  console.log(`RESULT ${tag} | ${place} ${width} | open ${m.opened.texts} texts · ${m.opened.views} views · ${m.opened.rpcs} reads | new question ${m.asked.texts} texts · ${m.asked.views} views · ${m.asked.rpcs} reads`);
}
}

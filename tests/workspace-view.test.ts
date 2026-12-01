import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REGIONS, columnWidths, layoutFor, regionColumn } from "../shared/workspace-layout";
import { rowOpens, rowOpenSteps } from "../shared/display";

/**
 * The workspace view (invariant 135, one-workspace-view): one view in Home's pane, the side panel and the main tab,
 * its layout from its own width only. A row in Follow-up's sidebar list opens it or the chat per `open_workspace_on`.
 */
const src = (f: string) => readFile(join(import.meta.dirname, "..", f), "utf8");

test("the tier comes from width alone: dense, roomy, two columns, three columns", () => {
  assert.deepEqual(layoutFor(0), { tier: "dense", columns: 1, dense: true, steps: 5 }, "unmeasured reads as the narrowest place");
  assert.deepEqual(layoutFor(559), { tier: "dense", columns: 1, dense: true, steps: 5 });
  assert.deepEqual(layoutFor(560), { tier: "roomy", columns: 1, dense: false, steps: 6 });
  assert.deepEqual(layoutFor(760), { tier: "two", columns: 2, dense: false, steps: 8 });
  assert.deepEqual(layoutFor(1099), { tier: "two", columns: 2, dense: false, steps: 8 });
  assert.deepEqual(layoutFor(1100), { tier: "three", columns: 3, dense: false, steps: 12 });
});

test("fixed-regions: every card has one region, and a region one column per tier", () => {
  assert.equal(REGIONS.needs, "decide"); assert.equal(REGIONS.agent, "talk"); assert.equal(REGIONS.work, "check"); assert.equal(REGIONS.links, "check");
  for (const r of ["decide", "talk", "check"] as const) assert.equal(regionColumn(r, 1), 0);
  assert.deepEqual(["decide", "talk", "check"].map(r => regionColumn(r as never, 2)), [0, 0, 1], "two: decide and talk share the left");
  assert.deepEqual(["decide", "talk", "check"].map(r => regionColumn(r as never, 3)), [0, 1, 2], "three: decide, talk, check");
  // The chat and work columns keep fixed widths that leave Needs you the widest at every three-column width.
  for (const width of [1100, 1240, 1400, 1600]) { const { chat, side } = columnWidths(width); assert.ok(width - chat - side > chat, `${width}: Needs you is the widest`); }
});

test("nothing in the view picks a column by state: the regions table is the only placement", async () => {
  const panel = await src("client/panel.tsx");
  assert.doesNotMatch(panel, /placeCards|onHeight|waiting \? 1 : 0/, "no measured placement, no column that moves while something waits");
  assert.match(panel, /regionColumn\(REGIONS\[k\], lay\.columns\)/);
});

test("a row opens its workspace view by default, the chat on chat, and Cmd/Ctrl flips it", () => {
  const row = { agentId: "a1", workspaceId: "w1" };
  assert.equal(rowOpens(row, undefined, false), "view");
  assert.equal(rowOpens(row, "chat", false), "chat");
  assert.equal(rowOpens(row, "view", true), "chat");
  assert.equal(rowOpens(row, "chat", true), "view");
  assert.equal(rowOpens({ agentId: null, workspaceId: "w1" }, "chat", false), "view", "no agent: the view is all there is");
  assert.equal(rowOpens({ agentId: "a1", workspaceId: null }, "view", false), "chat", "no workspace: its chat");
  assert.equal(rowOpens({ agentId: null, workspaceId: null }, "view", false), null);
});

test("the side panel never draws the reply box, and on desktop no Chat at all", async () => {
  const card = await src("client/agent-card.tsx");
  assert.match(card, /useFold\(PANEL_FOLDS\.steps, place !== "panel"\)/);
  assert.match(card, /useMarkTimelineOnScreen\(place !== "panel" && open \? agentId : null\)/, "the panel reads, never marks");
  assert.match(card, /useChatBeside\(place === "panel" \? selected : null\) \|\| !chatShown/, "chat={false} leaves Chat out, like the chat beside");
  const panel = await src("client/panel.tsx");
  assert.match(panel, /reply=\{place !== "panel" && !dock\}/);
  assert.match(panel, /chat=\{place !== "panel" \|\| compact\}/, "the desktop side panel draws the agent rows alone; a phone keeps Chat");
});

test("no pane offers to load an agent's chat: the Overseer's reads the Chat section's way, never loading it (invariant 1)", async () => {
  const { readdir } = await import("node:fs/promises");
  const dir = join(import.meta.dirname, "..", "client");
  for (const f of await readdir(dir, { recursive: true })) {
    if (!/\.tsx?$/.test(f)) continue;
    const code = await readFile(join(dir, f), "utf8");
    assert.doesNotMatch(code, /Load recent steps|Load the conversation|Load the Chat section/i, `${f} offers to load (wake) an agent to read its steps`);
    assert.doesNotMatch(code, /\buseTail\(/, `${f} reads a tail outside useTurn`);
  }
  const home = await src("client/home.tsx");
  const pane = home.slice(home.indexOf("function OverseerPane("), home.indexOf("const short = "));
  assert.match(pane, /= useTurn\(agentId, true, 1, /, "the Overseer pane reads through useTurn (live when loaded, else its saved transcript)");
  assert.match(pane, /<TurnView turn=\{shown\} theme=\{theme\} compact=\{compact\} full \/>/, "and draws the Chat section's rows");
  assert.doesNotMatch(pane, /timeline\.(refetch|fetch)/, "never reads the daemon's timeline itself");
});

test("the Overseer pane's ask echo shows until the turn has it, capped rows included", async () => {
  const { echoed } = await import("../shared/turn");
  const turn = (text: string) => ({ rows: [{ kind: "you" as const, text }], empty: false });
  assert.equal(echoed(turn("assign reviewers"), " assign reviewers "), true);
  assert.equal(echoed(turn("assign reviewers on all…"), "assign reviewers on all ready PRs"), true);
  assert.equal(echoed(turn("something else"), "assign reviewers"), false);
  assert.equal(echoed({ rows: [], empty: true }, "assign reviewers"), false);
});

test("the retired larger view only redirects to the tab", async () => {
  const large = await src("client/large.tsx");
  assert.match(large, /openView\(workspaceId\)/);
  assert.doesNotMatch(await src("index.client.tsx"), /open-follow-up-large/);
});

test("a chat open docks Follow-up in the side panel beside it; a view open is the tab alone (invariant 135)", () => {
  const row = { agentId: "a1", workspaceId: "w1" };
  assert.deepEqual(rowOpenSteps(row, "chat", false, false), [{ kind: "agent", agentId: "a1" }, { kind: "side", workspaceId: "w1" }]);
  assert.deepEqual(rowOpenSteps(row, undefined, true, false), [{ kind: "agent", agentId: "a1" }, { kind: "side", workspaceId: "w1" }], "Cmd/Ctrl with the default");
  assert.deepEqual(rowOpenSteps(row, "view", false, false), [{ kind: "workspace", workspaceId: "w1" }, { kind: "view", workspaceId: "w1" }], "never the side panel with the tab");
  assert.deepEqual(rowOpenSteps(row, "chat", false, true), [{ kind: "agent", agentId: "a1" }], "a phone has no side panel");
  assert.deepEqual(rowOpenSteps({ agentId: "a1", workspaceId: null }, "chat", false, false), [{ kind: "agent", agentId: "a1" }]);
  assert.deepEqual(rowOpenSteps({ agentId: null, workspaceId: null }, "chat", false, false), []);
});

test("every surface that opens a row runs rowOpenSteps, and a chat open never opens the tab", async () => {
  const { readdir } = await import("node:fs/promises");
  const dir = join(import.meta.dirname, "..", "client");
  for (const f of await readdir(dir, { recursive: true })) {
    if (!/\.tsx?$/.test(f)) continue;
    const code = await readFile(join(dir, f), "utf8");
    assert.doesNotMatch(code, /\browOpens\(/, `${f} decides where a row opens without rowOpenSteps`);
  }
  for (const f of ["client/sidebar-view.tsx", "client/home.tsx"]) {
    const code = await src(f);
    assert.match(code, /\browOpenSteps\(/, `${f} plans its opens with rowOpenSteps`);
    assert.match(code, /\brunOpenSteps\(/, `${f} runs them with runOpenSteps`);
  }
  assert.doesNotMatch(await src("client/home.tsx"), /setTimeout\(\(\) => deps\.openPanel\(id\)/, "Home's chat open no longer opens the tab beside it");
  const index = await src("index.client.tsx");
  assert.match(index, /const dockSide = \(workspaceId: string\) => client\.openPanel\(PANEL, \{ workspaceId, location: "explorer" \}\)/);
  // Open chat, wherever it's offered, runs the chat plan (openRowChat), never the agent alone. 2.6.0-beta.12: the workspace
  // view's More (Home's pane menu) opened the chat with `openAgent`, so it never docked, while the harness checked Open.
  for (const f of await readdir(dir, { recursive: true })) {
    if (!/\.tsx?$/.test(f)) continue;
    const code = await readFile(join(dir, f), "utf8");
    for (const m of code.matchAll(/useRowMenu\(\{[^\n]*?openFull: ([^,]+(?:\([^)]*\))?[^,]*),/g)) assert.doesNotMatch(m[1], /openAgent/, `${f}: the row menu's Open chat opens the chat alone`);
    for (const line of code.split("\n").filter(l => /label: "Open chat"/.test(l))) assert.doesNotMatch(line, /openAgent\(/, `${f}: an Open chat opens the chat alone`);
  }
  const panel = await src("client/panel.tsx");
  assert.match(panel, /<PanelMore [^>]*openChat=\{navigation \? row => openRowChat\(/, "the workspace view's More opens chats through openRowChat");
  assert.match(panel, /label: "Open chat", onPress: \(\) => openRowChat\(/, "the tab's Open chat runs the chat plan");
  assert.match(await src("client/home.tsx"), /<WorkspaceView [^\n]*\n[^\n]*dockSide=\{deps\.dockSide\}/, "Home's pane gets the dock");
  assert.equal((index.match(/dockSide=\{dockSide\}/g) ?? []).length, 2, "the side panel and the tab get the dock");
});

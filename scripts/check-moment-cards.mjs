// Renders Follow-up's moment cards (invariant 195) in an isolated Paseo daemon's web UI: a card shown (live, and one
// removed since), a question asked (waiting, answered) and a question asked in chat (asking, answered). The state is
// real: the agent enrolls, shows cards, asks and notes through Follow-up's RPCs, then a replayed turn carries those
// calls with the results Follow-up gave. Desktop 1440 and a 390x844 phone, light and dark; then the taps with the new
// workspace view on (the reader at the question or card: side panel, tab, phone). All data is fictional.
// Usage: node scripts/check-moment-cards.mjs [--pack <paseo-follow-up.tgz>] [--out <dir>]
// Needs PLAYWRIGHT_CORE (a playwright-core directory) and CHROMIUM (a Chromium/headless-shell binary). Run it through harness-slot.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { openSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createPaseoApi } from "@getpaseo/client";
import { harness, spawnDaemon } from "./harness.mjs";
import { harnessEnv, harnessConfig } from "./harness-env.mjs";
import { launchBrowser } from "./harness-browser.mjs";
await harness();
const exec = promisify(execFile);
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const out = resolve(arg("--out", "docs/evidence/moment-cards"));
const root = await fs.mkdtemp(join(tmpdir(), "follow-moment-cards-"));
const home = join(root, "home"); const plugin = join(root, "plugin"); const fixture = join(root, "fixture"); const repo = join(root, "acme-billing");
await Promise.all([home, plugin, fixture, out, repo].map(p => fs.mkdir(p, { recursive: true })));
const net = createServer(); await new Promise(r => net.listen(0, "127.0.0.1", r)); const port = net.address().port; await new Promise(r => net.close(r));
const url = `ws://127.0.0.1:${port}/ws`;
// Paseo's own first-run screen is done too.
const INIT = () => { try { localStorage.setItem("@paseo:onboarding", JSON.stringify({ completedAt: "2026-03-04T09:00:00.000Z" })); } catch {} };
const until = async (what, check, tries = 120) => { for (let i = 0; ; i++) { try { if (await check()) return; } catch {} if (i >= tries) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 500)); } };
let daemon; let client; let context;
// Paseo folds a finished turn into a summary line: open each one, like a person would.
const unfold = async page => {
  await page.getByText("week over week", { exact: false }).first().waitFor({ timeout: 30000 }).catch(() => {});
  // Its summary line names the turn's calls; with the follow-on calls folded only the routine sync is left to name.
  await page.getByText(/^Follow sync workspace$/).first().click({ timeout: 30000 }).catch(() => {});
};
try {
  await fs.writeFile(join(home, "config.json"), JSON.stringify(harnessConfig({ port, webUi: true })));
  const pack = arg("--pack") ? resolve(arg("--pack")) : join(root, JSON.parse((await exec("npm", ["pack", "--json", "--pack-destination", root], { timeout: 120000 })).stdout)[0].filename);
  await exec("tar", ["-xzf", pack, "--strip-components=1", "-C", plugin]);
  await fs.writeFile(join(fixture, "paseo-plugin.json"), JSON.stringify({ id: "followup-fixture", requirements: { paseo: ">=0.11.0" } }));
  await fs.writeFile(join(fixture, "index.server.ts"), await fs.readFile("scripts/fixture-provider.ts", "utf8"));
  const env = harnessEnv(root, { home, set: { PASEO_DAEMON_URL: url, PASEO_RELAY_ENABLED: "false", PASEO_WEB_UI_ENABLED: "true" } });
  const cli = async (...args) => JSON.parse((await exec("paseo", ["--home", home, "--json", ...args], { env, timeout: 120000, maxBuffer: 1 << 20 })).stdout);
  daemon = spawnDaemon(["daemon", "run", "--home", home], { env, stdio: ["ignore", openSync(join(root, "daemon.log"), "a"), openSync(join(root, "daemon.log"), "a")] });
  for (let i = 0; ; i++) { try { await cli("workspace", "ls"); break; } catch { assert.equal(daemon.exitCode, null, "isolated daemon exited"); if (i > 80) throw new Error("daemon did not start"); await new Promise(r => setTimeout(r, 250)); } }
  await cli("plugin", "install", fixture); await cli("plugin", "install", plugin);
  client = new DaemonClient({ url, clientId: "follow-moment-cards", clientType: "cli", reconnect: { enabled: false }, suppressSendErrors: true }); await client.connect();
  const api = createPaseoApi(client);
  const w = await api.workspaces.create({ title: "Charge retries", source: { kind: "directory", path: repo } });
  const agent = await w.agents.create({ config: { provider: "followup-fixture/fixture", model: "fixture", modeId: "default" }, title: "Retry backoff" });
  const call = (method, input) => client.invokePluginRpc("follow-up", method, { agentId: agent.id, ...input });
  await until("Follow-up's worker", async () => { await call("follow.enroll", { goal: "APP-142 Retry failed charges with backoff" }); return true; });
  // Setup is done, so its popup doesn't cover the chat.
  await client.invokePluginRpc("follow-up", "follow.set-onboarding", { action: "finish" }).catch(() => {});

  // The real state each card reads live.
  const plot = { id: "retry-latency", title: "Retry latency, last 24 h", blocks: [{ type: "text", md: "p95 retry delay 41 s, down from 3 min." }] };
  const shownPlot = await call("follow.show", plot);
  const draft = { id: "rollout-notes", title: "Rollout notes (draft)", blocks: [{ type: "text", md: "Ship behind the retry flag." }] };
  const shownDraft = await call("follow.show", draft);
  await call("follow.show", { id: "rollout-notes", remove: true });
  const ceiling = { title: "Retry ceiling for soft declines", question: "Cap retries at 5 or 8 before the dunning email?", options: [{ letter: "A", label: "Cap at 5" }, { letter: "B", label: "Cap at 8" }], recommend: "B" };
  const askedOpen = await call("follow.ask-question", ceiling);
  const jitter = { title: "Add jitter to the backoff", question: "Add full jitter, or keep the fixed schedule?", options: [{ letter: "A", label: "Full jitter" }, { letter: "B", label: "Fixed schedule" }], recommend: "A" };
  const askedDone = await call("follow.ask-question", jitter);
  await client.invokePluginRpc("follow-up", "follow.answer-question", { workspaceId: askedDone.workspaceId, questionId: askedDone.question.id, choice: "A", words: "Full jitter, so a regional outage doesn't retry in lockstep.", action: "copy" });
  const why = "Why do we cap retries at all instead of retrying until the card works?";
  const notedDone = await call("follow.note-question", { question: why });
  await call("follow.context-reply", { requestId: notedDone.requestId, text: "Unbounded retries hit the card network's velocity limits and can flag the merchant, so a cap keeps the account in good standing." });
  const how = "How will we know the new schedule recovers more charges?";
  const notedOpen = await call("follow.note-question", { question: how });

  let n = 0;
  const tool = (leaf, input, result) => ({ id: `m-${++n}`, type: "tool_call", callId: `m-call-${n}`, name: `mcp__paseo__follow_${leaf}`, status: "completed", error: null, detail: { type: "unknown", input, output: { output: result } } });
  const say = text => ({ id: `m-${++n}`, type: "assistant_message", text });
  const turn = [
    say("I'll chart the retry latency first."),
    tool("sync_workspace", { summary: "Backoff schedule drafted" }, { ok: true }), // routine: Paseo's own grouped call
    tool("show_card", plot, shownPlot),
    tool("show_card", { ...plot, title: "Retry latency, last 24 h" }, shownPlot), // a re-show: folds into the card
    tool("show_card", draft, shownDraft),
    tool("show_card", { id: "rollout-notes", remove: true }, { workspaceId: shownDraft.workspaceId, id: "rollout-notes", shown: false, removed: true, blocks: 0, bytes: 0, notes: [] }),
    tool("note_question", { question: why }, notedDone),
    say("Unbounded retries hit the card network's velocity limits, so a cap keeps the account in good standing."),
    tool("context_reply", { requestId: notedDone.requestId, text: "…" }, { ok: true }), // folds into the note card
    tool("ask_question", ceiling, askedOpen),
    tool("ask_question", jitter, askedDone),
    tool("note_question", { question: how }, notedOpen),
    say("I'll compare recovered charges week over week once it ships."),
  ];
  await fs.writeFile(join(home, "fixture-chat.json"), JSON.stringify(turn));
  await client.sendMessage(agent.id, "Fixture: chat — retry backoff, show me where it stands", { messageId: "fixture-moments" });
  await until("the replayed turn", async () => (await client.fetchAgentTimeline(agent.id, { projection: "canonical", limit: 100 })).entries.some(e => e.item.type === "assistant_message" && /week over week/.test(e.item.text)));

  const { chromium } = createRequire(join(process.env.PLAYWRIGHT_CORE, "package.json"))("playwright-core");
  const browser = await launchBrowser(chromium, { executablePath: process.env.CHROMIUM, headless: true });
  const report = [];
  for (const [form, viewport] of [["desktop", { width: 1440, height: 1000 }], ["phone", { width: 390, height: 844 }]]) for (const scheme of ["light", "dark"]) {
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: scheme, deviceScaleFactor: 2 });
    const errors = []; context.on("weberror", e => errors.push(String(e.error())));
    await context.addInitScript(INIT);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.getByText("Charge retries", { exact: true }).first().click({ timeout: 30000 }).catch(async error => { await page.screenshot({ path: join(out, `${form}-${scheme}-failed-open.png`) }); throw error; });
    await page.setViewportSize(viewport);
    // A finished turn folds into its summary line; open it like a person would.
    await unfold(page);
    await page.getByText("Retry latency, last 24 h", { exact: true }).first().waitFor({ timeout: 30000 }).catch(async error => { await page.screenshot({ path: join(out, `${form}-${scheme}-failed.png`) }); throw error; });
    // The live words arrive with the stores' first read.
    await page.getByText("Waiting for you", { exact: true }).first().waitFor({ timeout: 30000 });
    await page.waitForTimeout(1500);
    const count = re => page.evaluate(src => [...document.querySelectorAll("body *")].filter(n => n.children.length === 0 && new RegExp(src).test(n.textContent ?? "")).length, re.source);
    const facts = {
      cards: await count(/^Agent card · in Follow-up$/), removed: await count(/^Agent card · removed from Follow-up$/),
      waiting: await count(/^Waiting for you$/), answered: await count(/^Answered$/), asking: await count(/^Asking$/),
      overflow: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      // One item per moment: no bare Follow-up row beside a card that already says it.
      bare: await count(/^(Follow |follow_)?(show[ _]card|context[ _]reply|note[ _]question|ask[ _]question)$/i),
      group: await page.evaluate(() => [...document.querySelectorAll("body *")].filter(n => n.children.length === 0 && /\b(sync|tool|call)/i.test(n.textContent ?? "") && (n.textContent ?? "").length < 60).map(n => n.textContent)),
    };
    assert.equal(facts.cards, 1, `${form} ${scheme}: the re-shown card draws once`);
    assert.equal(facts.removed, 1, `${form} ${scheme}: the removed card says so`);
    // The turn's end keeps the agent's reply as each chat question's answer, so both read Answered (Asking: unit tests).
    assert.equal(facts.waiting, 1); assert.equal(facts.asking, 0);
    assert.equal(facts.answered, 3, `${form} ${scheme}: the answered question and both chat questions`);
    assert.equal(facts.overflow, false, `${form} ${scheme}: no horizontal overflow`);
    assert.equal(facts.bare, 0, `${form} ${scheme}: follow-on calls fold into their cards`);
    const shoot = async (name, anchor) => { await page.getByText(anchor, { exact: true }).first().scrollIntoViewIfNeeded(); await page.mouse.move(0, 0); await page.waitForTimeout(300); await page.screenshot({ path: join(out, `moments-${form}-${scheme}-${name}.png`) }); };
    if (form === "desktop") {
      // The whole turn fits: one shot from its first line, so the last card sits clear of the composer's pills.
      await page.getByText(/^Follow sync workspace$/).first().evaluate(n => n.scrollIntoView({ block: "start" })); await page.mouse.move(0, 0); await page.waitForTimeout(500);
      const clear = await page.evaluate(() => { const last = [...document.querySelectorAll("body *")].find(n => n.children.length === 0 && /week over week/.test(n.textContent ?? "")); const pill = [...document.querySelectorAll("body *")].find(n => n.children.length === 0 && n.textContent === "Send answer"); return !!last && !!pill && last.getBoundingClientRect().bottom < pill.getBoundingClientRect().top; });
      assert.ok(clear, `desktop ${scheme}: the turn's last line sits above the Send answer pill`);
      await page.screenshot({ path: join(out, `moments-desktop-${scheme}.png`) });
    } else {
      await shoot("cards", "Retry latency, last 24 h");
      // The question cards centred, the last of them clear of the composer's pills.
      await page.getByText("Retry ceiling for soft declines", { exact: true }).first().evaluate(n => n.scrollIntoView({ block: "center" })); await page.mouse.move(0, 0); await page.waitForTimeout(500);
      await page.screenshot({ path: join(out, `moments-phone-${scheme}-questions.png`) });
    }
    report.push({ form, scheme, facts, errors });
    await context.close(); context = null;
  }
  // A tap opens the thing: the waiting question opens the workspace's Follow-up view docked beside the chat, with it in
  // Needs you (desktop light).
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: "light", deviceScaleFactor: 2 });
  await context.addInitScript(INIT);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByText("Charge retries", { exact: true }).first().click({ timeout: 30000 });
  await unfold(page);
  await page.getByText("Waiting for you", { exact: true }).first().click({ timeout: 30000 });
  await until("the question in the docked Follow-up view", async () => await page.getByText("Retry ceiling for soft declines", { exact: true }).filter({ visible: true }).count() >= 2, 40);
  await page.getByText(/^Follow sync workspace$/).first().evaluate(n => n.scrollIntoView({ block: "start" })); await page.mouse.move(0, 0);
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(out, "moments-desktop-light-opened-question.png") });
  await context.close(); context = null;

  // The new workspace view (Display enable_new_workspace_view on): a tap opens its reader at the question's or the
  // card's row; a chat question has no Your questions there, so its card is words only. Side panel (docked, 1440),
  // the tab (1440, docking off) and the phone (390), light and dark.
  const display = async values => { const plan = await call("follow.agent-act", { tool: "set_display", args: { values } }); if (plan.planId) await call("follow.agent-act", { tool: "set_display", args: { values, confirm: true, planId: plan.planId } }); };
  await display({ enable_new_workspace_view: true });
  const reader = page => page.locator('[data-testid="follow-up-reader"]').filter({ visible: true });
  const tapIn = async (where, scheme, viewport, anchor, name, expect) => {
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: scheme, deviceScaleFactor: 2 });
    const errors = []; context.on("weberror", e => errors.push(String(e.error())));
    await context.addInitScript(INIT);
    const p = await context.newPage();
    await p.goto(`http://127.0.0.1:${port}/`);
    await p.getByText("Charge retries", { exact: true }).first().click({ timeout: 30000 });
    await p.setViewportSize(viewport);
    await unfold(p);
    await p.getByText("Waiting for you", { exact: true }).first().waitFor({ timeout: 30000 });
    await p.waitForTimeout(1000);
    if (name === "chat") {
      // Words only: the chat question's card has no link role with the new view on.
      const links = await p.getByRole("link", { name: /Why do we cap retries/ }).count();
      assert.equal(links, 0, `${where} ${scheme}: a chat question is words only in the new view`);
      // and its line never names a place the new view doesn't have.
      assert.equal(await p.getByText(/Your questions/).count(), 0, `${where} ${scheme}: no chat card names Your questions in the new view`);
      assert.equal(await p.getByText("Your question · answered in this chat", { exact: true }).count(), 2, `${where} ${scheme}: both chat questions say where the answer is`);
    } else {
      await p.getByText(anchor, { exact: true }).first().click({ timeout: 30000 });
      await until(`${where} ${scheme}: the reader at ${expect}`, async () => (await reader(p).getByText(expect, { exact: false }).count()) > 0, 40);
      // Narrow surfaces name the row's section: the card's own row, not the overview.
      if (where !== "tab") await until(`${where} ${scheme}: the reader on its ${name} row`, async () => (await reader(p).getByText(name === "card" ? /^Cards · / : /^Needs you · /).count()) > 0, 20);
    }
    await p.mouse.move(0, 0); await p.waitForTimeout(800);
    await p.screenshot({ path: join(out, `moments-view-r-${where}-${scheme}-${name}.png`) });
    assert.deepEqual(errors, [], `${where} ${scheme} ${name}: no page errors`);
    await context.close(); context = null;
  };
  for (const scheme of ["light", "dark"]) {
    await tapIn("panel", scheme, { width: 1440, height: 1000 }, "Waiting for you", "question", "Cap retries at 5 or 8");
    await tapIn("panel", scheme, { width: 1440, height: 1000 }, "Retry latency, last 24 h", "card", "p95 retry delay 41 s");
    await tapIn("panel", scheme, { width: 1440, height: 1000 }, null, "chat");
    await tapIn("phone", scheme, { width: 390, height: 844 }, "Waiting for you", "question", "Cap retries at 5 or 8");
    await tapIn("phone", scheme, { width: 390, height: 844 }, "Retry latency, last 24 h", "card", "p95 retry delay 41 s");
  }
  await display({ enable_dock_beside_chat: false });
  for (const scheme of ["light", "dark"]) await tapIn("tab", scheme, { width: 1440, height: 1000 }, "Waiting for you", "question", "Cap retries at 5 or 8");
  await browser.close();
  console.log(JSON.stringify({ out, report }, null, 2));
} finally {
  await context?.close().catch(() => {}); await client?.close().catch(() => {});
  if (daemon && daemon.exitCode === null) { daemon.kill("SIGTERM"); await new Promise(r => setTimeout(r, 1500)); if (daemon.exitCode === null) daemon.kill("SIGKILL"); }
  await fs.rm(root, { recursive: true, force: true });
}

// fresh-installs-start-ranker-off: AI priority (the ranker) starts off on a fresh install and keeps its value on an
// upgrade. Unset is the install's default; a value the developer or an agent saved always wins. Setup shows it with its
// switch and cost (SETUP_JOBS), so turning it on there is one click. Fixtures are fictional.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { displayPreferences, rankerEnabled } from "../shared/display";
import { SETUP_JOBS } from "../shared/job-rows";

const src = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("a fresh install starts with AI priority off; an upgrade keeps it on; a saved value always wins", () => {
  const unset = displayPreferences.schema.parse({});
  assert.equal(unset.enable_ranker, undefined, "no default written into the document, so upgrades read their own");
  assert.equal(rankerEnabled(unset, "fresh"), false, "fresh install: off");
  assert.equal(rankerEnabled(unset, "existing"), true, "upgrade: on, as before");
  assert.equal(rankerEnabled(unset, null), true, "unknown install counts as an upgrade (invariant 7)");
  assert.equal(rankerEnabled(displayPreferences.schema.parse({ enable_ranker: true }), "fresh"), true, "turned on in setup or Settings");
  assert.equal(rankerEnabled(displayPreferences.schema.parse({ enable_ranker: false }), "existing"), false);
});

test("every reader goes through rankerEnabled with the install kind: the ranker, the provider checks, Settings and setup, agents", async () => {
  const server = await src("index.server.ts");
  assert.match(server, /const rankerOn = async \(\) => rankerEnabled\(await inboxSettings\(\), await installKind\(\)\);/);
  assert.match(server, /if \(rankerEnabled\(on, await onboarding\.init\(\)\.then\(f => f\.install, \(\) => null\)\)\) add\(roles\.ranker\.provider, "AI priority"\);/);
  assert.match(server, /installKind: \(\) => onboarding\.init\(\)\.then\(f => f\.install, \(\) => null\)/, "display_settings reports the effective value");
  assert.doesNotMatch(server, /enable_ranker !== false/, "no reader treats unset as on");
  assert.match(await src("client/job-rows.tsx"), /const install = useOnboarding\(\)\.data\?\.install \?\? null;/, "the same read setup uses");
  assert.match(await src("client/job-rows.tsx"), /field === "enable_ranker" \? rankerEnabled\(display\.values, install\)/);
  assert.match(await src("server/agent-actions.ts"), /enable_ranker: rankerEnabled\(current\.values/);
  assert.ok(SETUP_JOBS.includes("ranker"), "setup shows it with its switch and cost");
});

test("Ask agents to state what they need stays on by default, and both surfaces say what it costs since #495", async () => {
  const { BRIEF_NUDGE_HINT } = await import("../shared/display");
  assert.equal(displayPreferences.schema.parse({}).enable_brief_nudge !== false, true, "on unless turned off");
  for (const f of ["client/display.tsx", "client/onboarding.tsx"]) {
    const ui = await src(f);
    assert.match(ui, /label="Ask agents to state what they need"[^\n]*\n?[^\n]*hint=\{BRIEF_NUDGE_HINT\}/, `${f}: the one copy`);
    assert.doesNotMatch(ui, /only get the instruction/);
  }
  // Every provider is asked now (Claude Code and Codex at the turn's end, the rest by one message), and only when skipped.
  assert.match(BRIEF_NUDGE_HINT, /only when it skipped that/);
  assert.match(BRIEF_NUDGE_HINT, /Claude Code and Codex/);
  assert.match(BRIEF_NUDGE_HINT, /other providers get one message/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

/**
 * A test waits on an event, never on time (`a-test-waits-on-the-event`, docs/testing.md#waiting-in-tests). A fixed
 * sleep before reading what async work saved, or a poll that gives up after a few hundred milliseconds, passes on an
 * idle machine and fails under CI load (2026-12-01: agent-commands' "a slow Paseo never holds the reply" waited 20 ms
 * for a save, CI run 46320285886). Wait with `until` (tests/support/until.ts), or join the work's own promise.
 *
 * What stays is a ratchet: each file's fixed waits are counted, with why time itself is the point there. A new one
 * fails until it waits on the event or is listed here with its reason; removing one fails until its count comes down.
 */
const KEPT: Record<string, { count: number; why: string }> = {
  "about.test.ts": { count: 1, why: "a fake AI runner takes 10 ms so concurrent runs overlap (the peak is measured)" },
  "ack-ratchet.test.ts": { count: 1, why: "a dependency that answers in 5 ms is the fast case the ratchet times" },
  "agent-hooks.test.ts": { count: 1, why: "5 ms between hook runs so their millisecond stamps differ" },
  "brief.test.ts": { count: 2, why: "a permission answered inside a 40 ms fake read (the race under test), and a stamp 1 ms past the last" },
  "catch-up-dictation.test.ts": { count: 2, why: "flushes the native stand-in's renders inside act; nothing async is awaited past them" },
  "chat-keeps.test.ts": { count: 1, why: "zero-delay turns to flush renders (counted only for the loop)" },
  "disclosure-beside-itself.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "discovery-noop.test.ts": { count: 1, why: "mtime resolution: the check is that the file is not rewritten" },
  "dismiss-everywhere.test.ts": { count: 2, why: "flushes the native stand-in's renders inside act" },
  "dismiss-question.test.ts": { count: 2, why: "flushes the native stand-in's renders inside act" },
  "feeds.test.ts": { count: 3, why: "a 50 ms debounce: the check is that writes inside it make one change (nothing should happen)" },
  "github-rate-limit.test.ts": { count: 1, why: "a fake request takes 5 ms so concurrent ones overlap (the peak is measured)" },
  "harness.test.ts": { count: 3, why: "its own deadline poll, and two windows where nothing may happen" },
  "more-context-everywhere.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "new-dialog.test.ts": { count: 9, why: "flushes renders inside act, a keystroke debounce, and a window where a hung read must not end the polling" },
  "new-settings.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "outside-run-hook.test.ts": { count: 3, why: "mtime resolution between run-file writes, and the turn start's print settling" },
  "optimistic-answers.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "own-answer-sent.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "answer-draft-kept.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "one-question-block.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "paged-lists.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "phone-tab.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "pr-stats-records.test.ts": { count: 1, why: "a fake disk write takes 80 ms so a read lands during it" },
  "pr-workflow.test.ts": { count: 1, why: "a window where removal must not finish while the writer is held in fsync" },
  "put-in-chat.test.ts": { count: 1, why: "a fake composer reveals itself 5 ms late (the case under test)" },
  "reviewers-click.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "scopes.test.ts": { count: 1, why: "mtime resolution: the check is that the file is not rewritten" },
  "source-line-says-something.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "store-writes.test.ts": { count: 6, why: "its own deadline poll, mtime resolution, and windows where no write may happen yet" },
  "unsent-images.test.ts": { count: 1, why: "flushes the native stand-in's renders inside act" },
  "updater.test.ts": { count: 1, why: "a window where a rolled-back update must not install" },
  "wait-jobs.test.ts": { count: 4, why: "deadline polls on a real child process, and a running job given time before it is signalled" },
  "wait.test.ts": { count: 1, why: "a wait left running before teardown (teardown is what's checked)" },
  "worker-lock.test.ts": { count: 1, why: "a lock wait left running before close (close is what's checked)" },
};

const SLEEP = /new Promise\(\s*\(?(\w+)\)?\s*=>\s*setTimeout\(\s*\1\s*,\s*([0-9_]+)\s*\)\s*\)|\bsleep\(\s*([0-9_]+)\s*\)/g;
const POLL = /for\s*\(\s*let\s+\w+\s*=\s*0\s*;[^;]*\w+\s*<\s*[0-9_]+[^;]*;[^)]*\)\s*\{?\s*await\b[^\n]*setTimeout/g;

export function fixedWaits(source: string): number {
  let n = 0;
  for (const m of source.matchAll(SLEEP)) if (Number((m[2] ?? m[3]).replace(/_/g, "")) > 0) n++;
  return n + [...source.matchAll(POLL)].length;
}

test("a-test-waits-on-the-event: the detector sees a fixed sleep and a bounded poll, not a zero-delay turn", () => {
  assert.equal(fixedWaits("await new Promise(res => setTimeout(res, 20));"), 1);
  assert.equal(fixedWaits("await sleep(15);"), 1);
  assert.equal(fixedWaits("for (let i = 0; f.sends.length === 0 && i < 40; i++) await new Promise(r => setTimeout(r, 0));"), 1);
  assert.equal(fixedWaits("await new Promise(r => setTimeout(r, 0)); await until(() => done, \"done\");"), 0);
});

test("a-test-waits-on-the-event: no test waits a fixed time for async work, except the listed cases", () => {
  const dir = new URL("./", import.meta.url);
  const found: Record<string, number> = {};
  for (const file of readdirSync(dir).filter(f => f.endsWith(".ts") && f !== "fixed-waits.test.ts")) {
    const n = fixedWaits(readFileSync(new URL(file, dir), "utf8"));
    if (n) found[file] = n;
  }
  const problems: string[] = [];
  for (const [file, n] of Object.entries(found)) {
    const kept = KEPT[file]?.count ?? 0;
    if (n > kept) problems.push(`${file}: ${n} fixed waits, ${kept} listed. Wait on the event (tests/support/until.ts), or list why time is the point`);
  }
  for (const [file, { count }] of Object.entries(KEPT)) {
    if ((found[file] ?? 0) < count) problems.push(`${file}: ${found[file] ?? 0} fixed waits now, ${count} listed. Lower its count`);
  }
  assert.deepEqual(problems, []);
});

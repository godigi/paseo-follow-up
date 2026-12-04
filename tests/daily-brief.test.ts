// The daily brief (invariant 197, the-brief-is-one-model): one pure model for Home's brief pane and `daily_brief`.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TODAY_MAX, dailyBrief, dayHeadline, dayLine, type BriefMeetingInput } from "../shared/daily-brief";
import { parseEvents } from "../shared/brief-sources";
import { dailyBriefRpc } from "../shared/contracts";
import type { Workstream } from "../shared/home";
import type { NobodyNeed } from "../shared/nobody";

const TZ = "UTC";
// Tuesday 2026-12-01, 08:42 UTC.
const NOW = Date.parse("2026-12-01T08:42:00Z");
const at = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00Z`;
const meeting = (title: string, from: string, to?: string): BriefMeetingInput => ({ title, start: at(from), end: to ? at(to) : null, url: null });
const row = (key: string, patch: Partial<Workstream> = {}) => ({ key, agentId: key.replace(/^\w+:/, ""), workspaceId: `w-${key}`, title: key, line: "", word: null, pr: null, project: null, ...patch }) as Workstream;
const model = (needs: Workstream[]) => ({ groups: [{ id: "needs", items: needs }, { id: "running", items: [row("agent:busy")] }, { id: "waiting", items: [row("agent:w1"), row("agent:w2")] }] }) as never;
const pane = { headline: "Start with acme-billing. The agent is waiting on your answer.", cleared: "2 PRs merged", away: { count: 3, top: [] } };
const nobody = (key: string): NobodyNeed => ({ key, title: "Invoice export times out", url: null, due: null, raisedTo: 1, at: at("06:00"),
  reasons: [{ from: "queue", line: "Raised Low → Urgent", source: "Linear queue", note: null }] });

test("the day line places today's meetings, merges overlaps and finds the open stretches", () => {
  const d = dayLine([meeting("Standup", "09:00", "09:15"), meeting("Pricing review", "10:30", "12:00"), meeting("Pairing", "11:30", "12:30"),
    meeting("Demo", "16:00"), { title: "Tomorrow's sync", start: at("09:00", "2026-12-02"), end: null, url: null }, { title: "Holiday", start: "2026-12-01", url: null }], NOW, TZ);
  assert.deepEqual(d.meetings.map(m => [m.title, m.time]), [["Standup", "09:00"], ["Pricing review", "10:30"], ["Pairing", "11:30"], ["Demo", "16:00"]],
    "another day's meeting and an all-day event are not on today's line");
  assert.equal(d.meetings.at(-1)!.to - d.meetings.at(-1)!.from, 30, "a meeting with no end reads as half an hour");
  assert.deepEqual([d.from, d.to], [8 * 60, 19 * 60]);
  assert.equal(d.now, 8 * 60 + 42);
  assert.deepEqual(d.open, [{ from: 8 * 60, to: 9 * 60 }, { from: 9 * 60 + 15, to: 10 * 60 + 30 }, { from: 12 * 60 + 30, to: 16 * 60 }, { from: 16 * 60 + 30, to: 19 * 60 }],
    "overlapping meetings leave one gap; a gap under an hour isn't open");
  assert.deepEqual(d.longest, { from: 12 * 60 + 30, to: 16 * 60 }, "the line marks the longest stretch still ahead");
  const late = dayLine([meeting("Standup", "09:00", "09:15"), meeting("Review", "14:00", "15:00")], Date.parse("2026-12-01T12:30:00Z"), TZ);
  assert.deepEqual(late.longest, { from: 15 * 60, to: 19 * 60 }, "a stretch already half gone counts from now");
});

test("the window widens for an early or late meeting", () => {
  const d = dayLine([meeting("Early call", "06:30", "07:00"), meeting("Late call", "20:00", "20:45")], NOW, TZ);
  assert.deepEqual([d.from, d.to], [6 * 60, 21 * 60]);
});

test("the headline says the day's shape in one sentence, and never commands", () => {
  const h = (ms: BriefMeetingInput[]) => dayHeadline(dayLine(ms, NOW, TZ));
  assert.equal(h([]), "No meetings today. The whole day is yours.");
  assert.equal(h([meeting("Retro", "14:00", "15:00")]), "One meeting today, Retro at 14:00. The rest is open.");
  assert.equal(h([meeting("Standup", "09:00", "09:15"), meeting("Pricing", "10:30", "11:30")]), "2 meetings before 11:30, then the day is yours.");
  assert.equal(h([meeting("Review", "13:00", "14:00"), meeting("Demo", "16:00", "16:30")]), "Open until 13:00, then 2 meetings.");
  assert.equal(h([meeting("Standup", "09:00", "09:15"), meeting("Review", "14:00", "15:00")]), "2 meetings; 09:15 – 14:00 is the longest open stretch.");
  assert.equal(h(["09:00", "10:00", "11:00", "13:00", "14:00", "15:00"].map(t => meeting(`M${t}`, t, `${t.slice(0, 2)}:50`))), "A full day: 6 meetings, about 5 hours of them.");
});

test("once the day has started the headline counts from now: what's on, what's next, or nothing more", () => {
  const ms = [meeting("Standup", "09:00", "09:15"), meeting("Pricing review", "11:00", "12:00"), meeting("Platform sync", "16:30", "17:00")];
  const h = (iso: string) => dayHeadline(dayLine(ms, Date.parse(iso), TZ));
  assert.equal(h("2026-12-01T08:00:00Z"), "3 meetings; 12:00 – 16:30 is the longest open stretch.", "before the first meeting: the day's shape");
  assert.equal(h("2026-12-01T11:20:00Z"), "In Pricing review until 12:00, then Platform sync at 16:30.");
  assert.equal(h("2026-12-01T13:00:00Z"), "Free until 16:30, then Platform sync.");
  assert.equal(h("2026-12-01T16:40:00Z"), "In Platform sync until 17:00. No more meetings after it.");
  assert.equal(h("2026-12-01T18:00:00Z"), "No more meetings today.");
});

test("the list is Needs you in Home's order, issues nobody's on first, capped, each line with where it goes and its tool", () => {
  const needs = [row("agent:a", { title: "acme-billing", word: "Question", line: "Retry the webhook on 5xx?" }),
    row("agent:b", { title: "acme-search", word: "Merge", line: "Approved, checks green", pr: { label: "#812" } as never }),
    ...Array.from({ length: 8 }, (_, i) => row(`agent:x${i}`, { word: "Finished" }))];
  const b = dailyBrief({ model: model(needs), pane, nobody: [nobody("ACME-142")], meetings: null, now: NOW, timeZone: TZ });
  assert.equal(b.today.length, TODAY_MAX);
  assert.equal(b.more, 1 + needs.length - TODAY_MAX);
  assert.deepEqual(b.today.slice(0, 3).map(i => [i.id, i.tool, i.where]), [["issue:ACME-142", "dispatch", "Start…"], ["agent:a", "answer_question", "Open"], ["agent:b", "merge", "#812"]]);
  assert.deepEqual(b.today[0].open, { kind: "issue", key: "ACME-142", url: null });
  assert.deepEqual(b.today[1].open, { kind: "row", key: "agent:a" }, "a Needs-you line opens Home's own row");
  assert.equal(b.today[1].why, "Question · Retry the webhook on 5xx?");
  assert.equal(b.today[3].tool, "sign_off");
  assert.ok(!b.today.some(i => i.id === "agent:busy"), "only Needs you is listed");
  assert.deepEqual(b.sorted, { cleared: "2 PRs merged", away: 3, waiting: 2 }, "waiting is a count of Home's Waiting on others group, not its rows again");
  assert.deepEqual(b.today.slice(0, 3).map(i => i.section), [null, "needs", "work"], "each line names the workspace view section it is about");
});

test("with no calendar read today there is no day line and the headline is Home's", () => {
  const b = dailyBrief({ model: model([]), pane, nobody: [], meetings: null, now: NOW, timeZone: TZ });
  assert.equal(b.day, null);
  assert.equal(b.headline, pane.headline);
  const c = dailyBrief({ model: model([]), pane, nobody: [], meetings: [], now: NOW, timeZone: TZ });
  assert.equal(c.headline, "No meetings today. The whole day is yours.");
});

test("a calendar reply keeps each meeting's end (JSON and text replies)", () => {
  const json = JSON.stringify({ events: [{ summary: "Standup", start: { dateTime: "2026-12-01T09:00:00Z" }, end: { dateTime: "2026-12-01T09:15:00Z" } }, { summary: "Open", start: { dateTime: "2026-12-01T10:00:00Z" } }] });
  assert.deepEqual(parseEvents(json).map(e => [e.title, e.end ?? null]), [["Standup", "2026-12-01T09:15:00Z"], ["Open", null]]);
  assert.deepEqual(parseEvents("- 10:00–10:30 Standup\n- 14:00 Review").map(e => [e.title, e.start, e.end ?? null]), [["Standup", "10:00", "10:30"], ["Review", "14:00", null]]);
  const d = dayLine(parseEvents("- 10:00–10:30 Standup"), NOW, TZ);
  assert.deepEqual(d.meetings.map(m => [m.from, m.to]), [[600, 630]], "a text reply's times are the developer's own clock");
});

test("the-brief-is-one-model: the brief reads no source of its own", async () => {
  const src = await readFile(new URL("../shared/daily-brief.ts", import.meta.url), "utf8");
  assert.ok(!/from "\.\.\/server|mcpproxy|fetch\(|callTool|tools\.call/.test(src), "shared/daily-brief.ts is pure");
  const worker = await readFile(new URL("../index.server.ts", import.meta.url), "utf8");
  const handler = worker.slice(worker.indexOf("handle(rpc.dailyBriefRpc"), worker.indexOf("handle(rpc.dailyBriefRpc") + 2500);
  assert.ok(handler.includes("ranker") && handler.includes("calendarToday"), "meetings come from the morning read's kept calendar");
  assert.ok(handler.includes("dailyBrief("), "the tool answers from the same function the pane draws");
  assert.ok(!/sources\.calendar|SourceDirectory|\.call\(/.test(handler), "no calendar read of its own");
  const pane = await readFile(new URL("../client/home.tsx", import.meta.url), "utf8");
  assert.ok(pane.includes("dailyBrief("), "Home's brief pane draws dailyBrief()");
});

test("the RPC's schema takes what dailyBrief() returns (a mismatch leaves the pane with no day line, silently)", () => {
  const meetings = [meeting("Standup", "09:00", "09:15"), meeting("Review", "14:00")];
  const b = dailyBrief({ model: model([row("agent:a", { word: "Question", line: "Retry?" })]), pane, nobody: [nobody("ACME-142")], meetings, now: NOW, timeZone: TZ });
  const r = dailyBriefRpc.output.safeParse({ meetings, meetingsAt: null, timeZone: TZ, brief: b });
  assert.ok(r.success, r.success ? "" : JSON.stringify(r.error.issues));
});

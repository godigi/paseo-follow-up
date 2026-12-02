import type { Daemon } from "./daemon";
import { messageSender } from "../shared/message-sender";

/**
 * A turn's timeline is read once (a-turn-s-timeline-is-read-once). Run T, 2026-11-13 (a copy of a live install, 20
 * turns a minute of 31 entries of 8 KB): every turn made 3.2 timeline reads and parsed ~125 entries for its 31: the
 * turn start read the newest 20, the turn end paged back 25 at a time to the prompt (2 reads, 50 entries), and
 * discovery re-read the turn from its own cursor. That churn (64 reads a minute) is what grew V8's heap under load.
 *
 * Now one cursor per agent, shared by every reader of a turn: the turn start reads what's new since the last read
 * (the prompt), the turn end reads what's new since the turn start (the turn itself), and discovery takes the turn
 * end's read instead of fetching the same entries again. Without a cursor (first turn after a reload) or when it no
 * longer applies (new epoch, reset, gap), a reader falls back to reading back from the tail to the turn's prompt.
 */
type Cursor = { epoch: string; seq: number };
type Entry = { item: unknown; seqStart: number; turnId?: string };
export type TimelineRead = { entries: Entry[]; complete: boolean; end: Cursor | null; incremental: boolean };

/** Backward page size when there's no cursor: a page at a time back to the item that started the turn. */
export const TURN_PAGE = 25;
/** How far back a read without a cursor goes, and how many of a turn's entries its readers get. */
export const TURN_READ_CAP = 100;
/** Forward page size from a cursor: one request for any turn up to this many entries. */
export const AFTER_PAGE = 100;
/** Forward pages one read may take (a very long turn): every entry is still read once. */
const AFTER_PAGES = 20;
/** How long a turn end's read stays for discovery to take, unless a new turn starts first. */
export const TURN_READ_KEEP_MS = 120_000;

export const startsTurn = (item: unknown): boolean => {
  const i = item as { type?: string; name?: string; callId?: string; agentMessage?: unknown; text?: unknown } | null;
  if (i?.type === "user_message") {
    const sender = typeof i.text === "string" ? messageSender(i.text) : null;
    // Codex includes Follow-up's Stop-hook feedback in the same turn as a user message.
    return sender?.kind !== "follow-up" || sender.what !== "hook";
  }
  return i?.type === "tool_call" && (i.name === "agent_message" || !!i.agentMessage || !!i.callId?.startsWith("paseo-agent-message:") || i.name === "heartbeat" && !!i.callId?.startsWith("paseo-system:"));
};
/**
 * One copy per entry, the newest read's (a-turn-end-check-reads-only-its-turn). Paseo hands back an entry whole, under
 * its first row's seq, whenever any row it collapses is newer than the cursor: a tool call read `in_progress` at the
 * turn start comes back `completed` at the turn end. Appending both kept a stale copy in the turn, and the turn-end
 * check counted that unfinished copy of another plugin's ask as a change (2026-11-28 walk, items 7-8).
 */
export const mergeReads = (earlier: Entry[], later: Entry[]): Entry[] => {
  const bySeq = new Map<number, Entry>();
  for (const e of earlier) bySeq.set(e.seqStart, e);
  for (const e of later) bySeq.set(e.seqStart, e);
  return [...bySeq.values()].sort((a, b) => a.seqStart - b.seqStart);
};
/**
 * Only this turn's entries: Paseo tags each entry with its turn, so one tagged with another turn is not this turn's,
 * whatever the read swept in. The prompt that started the turn is kept whatever it carries (the loop guard and the
 * nudge read it), and an entry without a tag, or a turn end without an id, keeps the read as it is.
 */
export const ownTurn = (entries: Entry[], turnId: string | null | undefined): Entry[] =>
  !turnId ? entries : entries.filter(e => !e.turnId || e.turnId === turnId || startsTurn(e.item));
/** The entries from the last item that started a turn, at most TURN_READ_CAP. */
const fromTurnStart = (entries: Entry[]): Entry[] => {
  let i = entries.length - 1;
  while (i > 0 && !startsTurn(entries[i]!.item)) i--;
  return entries.slice(Math.max(i, entries.length - TURN_READ_CAP));
};

type AgentState = { end: Cursor | null; prompt: Entry[]; chain: Promise<unknown> };
type Kept = { from: Cursor; end: Cursor; entries: Entry[]; at: number; turnId: string | null };

export class TurnTimeline {
  private agents = new Map<string, AgentState>();
  private kept = new Map<string, Kept>();
  /** Timeline requests and entries fetched, for tests and the scale check. */
  requests = 0;
  entries = 0;
  constructor(private now = Date.now) {}

  /** Turn start: what's new since this agent's last read, normally just the prompt. */
  started(client: Daemon, id: string): Promise<unknown[]> {
    return this.serial(id, async state => {
      this.kept.delete(id);
      const read = await this.next(client, id, state);
      state.prompt = fromTurnStart(mergeReads(state.prompt, read));
      return state.prompt.map(e => e.item);
    });
  }

  /**
   * Turn end: the ended turn, its prompt first, one copy per entry and only this turn's entries
   * (a-turn-end-check-reads-only-its-turn). Kept for discovery until the next turn starts.
   */
  ended(client: Daemon, id: string, turnId: string | null = null): Promise<unknown[]> {
    return this.serial(id, async state => {
      const read = await this.next(client, id, state);
      // Nothing since the last turn end (a late second reader of the same turn): that turn, as read then, and never
      // another turn's read.
      const kept = !read.length && !state.prompt.length ? this.fresh(id) : null;
      const again = kept && (!turnId || !kept.turnId || kept.turnId === turnId) ? kept : null;
      if (again) return ownTurn(again.entries, turnId).map(e => e.item);
      const turn = fromTurnStart(mergeReads(state.prompt, read));
      state.prompt = [];
      const first = turn[0]; const end = state.end;
      if (first && end) this.kept.set(id, { from: { epoch: end.epoch, seq: first.seqStart - 1 }, end, entries: turn, at: this.now(), turnId });
      return ownTurn(turn, turnId).map(e => e.item);
    });
  }

  /**
   * Discovery's read since its cursor, from the last turn end's read when that covers it: nothing was added since
   * (no turn started), and the read reaches back to the cursor. Null: discovery reads the daemon itself.
   */
  since(id: string, since: Cursor, overlap: number): TimelineRead | null {
    const kept = this.fresh(id);
    if (!kept) return null;
    if (kept.from.epoch !== since.epoch || kept.end.epoch !== since.epoch || kept.from.seq > since.seq || since.seq > kept.end.seq) return null;
    return { entries: kept.entries.filter(e => e.seqStart > since.seq - overlap), complete: true, end: kept.end, incremental: true };
  }

  /** The last turn end's read, until the next turn starts or TURN_READ_KEEP_MS passes. */
  private fresh(id: string): Kept | null {
    const kept = this.kept.get(id);
    if (kept && this.now() - kept.at > TURN_READ_KEEP_MS) { this.kept.delete(id); return null; }
    return kept ?? null;
  }

  private serial<T>(id: string, work: (state: AgentState) => Promise<T>): Promise<T> {
    const state = this.agents.get(id) ?? { end: null, prompt: [], chain: Promise.resolve() };
    this.agents.set(id, state);
    const run = state.chain.then(() => work(state), () => work(state));
    state.chain = run.catch(() => undefined);
    return run;
  }

  /** Entries after the agent's cursor, or (no usable cursor) back from the tail to the turn's prompt. */
  private async next(client: Daemon, id: string, state: AgentState): Promise<Entry[]> {
    if (state.end) {
      const forward = await this.after(client, id, state.end);
      if (forward) { state.end = forward.end; return forward.entries; }
      state.end = null; state.prompt = [];
    }
    return this.back(client, id, state);
  }

  private async after(client: Daemon, id: string, since: Cursor): Promise<{ entries: Entry[]; end: Cursor } | null> {
    const entries: Entry[] = []; let cursor = since;
    for (let pageIndex = 0; pageIndex < AFTER_PAGES; pageIndex++) {
      const page = await client.fetchAgentTimeline(id, { direction: "after", cursor, limit: AFTER_PAGE, projection: "canonical", timeout: 10_000 });
      this.requests++; this.entries += page.entries.length;
      if (page.error || page.gap || page.staleCursor || page.reset || (page.epoch && page.epoch !== since.epoch)) return null;
      entries.push(...page.entries);
      if (page.endCursor) { if (page.endCursor.epoch !== since.epoch) return null; cursor = page.endCursor; }
      if (!page.hasNewer) return { entries: entries.sort((a, b) => a.seqStart - b.seqStart), end: cursor };
      if (!page.endCursor) return null;
    }
    return null;
  }

  private async back(client: Daemon, id: string, state: AgentState): Promise<Entry[]> {
    const entries: Entry[] = []; let cursor: Cursor | null = null;
    while (entries.length < TURN_READ_CAP) {
      const page = await client.fetchAgentTimeline(id, { direction: cursor ? "before" : "tail", ...(cursor ? { cursor } : {}), limit: Math.min(TURN_PAGE, TURN_READ_CAP - entries.length), projection: "canonical", timeout: 10_000 });
      this.requests++; this.entries += page.entries.length;
      if (page.error) throw new Error(page.error);
      if (!cursor) state.end = page.endCursor ?? null;
      entries.push(...page.entries);
      if (page.entries.some(e => startsTurn(e.item)) || !page.hasOlder || !page.startCursor) break;
      cursor = page.startCursor;
    }
    return entries.sort((a, b) => a.seqStart - b.seqStart);
  }
}

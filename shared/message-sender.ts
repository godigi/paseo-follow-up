import { onBehalfOf } from "./actor";
import { BATCH_PREFIXES, RECOVERY_TITLES, LEGACY_HOOK_TEXT_PREFIXES } from "./legacy";
/**
 * Who wrote a user-role message, from its text alone. Pure and shared by every surface that reads a conversation.
 *
 * Paseo delivers more than the developer's words as user-role messages: another agent's message
 * (`<paseo-system kind="agent-message">`), a child agent's finish notification (`kind="agent-notification"`, its
 * reply inside `<agent-response>`), schedule fires (`<paseo-system>` with no attributes), Follow-up's own batches,
 * recoveries and answers, the Overseer's forwards, and the provider harness's wrappers (system reminders, command
 * caveats, AGENTS.md). Anything that treats "user role" as "the developer" without asking this module is the bug
 * class this guards: a raw envelope rendered as "You", or an agent's words clearing a flag or approving work.
 *
 * Only `developer` is the developer. Authority (clearing Needs you, approving a new workspace, answering a brief)
 * additionally needs the delivery ledger for Follow-up's own messages (server/inbox-classifier.ts), because a
 * "Follow-up answer" can be the developer's click.
 */

/**
 * Whether a user-role message is Follow-up delivering the developer's answers and nothing they typed beside them: it
 * starts with an answer, and no part of it forwards their own words.
 */
export function isAnswerDelivery(raw: string | null | undefined): boolean {
  const sender = messageSender(raw ?? "");
  const text = sender.kind === "developer" ? sender.text.trim() : (raw ?? "").trim();
  return /^Follow-up answer\b/.test(text) && !FORWARD_PREFIXES.some(p => text.includes(`\n---\n\n${p}`));
}

export type AgentEvent = "message" | "finished" | "errored" | "permission-required" | "closed";
export type MessageSender =
  /** Typed by the developer (also Paseo's `kind="user-message"` quoting envelope, which only the human send path makes). */
  | { kind: "developer"; text: string }
  /** Another agent: its message, or a child's finish notification. `text` is the body with the envelope stripped. */
  | { kind: "agent"; event: AgentEvent; agentId: string; title: string | null; text: string }
  /**
   * Follow-up's own message: a repair batch, a recovery hand-off, a decision answer (often the developer's click), or
   * its provider hook's feedback (the Stop-hook bookkeeping continuation and the other hook texts). A hook message's
   * `text` is the hook's words, unwrapped.
   */
  | { kind: "follow-up"; what: "batch" | "recovery" | "answer" | "hook"; text: string }
  /** The developer's words routed by the Overseer. `text` has the "From … via Overseer:" prefix stripped. */
  | { kind: "overseer-forward"; text: string }
  /** Paseo's own injected prompts (schedule fires, unknown kinds) and the provider harness's wrappers. */
  | { kind: "system"; source: "paseo" | "harness"; text: string };

/**
 * Every prefix an Overseer forward has carried. The first named the developer; old transcripts keep it, so both are
 * recognised whichever one shared/overseer.ts sends today.
 */
export const FORWARD_PREFIXES = ["From the developer via Overseer:", "From Tom via Overseer:"] as const;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Follow-up's own message prefixes, any version's spelling (shared/legacy.ts keeps 1.x's). */
const FOLLOW_UP: { prefix: RegExp; what: "batch" | "recovery" | "answer" }[] = [
  { prefix: new RegExp(`^(?:${BATCH_PREFIXES.map(escapeRe).join("|")})\\b`), what: "batch" },
  { prefix: new RegExp(`^(?:${RECOVERY_TITLES.map(escapeRe).join("|")})\\b`), what: "recovery" },
  { prefix: /^Follow-up answer\b/, what: "answer" },
];
/**
 * How every text Follow-up's provider hook (server/agent-hook.mjs) can feed back to an agent begins. A provider shows
 * Stop-hook feedback to the agent as a user-role message: Claude Code as "Stop hook feedback:\n<reason>" (an isMeta
 * line, which Paseo's timeline drops but the transcript keeps), Codex as `<hook_prompt hook_run_id="stop:…">…</hook_prompt>`.
 * tests/message-sender.test.ts checks each prefix is still in the hook source.
 */
export const HOOK_TEXT_PREFIXES = [
  "Silently complete this workspace's sidebar bookkeeping",
  "Before you stop, call ",
  "Follow-up was updated while this session was open",
  "Do routine bookkeeping silently.",
  "Maintain this tracked workspace's Follow-up sidebar",
  // The same checks as one message, for a provider without the hook (server/turn-end.ts).
  "Follow-up turn-end check:",
] as const;
/** A provider's wrapper around hook feedback: Codex's `<hook_prompt …>` element or Claude Code's "Stop hook feedback:" line. */
function hookBody(text: string): string | null {
  const codex = /^<hook_prompt\b[^>]*>([\s\S]*?)<\/hook_prompt>\s*$/.exec(text);
  if (codex) return codex[1].trim();
  const claude = /^(?:Stop|PostToolUse|UserPromptSubmit|SessionStart) hook feedback:\s*\n?([\s\S]*)$/.exec(text);
  return claude ? claude[1].trim() : null;
}
/** Today's hook texts plus 1.x's, which old transcripts still carry. */
export const ANY_HOOK_TEXT_PREFIXES: readonly string[] = [...HOOK_TEXT_PREFIXES, ...LEGACY_HOOK_TEXT_PREFIXES];
const isHookText = (text: string) => ANY_HOOK_TEXT_PREFIXES.some(p => text.startsWith(p));

/** Harness text that is never typed: a message that opens with a tag and ends with one, or a known instruction header. */
const HARNESS = /^(?:<([A-Za-z][\w-]*)\b[^>]*>[\s\S]*<\/[A-Za-z][\w-]*>\s*$|# AGENTS\.md instructions|<INSTRUCTIONS>|Caveat: The messages below)/;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENTITIES[e]);
const EVENTS = new Set<AgentEvent>(["finished", "errored", "permission-required", "closed"]);

/** One `<paseo-system …>` envelope at the start of `text`: its attributes, body and where it ends. */
function envelopeAt(text: string): { attrs: Map<string, string>; body: string; end: number } | null {
  const open = /^<paseo-system((?:\s+[a-z-]+="[^"<>]*")*)\s*>/.exec(text);
  if (!open) return null;
  const close = text.indexOf("</paseo-system>", open[0].length);
  const attrs = new Map<string, string>();
  for (const m of open[1].matchAll(/\s+([a-z-]+)="([^"<>]*)"/g)) attrs.set(m[1], unescape(m[2]));
  const body = (close < 0 ? text.slice(open[0].length) : text.slice(open[0].length, close)).replace(/^\n/, "").replace(/\n$/, "");
  return { attrs, body: unescape(body), end: close < 0 ? text.length : close + "</paseo-system>".length };
}

/** A finish notification's useful part: the child's reply inside `<agent-response>`, else the status line. */
export function notificationText(body: string): string {
  const reply = /<agent-response>\n?([\s\S]*?)\n?<\/agent-response>/.exec(body)?.[1]?.trim();
  if (reply) return reply;
  return body.replace(/<permission-request>[\s\S]*?<\/permission-request>/g, "").trim();
}

export function messageSender(raw: string): MessageSender {
  const text = raw.trim();
  if (text.startsWith("<paseo-system")) {
    const first = envelopeAt(text);
    if (!first) return { kind: "system", source: "paseo", text };
    const kind = first.attrs.get("kind");
    if (kind === "agent-message" || kind === "agent-notification") {
      // Paseo batches several envelopes into one prompt when they queue up: one sender row, every body kept.
      const bodies = [first.body];
      for (let rest = text.slice(first.end).trimStart(); rest.startsWith("<paseo-system");) {
        const next = envelopeAt(rest);
        if (!next) break;
        bodies.push(next.attrs.get("kind") === "agent-notification" ? notificationText(next.body) : next.body);
        rest = rest.slice(next.end).trimStart();
      }
      const event = kind === "agent-message" ? "message" : EVENTS.has(first.attrs.get("event") as AgentEvent) ? first.attrs.get("event") as AgentEvent : "finished";
      if (kind === "agent-notification") bodies[0] = notificationText(first.body);
      return { kind: "agent", event, agentId: first.attrs.get("source-agent-id") ?? "", title: first.attrs.get("source-agent-title") || null, text: bodies.filter(Boolean).join("\n\n") };
    }
    // The human send path quotes reserved envelopes as kind="user-message": still the developer's words.
    if (kind === "user-message") return { kind: "developer", text: first.body };
    return { kind: "system", source: "paseo", text: first.body };
  }
  // Hook feedback: Follow-up's own when its words are, otherwise another plugin's or the harness's.
  const hook = hookBody(text);
  if (hook !== null) return isHookText(hook) ? { kind: "follow-up", what: "hook", text: hook } : { kind: "system", source: "harness", text: hook };
  if (isHookText(text)) return { kind: "follow-up", what: "hook", text };
  const forward = FORWARD_PREFIXES.find(p => text.startsWith(p));
  if (forward) return { kind: "overseer-forward", text: text.slice(forward.length).trim() };
  const own = FOLLOW_UP.find(f => f.prefix.test(text));
  if (own) return { kind: "follow-up", what: own.what, text };
  if (HARNESS.test(text)) return { kind: "system", source: "harness", text };
  return { kind: "developer", text };
}

/** True only for the developer's own message. The one test for "You" attribution. */
export const isDeveloperMessage = (raw: string) => messageSender(raw).kind === "developer";

/**
 * The developer's words in a message, for goals and Summary inputs: their own message, or what the Overseer
 * forwarded for them (prefix stripped). Null for agents, Follow-up and system text.
 */
export function developerWords(raw: string): string | null {
  const s = messageSender(raw);
  return s.kind === "developer" || s.kind === "overseer-forward" ? s.text || null : null;
}

/** "From Reviewer", "Reviewer finished", "Follow-up batch", "You, via Overseer": the label a non-developer message shows. */
export function senderLabel(s: MessageSender): string | null {
  switch (s.kind) {
    case "developer": return null;
    case "agent": {
      const who = s.title ?? "another agent";
      return s.event === "message" ? `From ${who}` : `${s.title ?? "A child agent"} ${{ finished: "finished", errored: "errored", "permission-required": "needs permission", closed: "closed" }[s.event]}`;
    }
    case "follow-up": return s.what === "batch" ? "Follow-up batch" : s.what === "recovery" ? "Follow-up recovery" : s.what === "answer" ? (onBehalfOf(s.text) ? `Answer from ${onBehalfOf(s.text)!.title}` : "Follow-up answer") : null;
    case "overseer-forward": return "You, via Overseer";
    case "system": return null;
  }
}

/**
 * The agent's work in a timeline, oldest first: Follow-up's hook feedback and everything the agent did in answer to it
 * (the bookkeeping continuation: its sync calls and its "sidebar is synced" reply) are left out, up to the next prompt
 * from anyone else. Summary inputs, the Finished reason and the Chat section read this, so Follow-up's own nudge is never
 * mistaken for the agent's work. Pure; unknown items pass through.
 */
export function workItems<T>(items: readonly T[]): T[] {
  const out: T[] = [];
  let bookkeeping = false;
  for (const item of items) {
    const v = item as { type?: unknown; text?: unknown } | null;
    if (v && v.type === "user_message" && typeof v.text === "string") {
      const s = messageSender(v.text);
      if (s.kind === "follow-up" && s.what === "hook") { bookkeeping = true; continue; }
      if (s.kind !== "system") bookkeeping = false;
    }
    if (!bookkeeping) out.push(item);
  }
  return out;
}

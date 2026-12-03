import { z } from "zod";

/** The part of Hand off main the workspace record stores (shared/handoff.ts holds the rules). */
export const HANDOFF_BRIEFING_MAX = 8000;
export const HANDOFF_PREFIX = "Follow-up handoff ";
/**
 * The briefing's envelope as handoffMessage writes it: the handoff's id and its fixed first lines. Only this is
 * Follow-up's own message: the developer's words may start with the same prefix.
 */
export const HANDOFF_ENVELOPE = /^Follow-up handoff [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n\nYou are now this workspace's main agent: the previous one \(agent [^\n)]{1,200}\) handed you the role\. Call follow_accept_handoff before anything else/;
export const handoffStates = ["creating", "verified", "stopped", "promoted", "accepted", "ended", "rolled_back"] as const;
export const handoffSchema = z.object({
  /** The intent: id, successor id, creation key and inputs never change once written. No environment values, ever. */
  id: z.string().min(1).max(100),
  from: z.string().min(1).max(200),
  successor: z.string().min(1).max(200),
  creationKey: z.string().min(1).max(200),
  inputs: z.object({
    provider: z.literal("claude"), cwd: z.string(), title: z.string().nullable(), modeId: z.string(),
    model: z.string().nullable(), thinkingOptionId: z.string().nullable(), envKeys: z.array(z.string()).max(20),
  }),
  state: z.enum(handoffStates),
  /** The workspace's main-role generation the handoff was confirmed against. */
  generation: z.number().int().nonnegative(),
  /** The generation the promotion made; accept and rollback require it unchanged. */
  promotedGeneration: z.number().int().nonnegative().optional(),
  reason: z.string().max(200),
  /** The old lead's words for the successor. Dropped once the successor accepts. */
  briefing: z.string().max(HANDOFF_BRIEFING_MAX).nullable(),
  /** The old lead's turn that confirmed: the role moves only after exactly that turn ends. */
  turnId: z.string().nullable(),
  /** When Paseo confirmed the briefing was sent. Its absence is never read as failure. */
  deliveredAt: z.string().nullable().default(null),
  /** Why it stopped, ended or rolled back, in plain words. */
  note: z.string().max(600).nullable().default(null),
  at: z.string(), updatedAt: z.string(),
});
export type Handoff = z.infer<typeof handoffSchema>;
export const supersededSchema = z.object({ agentId: z.string().min(1).max(200), at: z.string(), handoffId: z.string() });

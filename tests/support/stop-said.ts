/**
 * What a Stop hook output says to the agent (invariant 246): Claude Code gets `additionalContext`, never a block; a
 * Codex block's `reason` reads the same. Undefined when the hook said nothing.
 */
export const stopSaid = (out: unknown): string | undefined => {
  const o = typeof out === "string" ? (out.trim() ? JSON.parse(out) : null) : out;
  return o?.hookSpecificOutput?.hookEventName === "Stop" ? o.hookSpecificOutput.additionalContext : o?.reason;
};

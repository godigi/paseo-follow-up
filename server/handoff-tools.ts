import { z } from "zod";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { HANDOFF_BRIEFING_MAX } from "../shared/handoff";
import type { MainHandoff } from "./handoff";
import { Refusal } from "./handoff-files";
import { PREFIX } from "./native-tools";

/**
 * Hand off main's two tools, native only. The caller is `context.agent.id`, which the daemon supplies; the inputs are
 * strict, so an agent id in them is refused. They are in no list the stdio bridge, the CLI, run_action or
 * follow.agent-act can reach (those take the caller's id as data).
 */
export const HANDOFF_TOOL_NAMES = ["hand_off_main", "accept_handoff"] as const;

const handOffInput = z.strictObject({
  briefing: z.string().trim().min(1).max(HANDOFF_BRIEFING_MAX),
  reason: z.string().trim().min(1).max(200),
  confirm: z.boolean().optional(),
  planId: z.string().max(100).optional(),
});

export function handoffTools(handoff: Pick<MainHandoff, "handOff" | "accept">): AgentToolDefinition[] {
  const answer = async (work: () => Promise<Record<string, unknown>>) => {
    try { return { text: JSON.stringify(await work()) }; }
    // Only Follow-up's own words, or what was wrong with the caller's own input: no other error's text.
    catch (error) { return { isError: true, text: error instanceof Refusal || error instanceof z.ZodError ? error.message : "Hand off main failed. Check workspace_status before trying again." }; }
  };
  return [
    {
      name: `${PREFIX}${HANDOFF_TOOL_NAMES[0]}`,
      description: "Hand your main-agent role to a fresh agent with your settings, when you reach your handoff point. Refuses while anything of yours is in flight. briefing: all your successor needs. reason: one line the developer sees. Dry run first, then confirm=true with the planId; then end your turn.",
      input: handOffInput,
      execute: (input, context) => answer(async () => handoff.handOff(context.agent.id, handOffInput.parse(input))),
    },
    {
      name: `${PREFIX}${HANDOFF_TOOL_NAMES[1]}`,
      description: "Accept a handoff: call it first when a \"Follow-up handoff\" message makes you the main agent. Other Follow-up messages wait until you do.",
      input: z.strictObject({}),
      execute: (input, context) => answer(async () => { z.strictObject({}).parse(input ?? {}); return handoff.accept(context.agent.id); }),
    },
  ];
}

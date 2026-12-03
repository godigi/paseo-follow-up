# Hand off main

A main agent that has reached its handoff point starts a fresh root agent with its own saved settings and launch
environment and gives it the main role. Nothing for the developer to click: the existing "Took over from …" line, with
Undo, is what they see.

Off by default. Files: `shared/handoff.ts` (rules), `shared/handoff-record.ts` (what the record stores),
`server/handoff.ts` (the operation), `server/handoff-tools.ts` (the two tools), `server/handoff-files.ts` (every file
it reads). Tests: `tests/handoff.test.ts`, `tests/handoff-worker.test.ts`; the real host:
`scripts/check-handoff.mjs` (`npm run test:handoff`).

## Turning it on

The developer writes `handoff.json` in Follow-up's data folder (`$PASEO_HOME/plugin-data/follow-up/`). No screen, RPC
or agent tool writes it.

```json
{ "enable_main_handoff": true, "workspaces": ["<workspace id>"], "profiles": ["claude:auto", "claude:bypassPermissions"],
  "env_keys": ["ENABLE_CLAUDEAI_MCP_SERVERS"] }
```

A missing file, an unknown key or an unreadable value is off. Every list starts empty. `env_keys` names the launch
environment variables a lead may have: each is copied exactly, and a lead with any other one is refused, since a
variable you didn't name may be how something fences that agent. Reload the lead's session afterwards: its tools attach
when a session opens.

## What it guarantees, and what it doesn't

The guarantee is for a cooperating agent: **the successor gets no more permission than its predecessor had, as far as
Paseo records it, and nothing in flight is lost or redirected, because with anything in flight it doesn't happen.**

It does not guarantee:

- protection against an agent that deliberately goes around it (every agent runs as the same user and can edit
  these files);
- carry-over of a restriction another plugin applies only at start-up and keys to the old lead;
- independence from Paseo's undocumented files. It reads them only on the versions in `HANDOFF_PASEO_VERSIONS`.

## Who may hand off

All of these, read live on the call and again before the role moves:

- the caller is `context.agent.id`, which Paseo supplies. Neither tool takes an agent id, neither is reachable
  through the stdio bridge, the CLI, `run_action` or `follow.agent-act`;
- the recorded main of a followed, allow-listed workspace; a visible root with no parent; not a subagent, recovery,
  Overseer or background agent; no "review" in its title;
- Claude in `auto` or `bypassPermissions` (and the profile allow-listed); saved, last and current mode, model and
  thinking option agree;
- no custom system prompt, tool policy, saved MCP servers, provider options, labels (open-tab labels aside), plugin
  metadata, or any key in the saved record this version doesn't know;
- the launch environment Follow-up's `agent.session_open` hook saw since the plugin loaded (memory only) equals the
  saved one, and holds only variables `env_keys` names. No value is written, logged or returned;
- a host with `creationLifecycle`, `nonAgentMessageQueue` and `agentBackgroundWork`.

## Anything in flight refuses

The first version migrates nothing. Each of these refuses, and so does any source that can't be read:

| What | Read from |
| --- | --- |
| Queued, unconfirmed or failed Follow-up messages here | `queue.json` (in memory) |
| Unacknowledged or unresolved batches, PR actions being confirmed | `state.json` |
| Open questions, answers on their way, outside-run asks | `state.json` |
| Open PRs the lead registered, or nobody did | `state.json` |
| Open tasks that are the lead's; any pending time trigger | `state.json` |
| A Done declaration, a hold, an undelivered message | `state.json` |
| PR check watches, questions asked of the lead, an open ask in Needs you (snoozed ones too) | `check-watches.json`, `context.json`, `inbox.json` |
| Wait jobs still running | `wait/jobs/` |
| Permission prompts, background work (shells, monitors, heartbeats, watches), error state | Paseo's agent snapshot |
| Running provider subagents and child agents | Paseo |
| Heartbeats and agent-targeted schedules, paused ones too (schedules that start new agents don't count) | Paseo's schedule list |
| Finish callbacks the lead waits for, or that wait on it | `$PASEO_HOME/finish-subscriptions.json` |
| Paseo pull request watches | `$PASEO_HOME/change-request-watches.json` |
| Session timers (CronCreate, ScheduleWakeup, /loop) and Claude's own background tasks, which Paseo lists only for versions it can follow | Claude's Stop hook `session_crons` and `background_tasks`, recorded by Follow-up's hook; either one missing refuses |
| Durable Claude crons of the folder | `.claude/scheduled_tasks.json` |
| Session Guard pauses, compaction | their files |
| Messages Paseo holds behind the lead's running turn | nothing can list them: see the quiet window |

Other agents' PRs and tasks, and schedules that start new agents, are left alone.

## The steps

1. `hand_off_main {briefing, reason}` is a dry run: blockers, what would be copied, a plan id bound to the caller,
   workspace, briefing, reason and main-role generation, for 2 minutes. With `confirm: true` and the plan id:
2. The intent (successor id, creation key, inputs without environment values) is written to `state.json` and flushed.
   A turn that ends before the successor is ready (interrupted) stops the handoff.
3. The successor is created with that id and key: same workspace, folder, mode, model, thinking option, title and exact
   environment; no parent, no prompt, no labels. A lost reply, a second call or a restart finds the same one.
4. Its saved record and snapshot are read back, after every create hook ran. Any difference stops here.
5. The caller ends its turn. The role moves only if exactly that turn completes and the lead then stays idle for
   30 seconds (`HANDOFF_QUIET_MS`). Paseo keeps messages queued behind a running turn in memory, where nothing can
   list them; it starts a turn with them within 10 seconds of the turn ending, so a quiet lead means there were none.
   Any new turn, any change of main, or a Follow-up restart stops the handoff.
6. Every check runs again, the successor is compared again, and one write moves the role: new main-role generation,
   the old lead marked superseded.
7. The briefing is queued as its own message (never steered into a turn). Every other Follow-up message to the
   successor waits until it calls `accept_handoff`, then goes out behind its running turn.

Nothing is ever archived, cancelled or interrupted. A stopped successor stays idle and unused; the developer can
archive it.

## After it

- A superseded lead is never picked by automatic succession or hand-back, and no agent's claim restores it. The
  developer's Undo or Make main agent does.
- Answers and other role-addressed messages to a superseded lead go to whoever leads now, behind its running turn.
- The developer's Undo, or any other change of main, ends the handoff; Undo also sets the successor aside. Undo names
  the generation it was drawn for, so a stale one is refused.
- A missing receipt is never read as failure. The role goes back to the old lead only when the successor can't take
  the briefing at all (its conversation is gone, or it is archived), and only if nobody changed the main since; if the
  old lead is gone too, the handoff just ends. Until the briefing is delivered, automatic succession waits.
- A promoted handoff whose briefing the queue lost in a crash is looked for in the successor's chat before it is sent
  again.

## Turning it off

Delete `handoff.json` or set `enable_main_handoff` to false. An unmoved handoff then stops at its next check. A role
that already moved stays moved until the developer changes it, and a successor that still owes its accept keeps the
tools.

## Known limits

- It is built and checked for Paseo 0.18.2 only, and for Claude only.
- Messages Paseo holds back after the developer pressed Stop wait for the agent's next prompt. If every later turn
  started without one, nothing can list them, and they stay addressed to the old lead.
- If Paseo can't say whether a create happened (its daemon died mid-create), every retry of the same handoff reports
  that. Changing the lead's title starts a new one.

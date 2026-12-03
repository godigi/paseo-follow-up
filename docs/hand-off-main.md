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
variable you didn't name may be how something fences that agent. Reload the lead's session afterwards: its tools attach,
and Follow-up sees its launch environment, when a session opens.

**Don't list a secret in `env_keys`.** Copying a variable puts a second copy of its value on disk: Paseo saves the
successor's launch environment in its agent record (under `$PASEO_HOME/agents/`), as it does for any agent started with
one, with whatever file permissions the daemon's umask gives, and that record stays after a handoff that stopped. If a
create fails with an error that quotes the environment (another plugin's create hook can), Paseo also saves that error
in its creation record (`$PASEO_HOME/creations/`).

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
- the launch environment Follow-up's `agent.session_open` hook saw since the plugin loaded equals the saved one, and
  holds only variables `env_keys` names. Follow-up keeps it in memory only while handoffs are on for the workspace, and
  writes, logs and returns no value of it (Paseo's own copy: see [Turning it on](#turning-it-on));
- a host with `creationLifecycle`, `nonAgentMessageQueue` and `agentBackgroundWork`.

No error text from Paseo, a file or a library is repeated in a reply, the record or a log: it can quote what it was
given.

## Anything in flight refuses

The first version migrates nothing. Each of these refuses, and so does any source that can't be read. A Follow-up file
that was there and couldn't be read when the worker loaded it refuses for as long as that worker runs, whatever is saved
over it.

| What | Read from |
| --- | --- |
| Queued, unconfirmed or failed Follow-up messages here | `queue.json` (in memory) |
| Unacknowledged or unresolved batches, PR actions being confirmed | `state.json` |
| Open questions, answers on their way | `state.json` |
| Another plugin's run: asks open, or answered there and not yet sent | `state.json`, and its files read fresh. Refuses while the "Show Progress runs" switch is off on a computer where Progress has been used |
| Open PRs the lead registered, or nobody did | `state.json` |
| Open tasks that are the lead's; any pending time trigger | `state.json` |
| A Done declaration, a hold, an undelivered message | `state.json` |
| PR check watches, questions asked of the lead, an open ask in Needs you (snoozed ones too) | `check-watches.json`, `context.json`, `inbox.json` |
| Wait jobs with no exit receipt, however old: only the receipt says a job ended (one killed outright never writes it; the developer can delete its folder) | `wait/jobs/` |
| Permission prompts, background work (shells, monitors, heartbeats, watches), error state | Paseo's agent snapshot |
| Running provider subagents and child agents | Paseo |
| Heartbeats and agent-targeted schedules, paused ones too (schedules that start new agents don't count) | Paseo's schedule list |
| Finish callbacks the lead waits for, or that wait on it | `$PASEO_HOME/finish-subscriptions.json` |
| Paseo pull request watches | `$PASEO_HOME/change-request-watches.json` |
| Session timers (CronCreate, ScheduleWakeup, /loop) and Claude's own background tasks, which Paseo lists only for versions it can follow | Claude's Stop hook `session_crons` and `background_tasks`, recorded by Follow-up's hook; either one missing refuses |
| Durable Claude crons of the folder | `.claude/scheduled_tasks.json` |
| Session Guard pauses, compaction, and a continuation Smart Session still owes after one, however old | their files |
| Messages Paseo holds behind the lead's running turn | nothing can list them: see the quiet window |
| Messages Paseo holds after a Stop | nothing can list them: see below |

Other agents' PRs and tasks, and schedules that start new agents, are left alone.

### Messages held after a Stop

When a running turn is stopped, Paseo 0.18.2 keeps the messages queued behind it, in memory, until the agent's next
prompt: a message sent straight to it (not a slash command) takes them along, and so does another queued message. Nothing
can list them. So a handoff refuses unless Follow-up saw something that rules them out, since it last started **and**
since the agent's last turn that may have been stopped:

- the agent's session being created (a successor Follow-up made has this), or
- a message of Follow-up's own reaching it directly (not queued behind a turn, not a slash command, not a resend).

A turn may have been stopped if it didn't complete (an interrupting message counts), or if it completed without the
report of Follow-up's Claude Stop hook: Paseo 0.18.2 ends a stopped turn that Claude started by itself (background work
or a timer woke it) as completed, and Claude runs no Stop hook for a stopped turn.

So after a Follow-up restart or update, or after a Stop, an older lead is refused. The refusal tells it how to get such
a message itself: make a task with a time trigger a minute from now, end its turn, mark the task done when the message
arrives, then call again. In a workspace with nothing else open, closing that task makes a Done check due, which
refuses in turn ([Known limits](#known-limits)).

What this rests on, none of which Paseo promises: that a stopped Claude turn runs no Stop hook; that a plugin is told
of every turn's end; and that Paseo sends what it holds along with a direct message. A turn that ends with a Stop hook
report and was nevertheless stopped, or one Paseo ends without telling plugins, isn't seen.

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
6. Every check runs again and the successor is compared again. Paseo and the files are read last; after those reads
   nothing is awaited until one write moves the role (new main-role generation, the old lead marked superseded). Follow-up's
   own records are read again inside that moment, a turn that started meanwhile refuses, and a write of Follow-up's own in
   progress means checking again.
7. Once that write is on disk (a failed save is tried again on a timer, and nothing goes out before), the briefing is
   queued as its own message, never steered into a turn. Every other Follow-up message to the successor waits until it
   calls `accept_handoff`, which takes only once the briefing is in the successor's own chat; then they go out behind its
   running turn.

A message already on its way is checked once more with nothing awaited before Paseo's send: if the main agent changed
meanwhile (Undo), nothing goes and it is resolved again.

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
  old lead is gone too, the handoff just ends. While Paseo can't be asked or the change can't be saved, it tries again
  on a timer. Until the briefing is delivered, automatic succession waits.
- A promoted handoff whose briefing the queue lost in a crash is looked for in the successor's chat before it is sent
  again.

## Turning it off

Delete `handoff.json` or set `enable_main_handoff` to false. An unmoved handoff then stops at its next check, what was
kept about sessions is dropped, and nothing more is collected. A role that already moved stays moved until the developer
changes it, and a successor that still owes its accept keeps the tools.

## Known limits

- It is built and checked for Paseo 0.18.2 only, and for Claude only.
- An unsent Done check counts as a message still in flight. Follow-up queues one once a followed workspace has nothing
  left open (every task finished, every PR settled) and its agents are idle, and it goes only on the developer's Send.
  A lead whose workspace is in that state is refused.
- What the [held messages rule](#messages-held-after-a-stop) rests on.
- Paseo offers no lock: something made on it (a schedule, a finish callback, a message) between Follow-up's last read
  and the role moving isn't seen. It stays with the old lead, which is never archived.
- If Paseo can't say whether a create happened (its daemon died mid-create), every retry of the same handoff reports
  that. Changing the lead's title starts a new one.

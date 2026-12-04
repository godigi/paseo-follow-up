# Provider hooks

## Installing the hooks

`server/agent-hooks.ts` (`AgentHooks`):

- **What it installs.** It writes `agent-hook.mjs` (from `server/hook-source.ts`, generated from
  `server/agent-hook.mjs`) into `plugin-data/follow-up/`. It adds one command per event to Claude Code's
  `~/.claude/settings.json` and Codex's `~/.codex/hooks.json` for SessionStart, UserPromptSubmit, PostToolUse and
  Stop.
- **When it's written.** `AgentHooks.start()` rewrites `agent-hook.mjs` and the settings entries on every worker
  start (each plugin load or reload). `stop()` removes them at teardown.
- **Reversible.** Entries end with `# paseo-follow-up-hook`, and `reconcileHooks` removes them.
- **Written through symlinks.** Settings files are often symlinks (dotfiles, a shared account dir). Every write to a
  user-owned config file goes through `server/write-through.ts`: it resolves the path, then backs up and replaces the
  target, so a link stays a link. A dangling link is refused with an error naming the path; Follow-up never creates
  the missing target. `tests/write-through.test.ts` fails when a module that names a user config file writes it
  another way.
- **Never from a harness into a real home.** When `plugin-data/follow-up` is under the OS temp dir (a test or
  harness daemon), Follow-up skips, with a warning, any settings file outside the temp dir, whatever
  `CLAUDE_CONFIG_DIR`/`CODEX_HOME` it inherited.
- **Lease.** The worker renews `hooks-enabled.json` every 30 s, and it expires 120 s after the last renewal. The
  hook does nothing without a fresh lease, so a stopped Follow-up costs nothing.

## What the hook does (`server/agent-hook.mjs`)

It runs on every event, so it reads only small files: `scopes.json`, `brief.json`, its `hook-state/` markers, and
`tools-instance.json`. It never reads `state.json` when `scopes.json` exists. It skips subagent events, recovery
agents and anything without `PASEO_AGENT_ID`.

| Event | Effect |
| --- | --- |
| SessionStart | Adds Follow-up's instructions for tracked agents (worded for the agent's PR workflow, contributor or main; in a workspace whose repositories are all No review, `workflow.noReview` in `scopes.json`, the agent merges its own PR once CI is green, see `mergeLine`; one team repository keeps the team wording), the native tools' guidance (`nativeExtras`, since native tools carry no MCP instructions), and Wait's guidance (`waitExtras`: `waitInstruction` when `FOLLOW_UP_WAIT=1`, or on Paseo 0.16 `backgroundWorkInstruction` when `FOLLOW_UP_BACKGROUND_WORK=1`). Root agents, tracked or not, also get one line on waiting for CI without polling (`checksLine`). Untracked Claude sessions with Wait get only Wait's guidance. On Paseo 0.17 all of it goes in the system prompt instead and the hook leaves it out (see [Session text in the system prompt](#session-text-in-the-system-prompt-paseo-017)). |
| UserPromptSubmit | Starts a turn marker. Repeats the context when it changed (Codex always repeats). Tells a demoted agent once that it lost the main role. For the Overseer, injects the digest. |
| PostToolUse | Marks the turn dirty after shell or edit tools. Says once per session that native tools are detached after a reload. When a shell command polls GitHub for CI (`pollsGithub`), adds once per turn, never blocking, that the agent should call `wait_for_checks` and end its turn ([wait-for-checks.md](wait-for-checks.md)); tracked and untracked root agents. |
| Stop | Blocks the stop once if the turn didn't `sync_workspace` (every turn counts as changed here, [why](#a-turn-end-check-reads-only-its-turn)) (read from `hook-state/sync-<agent>.json`, written by the RPC handler, so any tool spelling counts), or if a root agent (Claude Code or Codex) didn't call `needs_you` (`shouldNudge`, from the one decision below), unless the turn already asked the developer through another tool (PostToolUse records `askedAt` when a call's input is an ask, `isAskInput`; [one decision, one card](#another-plugins-ask)). Also names the agent's due tasks (`pickNudges` over `scopes.json`'s `due`: at most 3, each at most twice and once a day; nothing when none is due; [due by fact](workspaces.md)), though `sync_workspace` and `needs_you` name them first ([below](#a-turn-end-reminder-is-never-an-error)). On Claude Code it continues the turn with `additionalContext`, never a block; Codex gets the block. Never twice in one turn, or while background tasks run. |

## A turn-end reminder is never an error

Invariant 246. Claude Code shows every Stop hook `decision: "block"` to the user as "Stop hook error occurred" (a
`stop-hook-error` notification; Paseo draws it as a warning row under the agent's last message), though the agent only
gets "Stop hook feedback" and the hook worked as designed. So:

- **Most turns need no Stop output.** `sync_workspace` and `needs_you` reply with the caller's due tasks (`due`, the
  `dueBlock` text; `AgentHooks.dueFor`), counted in the same receipt (`hook-state/task-nudges-<workspace>.json`) the
  hook and the turn-end event read, so a turn that made its turn-end calls leaves the hook nothing to say.
- **The last resort continues without a block.** A turn that skipped `sync_workspace` or `needs_you` still gets its
  reminder, as Stop's `hookSpecificOutput.additionalContext` on Claude Code ("non-error feedback… the conversation
  continues"; proven on 2.1.323: the model acts on it, no notification, the next Stop has `stop_hook_active`).
  `stopOutput` decides: Codex (its provider, or the `turn_id` only Codex's Stop input carries) keeps `decision:
  "block"`, the only way its Stop hook continues a turn; Codex turns it into a hidden hook prompt Paseo doesn't draw.
- **Never twice in one turn**: the turn marker's `stopped`, as before.

Measured on the harness's agent runs (`scripts/check-agent-guidance.mjs` hook logs): see the PR.

## Session text in the system prompt (Paseo 0.17)

On a host whose session-open result takes `appendSystemPrompt` (Paseo 0.17.0+, detected by `features.checkoutWorktreeList`,
which 0.17.0 first advertises; 0.16's schema is strict and would refuse the field), the worker puts all of a session's
text in its system prompt (`withSystemPrompt`, `server/session-prompt.ts`): for Claude, for Codex from 0.121
(`codex --version`; older Codex throws on a new thread with plugin instructions) and for every provider without the
hook. One delivery path (invariant 147). It names the parts in `FOLLOW_UP_SYSTEM_PROMPT` (`needsYou`, `action`,
`overseer`, `wait`, `backgroundWork`, `checks`, `workspace`) and the hook leaves exactly those out (`inPrompt`), so on
this path the SessionStart hook adds nothing.

- **The workspace instructions** (`workspace`, `shared/agent-text.mjs` `workspaceText`) follow the role and the PR
  workflow, which can change mid-session. The worker records the hash of the text it put in the prompt
  (`hook-state/prompt-<agent>.json`, `""` for a root agent with none yet). A change (enrolled, made main, demoted, the
  workflow switched) reaches the agent once, through whichever comes first: its next Follow-up tool result, led by
  "Follow-up's instructions for this session changed…" (`changedInstructions`, any provider), or the hook's next
  prompt (Claude Code, Codex). Each records the new hash, so the other stays quiet, and Codex no longer gets the text
  again every turn.
- **Compaction and resume:** the system prompt survives both as it is, and SessionStart, which re-runs on each, adds
  nothing (it used to re-add the workspace text: ~1.8k tokens for a main agent on every compaction, resume and plugin
  reload). A setting changed mid-session (the inbox turned off) reaches the system prompt at the session's next open.
- **The Stop hook's sync reminder** is one line naming `syncCall` on every path; it never re-sends the workspace text
  (the hook already gave it this session; the old path re-sent ~5.8k chars per continuation). A turn that settled its
  batch (`acknowledge_batch` completed or blocked, `AgentHooks.acknowledged`) counts as synced and as its `needs_you`, so it draws no reminder and no nudge (`settled-<agent>.json`).
- **Who gets what doesn't change**: `tests/session-prompt.test.ts` runs every role (main native and stdio, contributor,
  untracked root, the Overseer, a subagent, recovery, a background helper) on both paths and checks that the system
  prompt plus the hook equal what the hook alone added, each part once. Recovery and background agents get nothing
  (invariant 9). `tests/tool-budget.test.ts` holds each role's injected text, per event, to a budget.
- On an older host or provider, nothing changes: no `appendSystemPrompt`, no flag, the hook adds it all.

## Other providers

Paseo runs agents on more than Claude Code and Codex (OpenCode, Pi, Oh My Pi, Copilot, Cursor, Kimi, Kiro, any ACP
agent), and Follow-up's hook lives only in those two. Every feature still works on every provider, from one capability
model, `providerCaps` (`shared/provider-support.ts`, an-agent-on-any-provider-gets-follow-up); no feature checks a
provider id of its own.

- **Tools and `needs_you`**: the same as on Claude or Codex, native through Paseo's agent MCP (or the bridge).
- **Instructions** (`instructions`): on Paseo 0.17 `withSystemPrompt` puts all of what the hook's SessionStart would
  add in the system prompt (`hooklessParts`): the tracked workspace's instructions (`workspaceInstructions`, exported
  `shared/agent-text.mjs` `workspaceText`, the same text the hook adds), the
  role texts and the checks line. `tests/session-prompt.test.ts` checks, for every role, that the prompt equals what the
  hook alone adds on Claude. Paseo passes it to OpenCode, Pi and plugin providers. ACP agents don't take a plugin's
  system prompt yet, so the same text is a tool, `follow_session_instructions` (`instructionsTool`), whose description
  tells the agent to read it first and after compaction; no `FOLLOW_UP_SYSTEM_PROMPT` claim. Which providers are ACP
  comes from Paseo's config (`isAcp`): a built-in ACP id, or any provider whose `extends` chain reaches one.
- **Turn-end checks** (`turnEnd: "event"`, also a Codex that won't run the Stop hook, [above](#when-codex-doesnt-run-the-hooks)): the Stop hook's checks (sync after a turn that changed something, the
  `needs_you` nudge, due tasks) run from Paseo's turn-end event instead (`server/turn-end.ts`), with the hook's own
  words and the same decision (`turnEndDecision`, [one turn-end decision](#one-place-for-the-words-one-turn-end-decision)). An event can't block a
  stop, so they go as one queued message after the turn, only when something is due, never into a running turn and
  never after the agent started a newer turn (that turn's own end is checked; `turnEndDelivery`, invariant 247), never for the turn that message
  started (told from that turn's own prompt, so a worker restart in between can't start a loop), and only to the agent
  whose turn just ended (it is loaded). The `needs_you` nudge, free in-turn on a hook but a whole turn here, follows
  only a turn the developer started (their message or a card answer), never a repair, a recovery or another agent's
  message. Due tasks share the hook's receipt. A turn that only compacted is never checked (`compactionOnly`,
  invariant 130). A turn that asked the developer through another tool gets no `needs_you` nudge, and that call
  counts as no change for the sync check (`askedElsewhere`). The check reads only the ended turn's own items, each
  once ([below](#a-turn-end-check-reads-only-its-turn)).
- **Wait** (`wait`): every provider with a shell tool. Outside Claude Code the prepared command detaches itself
  (`nohup … &`, its output in the job's `output.log`), so any shell tool can start it; see [wait.md](wait.md).
- **Not there**: the per-turn context (the Overseer's digest, the demoted and detached notices, which the Overseer and
  the tools' own results carry instead) and the polling nudge, which only a hook can add mid-turn.
- **Read-only jobs** (`guard`): see [ai-roles.md](ai-roles.md). `providerNotes` says in Settings → Agents' one block
  only what a provider the developer has can't do: an ACP agent's instructions come through a tool, and with Summaries
  on a provider without a guard, its linked items, Compass and Ask don't read (`guardAction`: use, turn on or install
  one that can, never a pick the developer can't make).

## When Codex doesn't run the hooks

Codex runs a hook from `hooks.json` only after the developer reviews it in Codex's `/hooks`. A hook never reviewed (a
new user, a new Codex home) or changed since (Follow-up rewrote its command or its place in the file, so its content
hash moved) is skipped without a word, so a Codex agent would end every turn with no sync reminder, no `needs_you` nudge
and no due tasks. Invariant 179, a-hook-codex-doesnt-run-falls-back:

- **Codex says what it runs.** `CodexHooks` (`server/codex-hooks.ts`) asks Codex's app server: one short-lived `codex
  app-server` with Follow-up's `CODEX_HOME`, `initialize`, then `hooks/list`, which gives each hook its command, whether
  it is on and its `trustStatus` (trusted, untrusted, modified, managed), computed by Codex (`listCodexHooks`). Follow-up
  never re-derives Codex's hash and never reads `config.toml` or `auth.json` itself. Its hooks are the ones whose command
  runs its `agent-hook.mjs` (`readCodexHooks`). A Codex without `hooks/list` (from before hook review) runs every hook.
- **Which Codex home.** The one Codex agents use: the `CODEX_HOME` in Paseo's provider settings for Codex
  (`agents.providers.codex.env`), else the worker's own (`codexHomeFor`, index.server.ts). Follow-up installs its hooks
  in that home too (`AgentHooks.addCodexHome`, removed on stop like the others), so there is something to review, and
  asks Codex about that home; each home keeps its own answer.
- **When it asks.** When a Codex session opens (at most `CODEX_OPEN_WAIT_MS`, so the session's instructions can follow
  the answer), when a Codex agent's turn starts, and when setup's checks run while Paseo has Codex on (so the row below
  shows before any Codex agent runs), and only when that home's `hooks.json` or `config.toml` changed
  (size and modified time) since it last asked, one check per home at a time; never at worker start, so a host without
  Codex on never runs Codex. Until Codex has answered the Stop hook is assumed to run, as before; a check Codex doesn't answer is tried
  again after `CODEX_HOOKS_RETRY_MS`.
- **The fallback.** While Codex won't run Follow-up's Stop hook, `providerCaps(provider, { hooksRun: false })` makes
  Codex a provider without the hook: the turn-end event covers its agents ([below](#other-providers)), one queued message
  after a turn with something due. Exactly one of the two acts: the event stays quiet while the Stop hook runs. A review
  takes effect at the next Codex turn.
- **The instructions.** Nothing adds them unless the session open does (`withSystemPrompt`'s `hooksRun`): on Paseo 0.17+
  (and Codex 0.121+) the system prompt carries them, as for every provider without the hook; before that, the session's
  first turn-end message carries them once (`TurnEnd.pending`), even when nothing else is due. Not a tool: Codex shows a
  model its MCP tools only when the model searches for one, so a tool's "read this first" never reaches it (2026-11-29:
  on Paseo 0.15.4 a Codex agent with unreviewed hooks got no Follow-up text at all, and given the ACP agents'
  `follow_session_instructions` it never looked and said it had none).
- **Said once.** The checks step (Settings, and setup) shows one "Codex hooks" row while any of Follow-up's four hooks
  doesn't run: Codex skips Follow-up's hooks until you approve them; type `/hooks` in Codex and approve the ones that run
  `agent-hook.mjs` (`toolsCheck`, `shared/onboarding.ts`).
- **Not covered:** a `CODEX_HOME` set per agent in its own launch env rather than the provider's settings.

## One place for the words, one turn-end decision

Everything Follow-up says to an agent is in `shared/agent-text.mjs`, and the turn-end checks are decided by
`turnEndDecision` in `shared/turn-checks.mjs` (invariant 147). The hook and the bridge import both from the repository;
`scripts/build.mjs` inlines them into `hook-source.ts` and `mcp-source.ts` (`scripts/inline.mjs`), so the files the worker
writes to the data directory still import nothing. A test that runs the hook from a temp directory writes the shipped
copy (`tests/support/shipped.ts`).

The decision takes facts, never a provider: a tracked agent (main or contributor) that changed something and didn't
sync is reminded to; a root agent that isn't a contributor (a tracked main, or a root agent outside any tracked
workspace), with the inbox and its nudge on and no permission prompt, that didn't call `needs_you` or ask through
another tool, is nudged; a tracked agent's due tasks are named. The Stop hook counts every turn as changed (the
instructions ask for a sync every turn) and acts in the turn; the turn-end event sees the turn's timeline, so it counts
only a turn that changed something, and nudges only a turn the developer started, since its message costs a turn.

## Where each rule lives

Each rule Follow-up tells agents has one home (invariant 208, `agent-text-has-one-home`):

- **A tool's description**: what the tool does and what each field means, only what an agent needs to decide whether
  and how to call it.
- **The tool's reply or refusal**: a rule that matters only once a field is set. `update_obligation` adds the trigger
  rules (`triggerNote`) or the stakeholder-reply rules (`communicationNote`) to its reply's `note` when the call sets
  `trigger` or `communication` (`fieldNotes`); `ask_question`'s reply says how answers arrive. A rule code already
  enforces with a clear refusal isn't said ahead of time.
- **The session text**: turn-level behaviour (quiet bookkeeping, sync and `needs_you` before a turn ends, how batches
  and answers arrive) and the one-line "when X, call Y" triggers (`note_question`, `link_item`, `show_card`,
  `wait_for_checks`, Wait), which stay here because a host with tool search may not show a tool's description until
  the agent loads it.

`tests/tool-budget.test.ts` holds the bytes: a main agent's tool definitions as Claude Code sends them (total, per tool,
per description) and each role's session text. Measured 2026-12-02, before → after: tools 20,494 → 16,251 bytes (22
tools; update_obligation 4,498 → 2,696), a tracked main agent's system-prompt block 8,134 → 3,645 characters.

## A turn-end check reads only its turn

Invariant `a-turn-end-check-reads-only-its-turn`: whatever decides a turn end reads that turn's own items, each once.

- **The event path** reads the turn through `TurnTimeline` (`server/turn-timeline.ts`): the turn start's read plus
  what's new since. Paseo's `after` read hands back an entry whole, under its first row's seq, whenever any row it
  collapses is newer than the cursor, so a tool call the turn start read `in_progress` comes back `completed` at the
  turn end. `mergeReads` keeps one copy per entry, the newest read's. `ownTurn` drops an entry tagged with another
  turn's `turnId` (Paseo tags each entry; the prompt is always kept), and a second reader of a turn gets that turn's
  read, never another turn's. The decision itself counts each call once (`turnCalls` in `shared/turn-checks.mjs`: one
  per `callId`, the finished copy deciding), so `askedElsewhere` and the sync check's "changed" read the same calls.
  2026-11-28 walk with a question-board plugin (an ACP agent): an ask-only turn held the ask twice, unfinished and
  finished; the unfinished copy counted as a change (sync reminder) while the finished one kept the nudge quiet.
  Guarded by `tests/turn-end-own-items.test.ts`.
- **The Stop hook** (Claude Code, Codex) never reads a timeline: its facts are this turn's own by construction, from
  the turn marker UserPromptSubmit writes (`startedAt`) and what PostToolUse records after it (`askedAt`, `dirtyAt`).
- **Why the hook keeps `changed: true`.** "Changed" can't be decided from the turn's items there, because the hook
  never has them: PostToolUse runs once per call that finished without an error, so a call that failed part way (a
  script that wrote files, then exited non-zero) leaves no trace, and an unseen change is not "no change" (invariant
  7). The hook's bookkeeping instructions also ask for a sync every turn, "including when no changes are needed", and
  the reminder costs no extra turn: it is said in the turn being stopped. The event path sees the whole timeline,
  failed calls included, and its message costs a whole turn, so it reminds only after a turn that changed something.

## Env flags

The worker sets these at `agent.session_open`:

- `FOLLOW_UP_TOOLS`: `native` or `stdio`.
- `FOLLOW_UP_PROVIDER`.
- `FOLLOW_UP_ROOT`.
- `FOLLOW_UP_BRIEF`: the provider, when the nudge applies.
- `FOLLOW_UP_SYSTEM_PROMPT`: Paseo 0.17, the parts already in the system prompt (comma-separated), `workspace` included.
- `FOLLOW_UP_OVERSEER`.
- `FOLLOW_UP_RECOVERY`.
- `FOLLOW_UP_CLI`: the bridge path.
- `FOLLOW_UP_WAIT`.
- `FOLLOW_UP_BACKGROUND_WORK` (Paseo 0.16, instead of `FOLLOW_UP_WAIT`).

Tests: `tests/agent-hooks.test.ts` and `tests/hook-native.test.ts` (the hook is imported with
`FOLLOW_UP_HOOK_IMPORT=1`, so `main()` doesn't run), plus `tests/session-mcp.test.ts`.

## Another plugin's ask

Another plugin can have its own ask-the-developer tool (a question board's `*_question_ask`, Claude Code's
AskUserQuestion). A turn whose ask went through one already put its decision in front of the developer, so neither
the Stop hook nor the turn-end event nudges `needs_you` for it: the agent would restate it as a second card
(`one-decision-one-card`, invariant 73). An ask is told by its input's shape, never by tool name: a question with
choices, `{question, options[]}` or `{questions: [{question, options[]}, …]}`, from a tool that isn't Follow-up's, that
finished without an error. A bare `question` with no choices is a lookup (a docs or code search), not an ask.
`isAskInput` in `shared/turn-checks.mjs` is the rule (the hook carries it inlined), `askedElsewhere` in `shared/ask-shape.ts` reads a timeline with it, and
`tests/other-ask.test.ts` checks both agree. The sync check and due tasks are unchanged.

## Outside runs

While a workspace has another plugin's run (Progress first; [outside-runs.md](outside-runs.md#what-agents-hear)),
`scopes.json`'s entry carries `run`, and the hook adds three things. The run line, said only when it changes
(`runLineChange`, recorded in `hook-state/run-line-<agent>.json`): every SessionStart, then the first prompt after the run
opens or closes. An open ask from this agent counts as `askedElsewhere` at every Stop, read from the file (it re-reduces
the run with the inlined `shared/progress-run.mjs` when the file moved during the turn). A bookkeeping turn (the run file
moved, the tree's fingerprint didn't, no Follow-up tool ran: `bookkeepingTurn`) gets no sync reminder and no nudge; the
print is taken at UserPromptSubmit (`print` in the turn marker) and at Stop, and PostToolUse marks a Follow-up tool
(`followAt`). Providers without the hook get the same decision from the turn-end event (`TurnEnd`'s `print` and `runLine`
deps) and the run line in their next Follow-up tool result or turn-end message.

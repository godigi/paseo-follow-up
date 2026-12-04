# Settings, onboarding, release notes and trust bypass

## Where settings live

| Setting | Stored in | Code |
| --- | --- | --- |
| Display (header button, sidebar item, Dispatch's sidebar row, composer pill, cards in chats, inbox, closed-PR flags, brief nudge, Summaries, Overseer, ranker, trust bypass, Home's order) | Paseo host settings document `display` (`displayPreferences`). It's host-scoped and keeps older saved sidebar values. | `shared/display.ts`, `client/display.tsx` |
| Question mode | host settings `questionPreferences` | `shared/questions.ts` |
| Following, projects, per-workspace exceptions; its Advanced section: the active window (`activeWindowDays`) and repairs at once (`maxAutoSends`) | `state.json` | `shared/settings.ts`; RPCs `follow.follow-settings`, `follow.set-follow-settings`, `follow.project-settings`, `follow.set-project-tracking` |
| Agents (incl. Dispatch, role `dispatch`) and Wait | `agents.json` | [ai-roles.md](ai-roles.md), [wait.md](wait.md) |
| Shipping PRs | `pr-workflow.json` | [prs.md](prs.md) |
| PR statistics (which repositories are on, window, team filter, hidden people, clock, GitHub share) | `stats.json` | [pr-stats.md](pr-stats.md), `client/pr-stats-settings.tsx` |
| Reviewers | `reviewers.json` | [prs.md](prs.md) |
| Dispatch: Dispatch's actions (order, shown, edits), team rules, bases per project, the no-team rule | `dispatch.json` (with Dispatch's records) | [dispatch.md](dispatch.md#settings), `client/new-settings.tsx` |
| Morning brief: this week's plan link and the Linear queue (states, sweep time, since, time zone, workdays) | `morning-brief.json` | [morning-brief.md](morning-brief.md#settings) |
| View state: settings category, settings folds, Home group folds, What's new "seen" | Paseo 0.16 device settings document `follow-up-view`, with localStorage as the first-paint cache; on 0.15, localStorage (memory on the phone) | `client/view-store.ts`, `shared/settings-nav.ts` |

- **Booleans** use positive `enable_` names. Fields only ever gain defaults, so documents saved by older versions
  keep parsing.
- **Home's order** is the Display field `home_sort` (absent until first chosen, read as Priority), and **the sidebar
  view's** is `sidebar_sort` (2.6), so the sidebar can read Recent while Home reads Priority. Each surface's Display
  menu Sort writes only its own key, and each is the same on every device. The first client to read a document with
  `home_sort` and no `sidebar_sort` copies one into the other, once (`homeSortSync`), and a write while the other is
  still unset stores what that surface shows (`sortPatch`), so nothing changes until the developer changes one.
  `set_display` with `{ values: { home_sort: "recent" } }` sets both, as before; `sidebar_sort` sets the sidebar's.
- **How Home's list is arranged** is the Display field `home_view` (`shared/home-arrange.ts`): grouping
  (`status`, `project`, `none`), title (`title`, `branch`), show (`branch`, `project`, `pr`, `labels`, `time`),
  `projects` and `labels` filters, and `show_background`. The Display menu on Home and in the sidebar view writes it;
  `set_display` takes a partial one (`{ values: { home_view: { grouping: "project" } } }`). A saved `home_sort` of
  `project` (the old By project) is read as grouping Project with Priority and written back once.
- **Home's right pane width** is the Display field `home_detail_fraction`: the pane's share of Home's width, 0.2 to
  0.8, absent until first dragged (read as 0.42). Dragging the divider (or moving it with the keyboard) writes it once,
  on release, through `writeDisplay` (`shared/display.ts`); `set_display` sets it with
  `{ values: { home_detail_fraction: 0.5 } }`, and the Display feed brings an agent's change to an open Home.
- **Catch up's queue rail width** is the Display field `catch_up_rail_fraction`: the rail's share of the Catch up
  screen on a desktop, 0.16 to 0.5, absent until first dragged (read as 0.28). It saves the same way as Home's right
  pane; `set_display` sets it with `{ values: { catch_up_rail_fraction: 0.3 } }`.
- **Opening a workspace** is the Display field `open_workspace_on`: `view` (the default when absent) or `chat`. A row in
  Follow-up's sidebar list and Home's Open open the workspace's view as a main-area tab (`follow-up-view`) or its
  main agent's chat; Cmd/Ctrl-click opens the other one (`rowOpens`, `shared/display.ts`). Enter on a Home row still
  opens the chat (invariant 57). Settings → Chats & display → Opening from the sidebar and Home picks it; `set_display` sets it with
  `{ values: { open_workspace_on: "chat" } }`.
- **Language** is the Display field `language` (invariant 199, [translations](translations.md)): `app`, Same as Paseo
  (the default when absent), or a language Follow-up ships, each listed in its own name. It changes only Follow-up's
  screens. Settings → General → Language picks it, a row shown only once Follow-up ships a second language (with
  English alone a picker has one real choice; `languageRowShown`); `display_settings` lists the choices as `languages` and
  `set_display` sets it with `{ values: { language: "en" } }`, refusing a language Follow-up doesn't ship.
- **New workspace view (beta)** is the Display field `enable_new_workspace_view` (default off): the workspace view as
  an index and a reader ([client](client.md#the-new-workspace-view-beta), invariant 220). Off draws today's view
  unchanged. Settings → Inbox & display → Opening from the sidebar and Home; `set_display` sets it.
- **Show Follow-up beside the chat** is the Display field `enable_dock_beside_chat` (default on): every chat Follow-up
  opens (a sidebar row on the chat setting, Home's Enter and Open, Open chat in the workspace view's More and its tab)
  docks the workspace view in the side panel beside it; off opens the chat alone (`rowOpenSteps`' `dock`,
  `dockBesideChat` in `client/open-steps.ts`). Settings → Chats & display → Opening from the sidebar and Home, under the select.
- **Agent cards and Questions you ask in chat** (Settings → Chats & display → In your chats; until 2.7 a card under Agents → Questions) are the switches that take a 2.6 feature away from agents
  (`settings-turn-features-off-for-agents`, invariant 193): `enable_cards` (cards in the workspace view, `show_card`)
  and `enable_chat_questions` (a question asked in an agent's chat lands in Your questions, `note_question`), both on by
  default. Off, the tool is never listed or callable (`featuresOff` in `shared/agent-text.mjs`, read by `toolList`,
  the native attach and the per-call check) and the words about it leave the workspace text and the bridge's
  instructions, so it costs no tokens. The worker writes both into `brief.json` for the hook and the bridge. A session
  keeps the tool list it opened with, but a call after the switch is turned off returns `featureOffError`, and the
  changed workspace text reaches the agent once (`changedInstructions`). Cards off also draws no card, no link to one
  and no spec card (`useCardsOn`); the saved cards stay and come back when it's on. `/ask` and asking from the panel or
  Home don't use `note_question` and keep working.
- **Summaries** is the Display field `enable_summaries` (default on), the switch on the Summaries row in Settings →
  Agents and setup (`SWITCH` in `client/job-rows.tsx`). Off is fully off (`off-means-fully-off`, invariant 242): no
  Summary job on any path, nothing drawn (the line under the title shows the goal, as before a sentence exists), no
  Rewrite summary, and `workspace_about` is taken from agents (`FEATURE_TOOLS`). The row says what it costs
  (`ROLE_COST`): up to 6 short calls an hour and 60 a day.
- **Cards in chats** is the Display field `enable_chat_cards` (default on), Settings → Chats & display → In your chats:
  the card at the end of an agent's turn (`BriefTimeline`'s append) and Follow-up's chat transformers (repairs,
  answers, Done, created agents, tool rows; `chatCardsOn` in `client/display.tsx`). Off, the worker appends nothing and
  chats show Paseo's own rows; a card a later feature adds to chats asks `chatCardsOn` too. `set_display` sets it.
- **Settings → Chats & display is grouped by what a switch touches** (2.7): In your chats (Composer pill, Cards in
  chats, Ask agents to state what they need, Agent cards, Questions you ask in chat), Where it shows (Sidebar item,
  Workspace header button, Needs-you inbox, Flag merged and closed PRs), Opening from the sidebar and Home, Keyboard.
  Jobs that spend model usage on their own are Settings → Agents, each with its switch and cost; Auto-send is Settings
  → Following.
- **Search from anywhere** is the Display field `search_shortcut`: `mod-shift-k` (⌘⇧K on a Mac, Ctrl+Shift+K elsewhere; the
  default when absent or saved as the retired `mod-slash`), `mod-shift-h` or `none`. Settings → Chats & display → Keyboard picks it (web
  and desktop only); `set_display` sets it with `{ values: { search_shortcut: "none" } }`. No choice is a key Paseo
  binds (`PASEO_BOUND`, `shared/search-key.ts`; invariant `every-shortcut-is-configurable-and-never-paseo-s`).
- **Dispatch from anywhere** is the Display field `new_shortcut`: `mod-shift-n`, `mod-shift-o` or `none`. Unset means the
  host's default: ⌘⇧N (Ctrl+Shift+N) in Paseo's desktop app, ⌘⇧O (Ctrl+Shift+O) in a browser tab, where Chrome keeps
  Ctrl/Cmd+Shift+N for a new incognito window. A pick wins everywhere. It opens Dispatch ([dispatch.md](dispatch.md#the-dialog)).
- **Display fields** are read and written by agents through `display_settings` and `set_display`
  (`DISPLAY_TOOLS` in `server/agent-parity.ts`, PARITY key `settings.display`).
- **View state is per device; settings are per host** (invariant 22, `view-state-is-per-device-settings-are-per-host`).
  View state is how this screen looks on this device: the settings category, which sections are folded, Home's group
  folds and the What's new version last seen. On Paseo 0.16 it lives in the device settings document `follow-up-view`
  (`{ migrated, entries }`, keyed by the old localStorage names). The worker and agents never see it, so it has no
  tool and no PARITY entry. Anything an agent can set stays host-scoped: `home_sort` is a Display field on purpose
  (`tests/view-settings.test.ts` fails if it ever moves to a device document).
  - **Where 0.16 keeps a device document.** The app stores it with AsyncStorage under
    `@paseo:plugin-device-settings:follow-up/follow-up-view`. On web and desktop AsyncStorage is `window.localStorage`,
    which is where Follow-up already kept this state, so nothing changes there. On the phone it is native storage:
    the category and folds now survive reopening the app (before, they were memory only). A plugin reinstall keeps
    it; an app reinstall or cleared app data does not.
  - **No flash.** Reads take the document's value once it loads, else the localStorage cache, and every reader
    re-renders when the document arrives (`useViewVersion`). The first paint is the cached value, never the default.
    What's new waits for the document before deciding, so it never shows from a stale "seen".
  - **Migration.** The first time a device loads an empty document, it copies its view keys from localStorage and
    marks it `migrated: true`; a migrated document is never overwritten. Writes still go to localStorage too, as a
    cache and a downgrade path, for one release.
  - **Home group folds** persist per device, except Needs you: it opens on every mount, and closing it holds only for
    that mount. Quiet and Older start closed until the developer opens them.
  - **0.15.** `useSettings` is missing there, so nothing syncs and view state stays in localStorage, else memory.
  - **Manual check (the harness can't drive the phone):** on the phone app, pick a settings category and fold a
    section, close the app fully, reopen it: the same category and folds come back.
- **The settings screen.** `client/settings.tsx` (categories), `client/settings-shell.tsx` (collapsible blocks) and
  `shared/settings-nav.ts` (categories, summaries, saved view state). `client/settings-screens.ts` registers them
  with Paseo (`settings-link-lands-on-its-category`):
  - **Paseo 0.16 and later:** one settings screen per category, in the same order. Paseo draws them as tabs on
    Follow-up's plugin page, so Follow-up draws no tabs of its own. General keeps the old screen id `projects`.
  - **Paseo 0.15:** one screen, `projects` ("Follow-up"), with Follow-up's own tabs (a phone gets the category list),
    because 0.15 would list every settings screen as its own row in the plugin's ••• menu.
  - Every link into settings calls `openSettings(category)` (Home, the panel, the header, setup, the version mark,
    ⌘K), which remembers the category and opens the screen that shows it; without a category it reopens the last one
    this device showed. Nothing writes the category and then opens settings. Legacy screen ids still open the
    one-screen page. Guarded by `tests/settings-screens.test.ts`.

## Adding a setting

First, pick where it lives:

- **A host-wide switch for what Follow-up shows or does** (most switches) goes in `displayPreferences`. Add a field
  with a default to the schema in `shared/display.ts` and a row in `client/display.tsx`.
  - No new RPC is needed: the client uses the host's `settings.display` document.
  - Agents get it for free through `display_settings` and `set_display`, so there's no new tool.
  - The server reads it with `displaySettings.read()`, and an unreadable document means defaults.
- **Something that configures one of Follow-up's agents** goes in `agents.json`, as `enable_wait` does.
  1. Add the field to `AgentSettingsFile` and `parseAgentSettings` in `shared/agent-settings.ts`, and to the view
     schema.
  2. Add a getter and setter to `AgentSettingsStore` in `server/agent-settings.ts`. Write the field only when it
     differs from the default.
  3. Add a dedicated RPC in `shared/contracts.ts` (like `follow.set-wait`) and its handler in `index.server.ts`.
     Return the full agent settings view.
  4. Add a planned `RPC_TOOLS` entry and a `PARITY` entry in `server/agent-parity.ts`, the tool tuple in
     `server/mcp.mjs`, the name in `AGENT_TOOLS` (`server/agent-actions.ts`), and the tool count in
     `tests/mcp-usage.test.ts`. Then run `npm run prepare`.
  5. Add the UI in `client/agents.tsx` (a per-job control goes in the row's More, `RoleMore`) and the copy in `shared/`.
  6. Add tests in `tests/agent-settings.test.ts`, lines in [rpcs-and-tools.md](rpcs-and-tools.md) and here, and
     `changes/<branch>.md`.
- **Following, projects or per-workspace settings** go in `state.json`, through `follow.set-follow-settings` and
  `shared/settings.ts`.

## Getting started (onboarding)

- **Files.** `shared/onboarding.ts` defines the pages (`ONBOARDING_STEPS`: intro, the welcome page, and setup, the one
  step; `stepSchema` reads 2.6's saved steps, `LEGACY_STEPS`, as setup), install detection and the checks schema. `server/onboarding.ts` holds `OnboardingStore`
  (`onboarding.json`) and `ReadinessChecks`.
- **Fresh or existing install** is decided once, before anything writes state. A host with any Follow-up data is
  existing and only gets an offer.
- **An unreadable file counts as finished**, so setup is never forced. While setup is open on a fresh install,
  auto-sends are held (`holdsAutoSends`).
- **Readiness checks** run on demand, cached a minute (`fresh` re-runs them):
  - GitHub (optional, `works-without-github`): `GithubSetup.check()` (`server/github-setup.ts`), then the signed-in
    login over the in-process client (`restAs(null, "user")`). Missing or signed out is an `off` row with the install
    link (`fix.url`, drawn as Get the GitHub CLI) and `gh auth login` to copy, never a failure;
  - the provider snapshot;
  - Paseo's `config.json`;
  - the count of `hook-state/native-*.json`.
- **The one step** (`setup-asks-only-what-must-be-chosen`, invariant 243, `SetupStep` in `client/onboarding.tsx`) has
  four parts: What Follow-up needs (the checks), In your chats (Cards in chats, Composer pill, Ask agents to state what
  they need, Trust bypass agents), On its own, with your model usage (Follow every workspace, Auto-send repairs, then
  the Summaries and AI priority job rows, `SETUP_JOBS`, each with its cost, `ROLE_COST`; AI priority starts off on a
  fresh install, `rankerEnabled`), and one line per Settings
  category saying what's there (Following, Agents, General with "updates install on their own", Chats & display).
  Shipping, reviewers, the update mode, the other agents' models and the sidebar's Dispatch row are Settings only.
- **Choices** write through the same RPCs and settings document the Settings screen uses (`CHOICE_WRITES`).
- **Setup's step and Settings → Agents share one component.** `client/job-rows.tsx` (`JobRows`) renders both;
  setup passes `brief` (Q161), so each helper is one line (`JobLine`: its name, the model it will use, Change, which
  opens the same pickers, and its switch), plus a line only when it can't run;
  `shared/job-rows.ts` decides what each row says (`jobRow`: what the job does, the current pick, the Recommended
  chip, the need line, an amber line when the saved provider can't run here), the header (`jobsHeader`, with Use
  recommended) and what Use recommended saves (`recommendedEntry`: provider, model and effort only; limits and
  schedule stay). The surfaces differ only in which jobs they list (`SETUP_JOBS`: Summaries and AI priority; `SETTINGS_ORDER`: every role), Settings' per-row More
  (Permissions, limits, AI priority's schedule, Reset to defaults) and setup's `preselect`, which fills in a
  recommendation only for a job with nothing saved whose default can't run here. `tests/job-rows.test.ts` fails if
  either surface grows row content of its own.
- **No empty step** (`every-setup-step-has-something-to-do`, invariant 119): there is one step, and its checks name
  only what applies here (no provider row for one the developer lacks, GitHub as optional).
- **Providers in the checks:** a provider Paseo is still loading is `pending` ("still checking"), and the step asks
  again (`fresh`) every 3 s for up to a minute; with no provider at all there's one `warn` row, Agents, saying to set
  one up in Paseo, and no provider row under it. Only providers that are there, still being checked or used by a helper get a row, so a developer with only Pi
  never sees Claude Code and Codex as missing. When another provider runs the helpers, a missing provider that only AI
  priority uses is `off` (optional: AI priority runs only where a job can have no tools: Claude Code, Codex, OpenCode
  or Pi), and its fix never offers to switch AI priority to a provider it can't run on. The step's lead says Follow-up
  works with every agent Paseo runs.
- **Trying it as a stranger:** `node scripts/screenshots.mjs --only onboarding --variant <v>` packs the plugin, installs
  it on a fresh PASEO_HOME with no mcpproxy and walks both pages: `no-gh` (no GitHub CLI, Claude), `claude`,
  `codex`, `other` (only a plugin provider, standing in for any other provider) and `none` (no provider, no gh).
- **Setup is one popup** (`setup-is-one-popup`, invariant 123): a dialog on desktop, a sheet on a phone. The intro
  step is its welcome page (the logo, the pitch, four features, Set up Follow-up, a quiet What's new link), the one
  step follows with "2 of 2" and a progress rule, and Finish shows a done page. `SetupGate` (`client/setup-gate.tsx`)
  draws it on whichever surface mounts first (Home, the panel, the sidebar item), once per app session. Close puts it
  away on every device (`set-onboarding` `close`; the older per-device `follow-up.setup.closed` view key is still read
  and told to the host once): setup stays on its step and Home shows "Finish setup" (`start`), which opens it there.
  Setup ending or Set up again clears the Close.
- **Setup never shows twice** (`setup-never-shows-twice`, invariant 244): the gate decides nothing while the host's view
  or this device's saved Close is unknown. A finished or skipped setup reopens only on `restart` (recorded as
  `reopenedAt`); `start` never reopens it, and Close on a reopened setup puts it back as it was (`reopenedFrom`). The worker logs every status change with its action, and repairs once a
  settled record left on its welcome page with no recorded restart (`repairReopened`). The rules are
  `shared/setup-popup.ts`; the frame, welcome and done pages are `client/setup-dialog.tsx`; the session (which surface
  draws it, the done page) is `client/setup-ui.ts`. The desktop dialog keeps one height, so steps never resize it.
- **RPCs:** `follow.onboarding`, `follow.set-onboarding`, `follow.onboarding-checks`. **Tools:**
  `onboarding_status`, `onboarding_checks`, `set_onboarding`. **UI:** `client/onboarding.tsx` (the steps),
  `client/setup-gate.tsx`, `client/setup-dialog.tsx`.

## Release notes, What's new and updates

- **Release notes.** `shared/changelog.ts` parses `CHANGELOG.md`, decides when What's new opens and what it lists.
  `shared/version.ts` orders versions (semver with prerelease identifiers) and selects channels.
- **What's new opens after every stable update.** The rule: What's new opens after a stable update that brings new release notes, unless the switch is off; betas never do (only
  stables carry notes). New notes means a CHANGELOG.md section newer than the version that device last saw; with none,
  no sheet. `whatsNew()` in `shared/changelog.ts` is the one place it lives. The sheet opens once per device (an rc,
  a minor's as much as a major's, carries its version's section and counts as its release; betas stay quiet). A first install, onboarding and a downgrade are recorded quietly too. Settings → General's **Show What's new after updates**
  switch (`enable_whats_new` in `updates.json`, default on; agents: `updates_status`, `set_updates`) turns it off:
  each update is then recorded as seen without the sheet, so turning it back on never brings old notes, and Home's
  footer and Release notes still open it by hand. The invariant is `whats-new-after-every-stable-update`, with a grid
  test in `tests/update-announcements.test.ts`. Home's "Updated to X · What's new" needs notes of X's own.
- **Home announces every newer stable in Tell me mode.** `announcesUpdate(from, to)` decides the
  "Follow-up X is available" line for major, minor and patch releases, including a beta to its stable release.
  Prereleases stay in Settings → General. First installs, unchanged versions and downgrades get no available-update
  line, nor do Install automatically and Off. Dismissal is per version (`available:<version>`).
  Invariant `update-notice-every-stable`, grid test in `tests/updater.test.ts`; first-install and version cases in
  `tests/update-announcements.test.ts`. What's new follows its own notes-based rule above.
- **The installed version.** `server/release-notes.ts` reads Follow-up's own install row from the daemon's plugin
  list (`describeSelf`) and the package's `CHANGELOG.md`. It records `versions.json`: the current version, the
  previous one, and the host-wide "seen" record.
- **RPCs:** `follow.release-notes` (tool `release_notes`) and `follow.whats-new-seen` (exempt from parity: it records
  a person closing the sheet).
- **UI:** `client/release-notes.tsx` shows What's new: one scroll like Paseo's own (`notes-read-like-one-feed`, invariant 120). `notesFeed` in `shared/changelog.ts` picks what it holds: every stable version's curated notes up to the installed one, newest first, plus an update's pending notes (the updater's `pendingNotes`, when Settings has read them) above it. Each version has a header row (its number, an Installed pill on the one this host runs, its date on the right, a rule under it), then its intro as the first paragraph and its bullets, headings and images, all shown: no fold, no "See all", no second view. It opens at the newest version after an update and from Home or Settings by hand. Betas never appear: they ship no curated notes, and what they carried is in the next stable's section. The collapsed "Full changelog" lists stay on the GitHub release pages, which the header's open-in-browser icon opens (the phone sheet's "On GitHub" in its pinned footer); the URL comes from package.json's `repository` (`releasesUrl`, the view's `releases`). A curated note's images load by URL (the app may be a phone away from the host), never wider than their CSS size, at the shape the URL gives; one that fails to load is left out. A tap opens it in Follow-up's image viewer (`client/image-viewer.tsx`) over the notes, never in a browser tab; Esc or a click closes the viewer before the notes. Desktop draws the notes in a dialog of its own (the host's Modal has no header actions), as wide as its 720px reading column plus its inset (never past the window less 48px), so text, version rules, dates, screenshots, the credits' rule and the header's icons share one right edge (a screenshot shows larger in the image viewer); phones use the host's sheet. The notes are read once per installed version, not once per app session: after a live update the open app reads them again and What's new opens for the new version (invariant 198, `client/install-scope.ts`). The version marker at the top of Home and the panel (`VersionMark` in `client/updates.tsx`, text from `versionMark` in `shared/updates.ts`) shows only the running version, with no word or dot for the update state. Tapping it opens Settings → General, which shows the update state, Release notes and What's new.
- **Self-update** (check npm, install, watch, roll back) is in [updates.md](updates.md).
- How notes get written is in [releasing.md](releasing.md).

## Trust bypass

`server/trust-bypass.ts` (`TrustBypass`), on `agent.permission_requested`:

- **What it approves.** When the agent's current mode is `bypassPermissions` (Claude) or `full-access` (Codex), it
  approves plain tool permissions that Claude Code still prompts for (compound `cd … && git`, writes under `.git/`,
  and so on). Each approval is logged, redacted, to `trust-bypass.jsonl`.
- **What it never answers:** questions, plan approval, MCP elicitation or auth, or any other mode.
- **The switch.** Display `enable_trust_bypass`, on by default.
- **RPC:** `follow.trust-bypass`, today's count and the recent approvals (tool `trust_bypass_status`).
- **Tests:** `tests/trust-bypass.test.ts` and `npm run test:trust` (a real daemon, in CI).

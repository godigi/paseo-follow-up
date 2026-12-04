<img src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/assets/icon.png" width="80" height="80" alt="Follow-up icon">

# Follow-up

[![npm version](https://img.shields.io/npm/v/paseo-follow-up?color=cb3837)](https://www.npmjs.com/package/paseo-follow-up)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.15-8A63D2)](https://paseo.sh)
[![License](https://img.shields.io/github/license/tomgrin10/paseo-follow-up?color=2563eb)](LICENSE)

**Every agent, one inbox.**

Your agents work in parallel. Your attention span doesn't. Agent tools, Paseo included, are organised around chats:
you visit each one to find out whether it needs you. Follow-up is a [Paseo](https://paseo.sh) plugin organised around
your attention instead. The work comes to you, in one place, ranked.

<img alt="Follow-up: Every agent, one inbox. Home lists every workspace by what it needs from you, with an agent's question and its lettered options open beside the list" src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-slide-1-cover.png">

[![Follow-up in 36 seconds: Home, Catch up, automatic follow-ups, the Overseer](https://cdn.jsdelivr.net/gh/tomgrin10/paseo-follow-up@4b3fc08b7c8176d751c83c37ca471f61db4001ec/docs/screenshots/follow-up-demo-v2-poster.png)](https://cdn.jsdelivr.net/gh/tomgrin10/paseo-follow-up@4b3fc08b7c8176d751c83c37ca471f61db4001ec/docs/screenshots/follow-up-demo-v2.mp4)

36 seconds: Home, Catch up, automatic follow-ups, the Overseer.

## Install

```sh
paseo plugin install npm:paseo-follow-up
```

You need Paseo 0.15 or later and Node 22+ on the machine Paseo runs on; a signed-in GitHub CLI (`gh`) there is optional and turns on PR tracking. It works with any agent Paseo runs. Then open
Follow-up in Paseo's sidebar. A one-page setup checks GitHub and your agents and asks what Follow-up may do on its own
and in your chats, saying what each choice costs.

## What it does

### Every workspace in one place

All your workspaces, across every project, on one screen. Each shows its state, a one-line summary, what each agent
is working on now, and the Linear issues, Slack threads and docs it's about. It's on Home, or always open as Paseo's
sidebar, with your pinned workspaces on top and status counts you tap to filter.

<img alt="Follow-up as Paseo's sidebar: status counts under the filter, the Overseer and two pinned workspaces on top, then Needs you" src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-notes-260-sidebar.png" width="321">

Click a workspace and its view has everything you need to run it: PRs and checks, what needs you, each agent's chat
with a reply box, the questions you asked, tasks and activity. Rest the pointer on an agent's line for its latest
steps.

<img alt="The workspace view: the workspace's PRs and their progress, a question waiting in Needs you, and the main agent's chat" src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-notes-260-view.png">

### Automatic follow-ups, through merge, deploy and after

Before the merge, failed checks, merge conflicts and review comments go back to the agent that made the PR by
themselves. Where your team wants every GitHub comment written by a person, set review comments to Fix only (the agent
pushes the fix and never replies) or Off, per repository, in Settings → Following → Shipping PRs. After it, the tasks an agent recorded come due when the PR merges, when it's deployed, a set number of days
later or at a time you pick, and go back to the agent that owns them: verify it in production, reply in the Slack
thread once it's live, check the numbers again next week. Work isn't done when the agent stops, or even when the PR merges. Merging
and answering stay yours: see [what it never does on its own](#what-it-never-does-on-its-own).

### One inbox of what needs you, ranked by AI

Questions, failed checks, reviews and merges from every workspace, in one list. AI orders it by what your Linear
issues, Slack mentions and review requests say matters most. Agents ask for decisions as cards with lettered options
and a recommendation, so you answer in seconds without opening the chat or loading its context.

Using the Progress plugin too? Its runs show on the agent's line, and its questions and stuck tickets land in Needs
you, answerable right there.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-frame-home-dark.png">
  <img alt="Home: every workspace grouped by what it needs from you, Needs you first, with Billing retries' decision open beside the list as lettered options, A recommended" src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-frame-home-light.png">
</picture>

### An Overseer that knows all of it

One agent with every workspace's context. Ask it anything from Home's search box, like "what's blocked on review?",
and it answers or passes your words to the agent doing the work. It can re-rank the inbox too.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-frame-overseer-dark.png">
  <img alt="Home with the Overseer selected: asked what's blocked on review, it names the two workspaces waiting and why" src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-frame-overseer-light.png">
</picture>

### Agents show their work, and you can ask them

Screenshots, benchmarks, tables or a report an agent wants you to see show up as cards in the workspace view, next to
the question they're about. Ask any agent something from its workspace view, from Home, or with /ask in its chat; the
answer stays in Your questions.

<img alt="An agent's card in the workspace view: before and after latency as bars for p50, p95 and p99, a table of endpoints with the change, and a link to a flame graph" src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-notes-260-cards.png" width="550">

### Catch up

After a meeting or a morning away, go through everything that needs you one card at a time: answer, next, answer,
next. On the desktop or your phone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-catch-up-phone-dark.png">
  <img alt="Catch up on a phone: one card asks whether failed card_declined charges should retry, with lettered options, A recommended" src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-catch-up-phone-light.png" width="300">
</picture>

## Built with itself

Follow-up is built with Follow-up. Its repository went from a first commit on 2026-10-23 to 300 merged pull
requests a month later, almost all of them made by agents working in parallel.

I built it for myself, to keep up with my own agents, and it made me a lot more efficient.

## What it never does on its own

- Merge, request reviewers or archive. Those take your click, or an agent's plan that you confirmed.
- Answer a question for you.
- Wake a resting agent just to read it. It reads the transcript on disk instead.

Everything it adds can be turned off, and off means off: Settings → Chats & display has what it adds to your chats
(the pill, its cards in chats, agent cards, questions you ask in chat, the nudge to say what an agent needs) and where
it shows; Settings → Agents has the jobs that use your model usage on their own (Summaries, AI priority, which starts off
on a new install), each with what it costs; Settings → Following has auto-send.

It runs on your machine with your own GitHub sign-in. [Data and access](docs/data-access.md) says exactly what it reads and
writes.

## On the pull request, too

Add the [Send to Paseo](https://chromewebstore.google.com/detail/send-to-paseo/blflbbgkckbabbkoigpocilbkkmfijfg)
Chrome extension and a pull request on GitHub or Graphite shows the workspace that owns it and what it needs, like
"Needs you · Merge ready". **Open** jumps to its agent in Paseo, or send that agent an instruction from the same popup.
Follow-up can also switch Graphite's **Merge when ready** through it, after you confirm in Chrome.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-send-to-paseo-dark.png">
  <img alt="Send to Paseo open on a GitHub pull request: a Workspace for this PR section with Follow-up's icon, the workspace webhook-retries marked Needs you · Merge ready · agent idle and an Open button, and below it a box to send the agent an instruction" src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/docs/screenshots/follow-up-send-to-paseo-light.png">
</picture>

## Docs

- [Using Follow-up](docs/guide.md): setup, Home, Catch up, the Overseer, the panel, the pill, settings, helper agents,
  updates, reporting a bug, upgrading from 1.x and memory on Linux.
- [Using Follow-up with Progress](docs/progress.md): what shows where when you also run the Progress plugin.
- [CHANGELOG.md](CHANGELOG.md): release notes.
- [AGENTS.md](AGENTS.md): how it's built and how to work on it.

Questions or bugs: ask any agent in Paseo to "report a bug about Follow-up", or
[open an issue](https://github.com/tomgrin10/paseo-follow-up/issues/new/choose).

## Credits

Ideas borrowed, with thanks, from [Progress](https://github.com/stevecastaneda/paseo-plugins/tree/main/progress) by
Steve Castaneda (questions with lettered options; MIT, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)) and
[Better Paseo](https://github.com/RoundRedDot/better-paseo) by RoundRedDot (the grouped Home list).

## Other plugins

[Defer](https://github.com/tomgrin10/paseo-defer),
[Send to Paseo](https://github.com/tomgrin10/send-to-paseo),
[Smart Session](https://github.com/tomgrin10/paseo-smart-session),
[Transcript Search](https://github.com/tomgrin10/paseo-transcript-search),
[Transfer](https://github.com/tomgrin10/paseo-transfer),
[Vitals](https://github.com/tomgrin10/paseo-vitals) and
[Workspace Switcher](https://github.com/tomgrin10/paseo-switcher).

## License

[MIT](LICENSE) © 2026 Tom Gringauz.

<p align="center">
  <img src="apps/web/app/icon.png" alt="Owl-Agent" width="120">
</p>

<h1 align="center">Owl-Agent</h1>

<p align="center">
  <b>Run AI agents as a team. You only make the calls.</b>
</p>

<p align="center">
  <a href="https://github.com/riry521/owl-agents/actions/workflows/ci.yml"><img src="https://github.com/riry521/owl-agents/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.17-339933.svg" alt="Node.js 22.17+">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey.svg" alt="macOS | Linux">
</p>

<p align="center">
  English | <a href="README.ja.md">日本語</a>
</p>

![The Owl-Agent board](docs/images/en/board.jpg)

Owl-Agent is a local orchestration tool where AI agents with different roles work together as a team.

Tell the Advisor what you want. The Manager plans the work, Workers build it in parallel, a Reviewer checks the results, and the finished work is merged into your project.
You are only asked when a decision is needed, such as choosing a direction or handling a failure, and you can answer from your phone.

Agents run through the **Claude Code** or **Codex** CLI you already have installed.

## Features

- **Just talk to it.** Discuss an idea with the Advisor in chat, and it turns the plan into a Work. You can also [reach the Advisor from Slack or Discord](#talk-to-owl-from-slack-or-discord), get notified there, and answer decisions with a button.
- **A team of roles.** Separate agents plan, design, build, and review. Each Worker gets its own Git worktree, so tasks run in parallel without stepping on each other.
- **You only handle decisions.** You get a question only when a choice is needed or a check fails. Decisions always sit at the top of the board.
- **Use it from anywhere.** Install Tailscale and run `owl serve` once, and your phone opens Owl at your own `ts.net` URL. No port forwarding and no login, and only your own devices can reach it. See [Use it from your phone](#use-it-from-your-phone-or-another-computer-tailscale).
- **Picks up where it left off.** All state lives in SQLite. If a process crashes or a provider hits its rate limit, the work resumes automatically.
- **Gets better with use.** Procedures found during work become skills that the Curator keeps improving. Knowledge is stored as Obsidian-compatible Markdown, and project rules are added only after you approve them.
- **Local and safe by default.** Only your own machine can reach Owl unless you opt in. Agent commands go through a permission hook. The Outbound Guard in that hook is a lightweight check that only looks at the destinations of `WebFetch`, `curl` and `wget` (including ones run inside `sh -c`); it is not a wall against network traffic from programs such as `python` or `node`.

## How it works

Owl-Agent follows one idea: **the DB remembers, the Core advances, the AI thinks.**
Instead of asking an AI to remember everything in a long conversation, state lives in the database and a program (the Core) decides who does what next.
Each agent gets only the information it needs for its current task.

```mermaid
flowchart LR
  Owner([You]) -- chat --> Advisor
  Advisor -- creates Work --> Manager
  Manager -- splits into tasks --> W1[Worker]
  Manager --> W2[Worker]
  W1 --> Reviewer
  W2 --> Reviewer
  Reviewer -- verdict --> Manager
  Manager -- done & merged --> Project[(Project)]
  Manager -. decision needed .-> Owner
```

| Role | What it does |
|---|---|
| Advisor | Your counterpart. Shapes the plan and creates Works |
| Manager | Splits a Work into tasks, coordinates them, and makes the final call |
| Worker | Implements tasks. Several Workers run in parallel |
| Reviewer | Verifies each Worker's result |
| Fixer | Takes over a Task after the Reviewer has rejected it twice, using a stronger model |
| Designer / Lead Designer | Designs the work: architecture, data model, API, and implementation approach |
| Librarian / Curator | Organizes and improves knowledge and skills learned from work |

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/en/advisor.jpg" alt="Chat with the Advisor"><br><b>Advisor</b>: talk through an idea and it becomes a Work</td>
    <td width="50%"><img src="docs/images/en/work-detail.jpg" alt="Work detail"><br><b>Work detail</b>: task progress and review results</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/en/decision.jpg" alt="A pending decision"><br><b>Decisions</b>: each option explains what happens if you pick it</td>
    <td width="50%"><img src="docs/images/en/skills.jpg" alt="Skills"><br><b>Skills</b>: procedures grown from real work, improved by the Curator</td>
  </tr>
</table>

<p align="center">
  <img src="docs/images/en/mobile-board.jpg" alt="The board on a phone" width="280"><br>
  Check progress and make decisions from your phone, wherever you are, over Tailscale
</p>

## Quick Start

```bash
# Prerequisites: macOS 14+ or Linux, Node.js ≥ 22.17.0 and < 23, pnpm 10.15.0
git clone https://github.com/riry521/owl-agents.git
cd owl-agents
./setup.sh

# Configure
# setup.sh creates .env from .env.example when it is absent; edit that file.
# If you are configuring before setup, use: cp .env.example .env && chmod 600 .env
# The example defaults to the offline stub provider.
# For a real run, set OWL_PROVIDER=real and select an installed CLI with
# OWL_PROVIDER_ADAPTER=claude-cli/v1 or codex-cli/v1.
# .env is loaded automatically; explicit process environment values win.

# Open a new terminal, then start Owl and open the Web UI
owl open

# Check health
owl status
owl doctor
```

### Automatic detection of `claude` and `codex`

`./setup.sh` looks for the `claude` and `codex` CLIs in `PATH`, in the directories listed in `scripts/provider-search.json`, and in your login shell. When it finds one, it writes these keys to `.env`: `OWL_PROVIDER=real`, `OWL_PROVIDER_ADAPTER` (the first CLI found), and `OWL_CLAUDE_EXECUTABLE` / `OWL_CODEX_EXECUTABLE`.

- Empty values and `OWL_PROVIDER=stub` are filled in. Keys that already have another value are kept unless you answer `y` at the prompt. Without a terminal, pass `--approve-overwrite` to `scripts/setup-provider-discovery.mjs` to approve.
- To change where setup looks, edit `dirs` in `scripts/provider-search.json` (`~` is your home directory, `*` matches one directory level). To use another file, set `OWL_PROVIDER_SEARCH_CONFIG=/path/to/file.json`.

`owl doctor` warns about these cases:

- The `stub` provider is selected, so no AI runs.
- A CLI that is not selected (`claude-cli` or `codex-cli`) is missing.
- The selected CLI is not logged in.

### When setup cannot find a CLI

1. Install `claude` or `codex`.
2. Either add its directory to `dirs` in `scripts/provider-search.json` and run `./setup.sh` again, or write the full path in `.env`, for example `OWL_CLAUDE_EXECUTABLE=/path/to/claude` or `OWL_CODEX_EXECUTABLE=/path/to/codex`. Also set `OWL_PROVIDER=real` and `OWL_PROVIDER_ADAPTER=claude-cli/v1` or `codex-cli/v1`.
3. Log in: `claude auth login` or `codex login`.
4. Run `owl doctor` and confirm there are no warnings.

`setup.sh` adds the repo's `bin/` directory to `PATH` in your shell startup file,
so the `owl` command works from any directory:

| Shell | File |
|---|---|
| zsh | `~/.zshrc` |
| bash | `~/.bash_profile` (macOS) or `~/.bashrc` (Linux) |
| fish | `~/.config/fish/config.fish` |
| other | `~/.profile` |

It adds one line ending in `# owl-agent` and skips this step when the line is
already there. Open a new terminal (or `source` that file) before using `owl`.
If you move the repo, run `./setup.sh` again. Until then, `./bin/owl` works
from the repo root.

### Embedding model

After the build and `owl doctor`, `./setup.sh` runs `owl embeddings`. The first
run downloads the multilingual embedding model (about 130 MB) into
`data/models`, which git ignores. If the download fails, setup prints a warning
and continues; memory search then uses word matching only. Run `owl embeddings`
again later. To skip the download (for example offline), put
`OWL_MEMORY_EMBEDDINGS_ENABLED=false` in `.env` before running setup. See
[Memory search embeddings](#memory-search-embeddings).

Set `OWL_LANG=ja` or `OWL_LANG=en` for CLI and setup messages. If unset,
`LC_ALL`, then `LC_MESSAGES`, then `LANG` determines the language.

The complete dependency inventory, including workspace packages, native build
requirements, optional provider CLIs, and the lockfile policy, is in
[`docs/dependencies.md`](docs/dependencies.md).

## Git push protection and automatic push

Owl's pre-push guard checks outgoing commits for private words. Run these
commands from the Owl checkout. Here, `/path/to/owl` means the Owl checkout and
`/path/to/target-repo` means the repository to protect. Install the guard in the
Owl checkout with `sh scripts/git-hooks/install.sh`, or install it in another
repository with `sh scripts/git-hooks/install.sh /path/to/target-repo`.
`./setup.sh` installs the guard when `OWL_PRIVATE_WORDS_FILE` is set or
`data/private-words.txt` exists; an installation failure produces a warning and
does not stop setup. If the target repository already has a shared
`core.hooksPath` outside the repository, install into that configured hooks
directory with `sh scripts/git-hooks/install.sh --use-hooks-path /path/to/target-repo`.
The installer reads the target repository's effective `core.hooksPath` and
does not change that setting; it leaves other hooks such as `.git/hooks/pre-commit`
alone.

An existing `pre-push` with contents that exactly match the managed hook is
treated as already installed; if it is not executable, the installer enables it.
Any different existing hook is left unchanged;
to chain it with the guard, preserve its input for both commands:

```sh
input=$(mktemp) || exit 1
cat >"$input"
"/path/to/owl/scripts/git-hooks/pre-push" "$@" <"$input" || { rm -f "$input"; exit 1; }
# Read the original input from "$input" in the existing hook.
rm -f "$input"
```

Put the private word list at `data/private-words.txt` in the repository being
guarded, or in the Owl checkout to use one list across repositories. You can
also set `OWL_PRIVATE_WORDS_FILE` to a list at another location; for automatic
push, make it available in Owl's server process environment. The hook checks
the environment path first, then the target repository's `data/private-words.txt`,
then the Owl checkout's `data/private-words.txt`. The default `data/` location
is ignored by Git. Use UTF-8 text with one word or phrase per line; blank lines
and lines beginning with `#` are ignored. Matching uses literal substring
search and does not print the matched word. If no usable list is found, the hook
warns and allows the push without checking it.

```text
# Keep this local; do not commit it.
PRIVATE_WORD_EXAMPLE
```

Automatic push is an opt-in setting for each Project. In the Projects view,
edit a Project and enable **Push automatically when a Work completes**. Projects
start with this setting off. When enabled, Owl pushes the base branch to its
configured upstream (for example, `main` tracking `origin/main`) after a Work
is merged. The base branch needs an upstream, and Owl never force pushes. A
push failure leaves the Work completed and reports the reason.

## Creating Work

```bash
# Create a new Work item via API
curl -X POST http://localhost:3787/api/v1/works \
  -H "Content-Type: application/json" \
  -d '{"request_id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","idempotency_key":"01ARZ3NDEKTSV4RRFFQ69G5FAW","expected_version":0,"payload":{"title":"Build a login page","summary":"Email/password auth","size":"small","project_id":null}}'

# Check status
curl http://localhost:3787/api/v1/works
```

The server decomposes the Work into Tasks, dispatches Workers, runs Reviews, and reports the final verdict — all automatically.

## Operating Works

Details are in [docs/operations.md](docs/operations.md).

### Creating and steering Works

- **Draft Works.** Tell the Advisor "draft" or "just register it" and it creates the Work as a memo without starting it. Start it later with the Start button on the Work detail page.
- **Lead Designer.** A Work created with `design_mode: "lead"` (default `auto`) plans a design Task first and adds the implementation Tasks after the design is done.
- **Backlog.** The `/backlog` page lists review follow-ups per Project. Link an item to a Work, issue a Work from it, or dismiss it.
- **Attachments.** In the Advisor chat and the Work instruction box, attach files by drag and drop, paste, or the clip button. A file can be up to 50 MiB, and a message can carry up to 20 files. An executable file is quarantined and not passed to the agents. A message with only attachments can be sent.
- **Advisor sessions.** Owl resumes an Advisor session only after its turn has finished, and sends the message again once if it fails. When an `owl-action` fails, the Advisor gets one more turn to deal with the failure.
- **Steering from the Advisor.** The Advisor can send an instruction to a Work (`send_work_instruction`), edit its title or summary (`update_work`), and pause, resume, cancel or delete it (`pause_work`, `resume_work`, `cancel_work`, `delete_work`).
- **Cancel vs. delete.** Cancel stops the agents, cleans up the Work's worktree and keeps the Work as cancelled. Delete removes the Work from the database and frees its number.
- **Pause and instructions.** Pausing a Work stops the agents that are running and starts no new Tasks; resuming it runs the stopped Tasks again. Sending an instruction also stops the running agents, and the Manager replans from the new state.
- **Board and Archive by Project.** The Board and the Archive group Works under a heading for each Project. On the Board, each heading has a rule and the number of Works in that Project.
- **Final report.** The top of a completed Work's detail page shows the Manager's final report: a summary, the test results and the remaining issues.
- **Markdown viewer.** A Markdown file named in a Work's deliverables or final report, or linked in an Advisor conversation, opens in a viewer with a table of contents. It reads only `.md` files in the Work's Project and the materials folder (up to 2 MiB, never files that may hold secrets). Before the Work is integrated, it shows the Work branch and says the content may still change.
- **Required and goal criteria.** Each acceptance criterion is either required or a goal. A Work can complete when every required criterion is met, even if a goal is not. The Work detail page lists the goals that were not met, with the reason.
- **Owner criteria.** Only the summary's `受け入れ条件:` and `目標:` lines and quotes from your instructions and Decision answers become your acceptance criteria. If a criterion cannot be verified inside its Task (for example it depends on state outside it), the Worker or Reviewer sends it back to the Manager, who first repairs it without asking you: how it is checked, which Tasks it waits for, or which later Task checks part of it. What you asked for is not reduced; Owl asks you when only a reduction or your own work would settle it, or when automatic repair is off. When repair is used up, an unverifiable required criterion becomes a goal shortfall, listed on the Work page with the reason, instead of a Decision. What Owl changed and why is listed at the end of the final report and in the completion notification. A goal is not checked for outside-state dependence.

### Keeping it running

- **Rate limits.** When a provider answers with a rate limit (for example HTTP 429), Owl pauses that provider and resumes automatically after the reset time, or after a backoff of 15, 30 and 60 minutes when none is given. A 429 with no error code and no usage-limit message is treated as a temporary limit: the run retries a few times first (`OWL_PROVIDER_RATE_LIMIT_RETRY_MAX`, `OWL_PROVIDER_RATE_LIMIT_RETRY_DELAY_MS`; see `.env.example`), and the provider's raw error is recorded with the run. agy is also paused when its quota is used up or its login has expired.
- **Core background work.** While Core itself runs integration verification, tests, pre-merge re-verification, a wait for the Git lane or a base merge, the Work detail page shows what Core is doing and for how long.
- **Build after merge.** After a Work is merged, Owl runs the Project's post-merge command (the build). If a dependency file such as `package.json` or `pnpm-lock.yaml` changed, the install command runs first. If either fails, the Owner is notified. Both commands are per-Project settings.
- **Fixer.** When verification fails or the Reviewer rejects a non-design Task twice in total (`after_review_rejections`, default 2), the Fixer role takes the next fix and keeps the Task until it completes. Set its model under the `fixer` role in Settings. See [docs/operations.md](docs/operations.md#fixer-escalation).
- **Reviewer fixes.** Instead of sending a Task back, the Reviewer may fix small problems itself, within a limit on changed lines and files (default 30 lines and 3 files; **Settings → Reviewer fixes**, 0 turns it off). Core undoes the fix and sends the Task back when the fix goes over the limit or the tests fail afterwards. The Work detail page shows each fix on its Task row. See [docs/operations.md](docs/operations.md#reviewer-fixes).
- **Whole-Work review.** After the Tasks of a normal or large Work with two or more Tasks are merged, a Reviewer reads the whole Work and looks for gaps between Tasks, such as data that nothing reads or a function that nothing calls. The Manager replans to fix them. See [docs/operations.md](docs/operations.md#whole-work-review).
- **Long commands in the background.** When the Advisor runs a long command (tests, builds, installs) in the foreground, Owl stops it and tells the Advisor to run it in the background. The commands are listed in `rules/system/advisor-foreground.json`.
- **Test setup per Project.** The default test mode is `per_file`, and a setup step is skipped while the files it depends on are unchanged and what it made still exists. When you register or change a Project, or when a test fails because of the environment, an agent investigates how to run that Project's tests, Core confirms the command works, and the result is saved with the Project. In the Projects view, edit a Project and use the re-investigation button to run it again by hand.
- **Test unit.** In `per_file` mode a Project can run each test command on a `file`, `folder` or `package` (`test_run` `unit`, with `unit_argv` and `unit_markers`) from the prepared `cwd`. The investigation tries them in that order and saves the finest unit that works.
- **Whole-suite tests.** For a Project whose tests run in `whole` mode, Core does not run the whole suite during each Task's verification. The Task records the test check as deferred, and Core runs the whole suite once at the end of the Work. Workers do not run it.
- **Cloned repositories.** Workers must keep cloned external repositories outside the Project. Owl picks a clone folder outside every Project (git `ghq.root`, else the home folder that already holds the most clones, else a `clones` folder under the data directory) and tells the Worker. A Task that places a clone inside the Project, or edits a clone, fails verification.
- **Turn off tests.** Set the Project's test run to "Don't run tests" (`test_run` mode `off`) and Core does not run the test runner during Task verification either.
- **Commit language.** Set `commit_language` (`ja` or `en`) on a Project. For `en`, the commit that completes a Work is written in English.

### When a Work stops

- **Decisions.** When a Work cannot go on, a Decision page opens. It explains the stop in two parts: "The bottleneck" (why it stopped) and "Options" (what you can do). Pick one option, or write a free-text answer. Options include "Let the Manager fix it" and "Replan", where the Manager repairs the plan itself. A Decision that only flags an unconfirmed stop closes by itself once the stopped work finishes. To check the explanation texts with your own commands, see [docs/operations.md](docs/operations.md#checking-the-texts-of-decision-explanations-decision_text_checks).
- **Sending files.** The Advisor can send a file to Slack or Discord with the `send_file` tool of `owl-action`. The folders it may send from and the size limits are set in `app-settings.json`; see [Talk to Owl from Slack or Discord](#talk-to-owl-from-slack-or-discord). From the Web UI, the file goes to the Slack or Discord channel bound to the conversation's window. If the window has both, it goes to the preferred platform; with no preference set, nothing is sent and the reason is returned. A conversation whose window has no channel uses the default destination. Set the preferred platform and the default destination in **Settings → File destination**.
- **Opening files from replies.** A path under the materials folder or the Advisor's shared folder in a reply becomes a link that opens the file or folder in a new tab. Nothing outside these two folders opens, and neither do files that may hold secrets.

### Memory and rules

- **owl-memory.** Agents read knowledge pages through the read-only `owl-memory` MCP server (`index`, `page`, `search`). A Librarian keeps the pages organized.
- **Rules in Git.** Rule files live in `rules/`, but Git tracks only the shipped defaults (`rules/system/defaults.yaml`, `safety.yaml`, `owl-defaults.yaml`, `advisor-foreground.json` and `rules/role/advisor-defaults.yaml`, and `rules/auto-work/defaults.json` for [automatic Work creation](#creating-works-automatically)). Rules you add or approve stay local, including project rules (`rules/project/{project_id}.yaml`, `level: project`). A project rule holds `instruction` rules only and reaches all roles of that Project's Works and the Advisor in that Project's window; edits are hot-reloaded.

## Creating Works automatically

Owl can create a Work by itself when something needs attention. It is off by default. Every Work it creates is a draft (memo) unless a rule says `start`, and the Work summary ends with where it came from.

Three kinds of triggers feed it:

- **Failure notices.** A failed or stopped process, or an error line in a log, that you watch (`watch.logs`, `watch.commands`), or a notice sent to `POST /api/v1/auto-work/notices`.
- **Scheduled check.** Once a day per Project (`scheduled_check.times`), Owl looks for a failed nightly test and for open backlog items that have piled up.
- **GitHub.** New Issues, Issue comments and PR comments in the Project's repository, read with the `gh` CLI (log in first with `gh auth login`). A comment is picked up only when it contains the `mention` text (default `@owl`).

Each trigger goes through two stages: mechanical rules (enabled, allowed author, duplicate, count, daily cap), then an AI judgment by the `judge_role` role (default `manager`; its model comes from the model settings).

### Turn it on

1. Open Settings → Auto Work creation and switch it on for all Projects and for each Project you want. The switch is saved in the database and wins over the files. Or set `"enabled": true` in `local.json` / `projects/<project_id>.json`.
2. Write the settings files below for the Project (`<project_id>` is the Project's ULID).
3. Use "Run now" on the same page (or `POST /api/v1/auto-work/projects/<project_id>/run`) to check a Project once; the history tab shows what happened and why.

### Configuration files

`rules/auto-work/defaults.json` is tracked in git and holds the shared defaults (off, no personal values). Your own values go in two files that git ignores: `rules/auto-work/local.json` (all Projects) and `rules/auto-work/projects/<project_id>.json` (one Project). Priority: database switch > `projects/<id>.json` > `local.json` > `defaults.json`. Files are reloaded when they change. See [docs/operations.md](docs/operations.md#automatic-work-creation) for the layering rules.

`projects/<project_id>.json`:

```json
{
  "enabled": true,
  "scheduled_check": { "times": ["08:30"] },
  "limits": { "max_works_per_day": 2 },
  "watch": {
    "logs": [{ "path": "/path/to/app.log", "pattern": "ERROR|FATAL", "kind": "log_error" }],
    "commands": [{ "argv": ["systemctl", "--user", "is-active", "app"], "interval_minutes": 5, "kind": "process_stopped" }]
  },
  "github": {
    "repo": "owner/name",
    "allowed_users": ["@me", "collaborator-login"],
    "require_labels": ["owl"]
  },
  "rules": [
    { "id": "failure-notice", "min_occurrences": 1 },
    { "id": "github-issue", "action": "start" },
    { "id": "deploy-failed", "source": "failure_notice", "kinds": ["process_failed"], "min_occurrences": 1, "window_minutes": 0, "action": "draft", "size": "small", "intent": "Fix the deploy command when it fails." }
  ]
}
```

`local.json` takes the same keys except `github.repo`, for example `{ "limits": { "cooldown_hours": 12 } }`.

### Who may trigger a Work from GitHub

Only the logins in `github.allowed_users` (and, with `require_labels`, only items that carry all those labels). The default is `["@me"]`: `@me` means the account `gh` is logged in as, resolved at run time, so no name is stored in the files. Bots are always refused. Items from other people are recorded as `unauthorized` without their text. If `@me` cannot be resolved, that poll is skipped.

### Limits and drafts

- At most 3 Works per Project per day (`limits.max_works_per_day`) and 10 in total (`limits.max_works_per_day_all`); the day starts at `limits.day_start_time` (default `00:00`). The same problem is not raised again within `limits.cooldown_hours` (default 24) or while its Work is still open.
- Rules create drafts (`"action": "draft"`) by default. Set `"action": "start"` on a rule to start the Work at once.
- Settings files cannot hold keys such as `token`, `secret`, `password`, `api_key`, `model` or `provider`.

## Web UI

```bash
owl open
# Starts Owl if needed and opens http://127.0.0.1:3787/owl/ in your browser
```

Pages: Board (work overview), Archive, Work detail, Settings (model config and presets), Projects, Advisor (chat, one window at a time; see [Advisor windows](#advisor-windows)), Backlog, Decision, Activity, Agents, Knowledge, Rules (including rule approvals), Skills, Tokens.

### Advisor windows

The Advisor page is split into windows, and each window has its own conversation.

- **The general window** is named **Owl**. It is always there and is for questions about Owl as a whole. Its Slack and Discord channels are the ones you set under **Settings → Integrations**.
- **A Project window** is for one Project. It is off by default. A Work issued there goes into that Project unless another Project is named; Works for other Projects can be issued too.

On a wide screen the window list is a sidebar on the left. On a narrow screen, press the window name at the top of the Advisor page to open the list as a sheet, then pick a window. The **Channels** button at the top handles per-window channels. In a Project window it shows the Slack and Discord channels bound to that window, and lets you create a channel, bind an existing channel ID, or rename a channel. In the general window (Owl) it offers none of these: it only says the channels are set under **Settings → Integrations**, with a link to Settings.

You can reorder the Project windows by dragging them in the window list; the order is saved.

A dot on a window in the list means it has Advisor messages you have not read. The server keeps the read state, so the dot is the same on every device and disappears once you open the window. While the Advisor is working on a turn, the indicator shows what it is doing: thinking, running a tool, running a subagent, summarizing the conversation, or running in the background (with the count). A stop button replaces the send button. Press it to interrupt the turn (Claude and Codex both support it); if the turn cannot be stopped, the reason is shown. The stop button is red like the send button. Next to the window menu, a trash button clears the window's conversation in one click.

To turn a Project window on or off, open **Projects**, press **Edit** on the Project, switch **Use an Advisor window** on or off, and press **Save**. A Project that already has a channel bound stays in the list even when the switch is off.

When you turn a window on, Owl creates a channel for it in each connected Slack and Discord that has none yet (see [Talk to Owl from Slack or Discord](#talk-to-owl-from-slack-or-discord)). If a channel cannot be created, the window stays on and the screen shows the reason. For a Slack channel that already exists, the channel panel and **Settings → Integrations** have a button that invites the Owner (the **Owner Slack user ID**) to it.

## CLI Commands

```bash
owl start          # Start server (background)
owl open           # Open the Web UI in your browser (starts Owl if needed)
owl stop           # Stop Owl and its project-managed helper processes
owl stop --force   # Stop a server that does not respond to a normal stop
owl restart        # Restart server (escalates to a forced stop if needed)
owl status         # Show server status
owl doctor         # Run health checks (--json, --strict)
owl cleanup        # Remove stale workspaces
owl serve          # Publish to your tailnet with Tailscale Serve
owl serve --off    # Stop publishing with Tailscale Serve
owl advisor        # Chat with the Advisor in the terminal (Ctrl+D to exit; the server must be running)

# Exposing Owl directly on the network without Tailscale requires a bearer token.
OWL_BIND=0.0.0.0 OWL_API_TOKEN='use-a-long-random-value' owl start
```

## Memory search embeddings

Embeddings are on by default after `./setup.sh`, which prepares the model; if
the model is missing they stay off. The optional dependencies are
`@huggingface/transformers`, `sqlite-vec`, and `onnxruntime-node`. If a dependency
is absent or cannot load (including a broken native binary), memory search still
uses SQLite FTS5 trigram search and `LIKE`; `/api/v1/memory/health` reports a
warning with the steps to enable embeddings. Search never downloads a model:
only `./setup.sh` and `owl embeddings` do.
If you installed with `--no-optional`, run `pnpm install` without that flag to
install the optional dependencies first.

`owl embeddings` is the command to run after setup. It reads the settings below
and does the following:

1. Downloads the model into `<dataDir>/models/<org>/<name>` (about 130 MB for the
   default). Files that are already there are not fetched again.
2. Writes `{ "enabled": true }` to `<dataDir>/memory-embedder.json` when
   `enabled` is not set anywhere. Other keys in the file are kept. If you set
   it to `false` (in the file or with `OWL_MEMORY_EMBEDDINGS_ENABLED=false`),
   the command prints that embeddings are disabled and does nothing.
3. If `<dataDir>/memory-index.sqlite` exists, embeds only the notes that have no
   vectors yet and prints the count and the time taken. Running it again with
   nothing to do embeds 0 notes. If there is no index yet, the server builds it
   on its first start and then builds the vectors in the background.

```bash
owl embeddings
```

Everything is rebuilt when the model name or the chunking profile changes.
Adding a type to `pageTypes` embeds only the added types; removing one deletes
the vectors of that type. The command can run while the server is running. If it
turned embeddings on, it tells you to run `owl restart` for search to use them.

Settings, in `<dataDir>/memory-embedder.json` or the environment (the
environment wins):

| Key | Environment variable | Meaning |
|---|---|---|
| `enabled` | `OWL_MEMORY_EMBEDDINGS_ENABLED` | `true`/`1` or `false`/`0` |
| `model` | `OWL_MEMORY_EMBED_MODEL` | Hugging Face id, `org/name` (default `Xenova/multilingual-e5-small`) |
| `pageTypes` | | Note types to embed (default `clipping`, `material`) |
| `modelHost` | `OWL_MEMORY_MODEL_HOST` | Download host (default `https://huggingface.co`) |
| `modelsDirs` | `OWL_MEMORY_MODELS_DIR` | Extra models directory, searched first and used as the download target |

Model files are not included in this repository and are not tracked by git
(`data/` is ignored). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for
dependency and model licenses and sources. `node scripts/memory-models.mjs`
(`pull`, `enable`, `list`) is still available and uses the same download code.
Check `/api/v1/memory/health` for the embedder state and any warning.

To skip the download on an offline machine, put `OWL_MEMORY_EMBEDDINGS_ENABLED=false`
in `.env` before `./setup.sh`. To use embeddings there later, fetch the model on
a connected machine and copy the entire model directory into the offline
machine's `<dataDir>/models` or `~/.owl/models` directory:

```bash
# On the connected machine; --dir names the models directory to pull into.
node scripts/memory-models.mjs pull Xenova/multilingual-e5-small --dir /path/to/models
# Copy /path/to/models/Xenova/multilingual-e5-small to
# <dataDir>/models/Xenova/multilingual-e5-small on the offline machine.
```

Another models directory can be selected with `OWL_MEMORY_MODELS_DIR`. On the
offline machine set `enabled` to `true` and restart the server. `list` shows the
models found in a models directory. The server does not need network access to
run the local embedder.

The table gives measured sizes for the files used by the quantized ONNX (`q8`)
embedder: model config, tokenizer files, and `onnx/model_quantized.onnx`. Disk
sizes are the output of `du -sh`. Peak memory is the exact maximum resident set
size reported by `/usr/bin/time -l` for one short inference in a temporary
`@huggingface/transformers` 4.3.0 install, with remote models disabled and the
embedder's ONNX options. Measurements were made on macOS 27.0, Apple M4 Pro
(arm64), with Node.js 22.22.2.

| Model | Disk (`du -sh`) | Inference max RSS |
|---|---:|---:|
| `Xenova/multilingual-e5-small` (default) | 129M | 746,536,960 bytes (~712 MiB) |
| `Xenova/multilingual-e5-base` | 282M | 1,237,352,448 bytes (~1.15 GiB) |
| `Xenova/multilingual-e5-large` | 552M | 1,965,228,032 bytes (~1.83 GiB) |

## Use it from your phone or another computer (Tailscale)

With [Tailscale](https://tailscale.com/), you can open Owl from your phone wherever you are.

1. Install Tailscale on the computer running Owl and on each device you want to use, and sign in with the same account.
2. With Owl running, run this once on the computer:

   ```bash
   owl serve
   ```

3. Open the printed `https://<machine>.<tailnet>.ts.net/owl/` URL in the device's browser.

Tailscale keeps this setting, so after that `owl start` is enough and the same URL keeps working.
To publish on every `owl start` regardless, set `OWL_TAILSCALE_SERVE=1` in `.env`.
Run `owl serve --off` to stop publishing.

Only devices in your own Tailscale network (tailnet) can open this URL, so no login or token is needed.
Owl rejects requests that arrive through Tailscale Funnel, which would reach the public internet.
If you share your tailnet with other people, they can use Owl too.

## Talk to Owl from Slack or Discord

Connect Slack or Discord and you can work with Owl from the chat app you already use.

- **Talk to the Advisor in a channel**, just like in the Web UI. Images and files you send are saved to the Advisor's shared folder, so "look at the screenshot I just sent" just works.
- **Get notified** when a task finishes, fails, or needs a decision.
- **Answer decisions with buttons** right in the notification.

Each connection uses a conversation channel (your messages and the Advisor's replies) and a notification channel. They can be the same channel. Direct messages and other channels are ignored.
Both are optional, and saving the settings connects right away without a restart.

When you turn on a Project's Advisor window ([Advisor windows](#advisor-windows)), Owl also **creates a channel for that Project automatically** in each connected Slack and Discord. Talking in that channel is the same as talking in the Project window. In Slack the channel is public, and Owl invites the Owner to it when **Owner Slack user ID** is set under **Settings → Integrations → Slack** (for example `U0123456789`). Without it, the channel is created but nobody is invited. Discord has no invite step. A channel that is already bound to the window is kept.

### Slack

1. Open [api.slack.com/apps](https://api.slack.com/apps), choose **Create New App → From a manifest**, and paste [`docs/slack-manifest.yaml`](docs/slack-manifest.yaml). The Settings screen also has a button that copies the same manifest; `docs/slack-manifest.yaml` is the source of truth, and the copy embedded in the screen is kept in step with it by a test.
2. Install the app to your workspace and copy the **Bot Token** (`xoxb-...`).
3. Under **Basic Information → App-Level Tokens**, create a token with the `connections:write` scope and copy it (`xapp-...`).
4. Invite the bot to the channels you want to use (`/invite @owl-agent`), and copy each channel ID from the bottom of the channel details.
5. In Owl, open **Settings → Integrations → Slack**, enter the tokens and channel IDs, and save. Also enter your own Slack user ID as **Owner Slack user ID** if you want to be invited to the channels Owl creates.

v0.7.0 added three Bot Token Scopes to the manifest: `channels:manage` and `channels:join` (create and join the Project channels, and invite the Owner) and `files:write` (let the Advisor send files). **If you created the app from an older manifest, you need to reinstall it.** Add these scopes under **OAuth & Permissions → Bot Token Scopes**, choose **Reinstall to Workspace**, and save the new Bot Token in Owl if it changed. Without them, creating a channel fails and the Projects screen shows the missing scope. New apps created from the current manifest need nothing more. The folders the Advisor may send from and the size limits can be changed with `advisor_send_file_dirs`, `advisor_send_file_slack_max_bytes` and `advisor_send_file_discord_max_bytes` in `app-settings.json`.

### Discord

1. Open the [Discord Developer Portal](https://discord.com/developers/applications), create an application, and copy the token from the **Bot** page. On the same page, turn on **Message Content Intent**.
2. Under **OAuth2 → URL Generator**, choose the `bot` scope and the **Send Messages**, **Read Message History**, and **Embed Links**, and **Attach Files** permissions. To send files in threads, also give **Send Messages in Threads**. To let Owl create Project channels, also give **Manage Channels**. If the bot is already on your server, grant these in the server's role or channel permissions. Open the generated URL to add the bot to your server.
3. Turn on Developer Mode in Discord (**User Settings → Advanced**), then right-click each channel and choose **Copy Channel ID**.
4. In Owl, open **Settings → Integrations → Discord**, enter the token and channel IDs, and save.

You can also use `owl setup` or the variables in `.env` (see `.env.example`). Tokens are kept in `.env` with mode `600`.

The server gives its shutdown a deadline (`OWL_SHUTDOWN_TIMEOUT_MS`, default 25000 ms). When it passes, the server stops the remaining child processes and exits. If the server is alive but does not respond, `owl status` shows `unresponsive`; recover with `owl stop --force` or `owl restart`. Each line of `server.log` starts with an ISO 8601 time.

## Running connectors as a separate process (advanced)

Owl starts configured connectors inside the server, so most setups need nothing here.
Existing `SLACK_CHANNEL_ID` / `DISCORD_CHANNEL_ID` settings continue to be used
for both the conversation and notification roles.
The standalone `apps/connectors` command is also available when Slack or
Discord should run as a separate process. It reuses the same full connector
implementation as the server-managed path, including the configured
notification channel, Advisor replies, and interactive Decision buttons. The
Owl server must be running and `OWL_API_BASE`/`OWL_WS_URL` should point to it.
For a single-provider process, `OWL_CONNECTOR_ACCOUNT_ID` remains supported;
the provider-specific `OWL_SLACK_CONNECTOR_ACCOUNT_ID` and
`OWL_DISCORD_CONNECTOR_ACCOUNT_ID` variables take precedence. `--all` requires
both provider-specific variables; a shared variable alone is rejected.

```bash
# Set env vars (see .env.example), then:
node apps/connectors/dist/cli.js --slack
node apps/connectors/dist/cli.js --discord

# For --all, use two provider-owned Connector Account IDs:
OWL_SLACK_CONNECTOR_ACCOUNT_ID=01... \
OWL_DISCORD_CONNECTOR_ACCOUNT_ID=01... \
node apps/connectors/dist/cli.js --all
```

`owl stop` also stops standalone connector or supervisor processes launched
from this checkout before stopping the server. Processes from another Owl
checkout are treated as a separate instance.

## External plugins

Owl can launch external plugins as child processes. Set `OWL_PLUGINS_FILE` to
the absolute path of a JSON file; when it is unset, no external plugins are
loaded.

### Configuration

The file has a top-level `plugins` array. For example, if `plugins.json` is
in the repository root, this entry starts the sample plugin:

```json
{
  "plugins": [
    {
      "name": "log-notify",
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": "examples/plugins/log-notify",
      "enabled": true,
      "env": {}
    }
  ]
}
```

Unknown keys at the top level or in a plugin entry are errors. If validation
fails, none of the plugins in that file start. Each entry follows these rules:

- `name` must match `^[a-z0-9][a-z0-9-]{0,39}$` and be unique.
- `command` must be a non-empty string.
- `args` is an array of strings and defaults to `[]`.
- `cwd` must name an existing directory. It may be absolute or relative to
  the directory containing `OWL_PLUGINS_FILE`.
- `enabled` must be a boolean and defaults to `true`.
- Every `env` value must be a string. Keys must match
  `^[A-Z_][A-Z0-9_]*$`; keys beginning with `OWL_` are reserved and rejected.

If the configured file is missing or invalid, the server logs
`[owl-server] plugins: ...` and continues starting without those plugins.

### Child process environment

The plugin process receives only these environment variables:

- `PATH`, `HOME`, and `LANG`, copied from the server process when present.
- The values in that plugin's `env` object.
- Reserved values set by Owl: `OWL_API_BASE=http://127.0.0.1:<port>/api/v1`,
  `OWL_API_TOKEN` when configured, `OWL_PLUGIN_NAME` (the entry's name), and
  `OWL_PLUGIN_STATE_DIR=<dataDir>/plugins/<name>` (created before launch).

Other variables from the server's `process.env` are not inherited. Read
plugin-specific secrets in the plugin process from a `.env` file in its own
`cwd`.

### Lifecycle

The server starts plugins after it begins listening, immediately after
`connectorManager.startAll()`. Plugin stdout and stderr are forwarded to the
server log one line at a time with a `[plugin:<name>]` prefix.

After an unexpected exit, Owl retries after 1, 2, 4, 8, and 16 seconds, for at
most five restarts. Ten minutes of stable runtime resets the retry count. Once
the retry limit is reached, Owl logs an error and stops retrying. During server
shutdown, plugins are stopped alongside the connectors: Owl sends SIGTERM,
then sends SIGKILL if a plugin has not stopped within the default 5-second
timeout. Plugins are not restarted while the server is stopping.

### Using the plugin SDK

`runPluginFromEnv` creates a `PluginConfig` from the environment and starts
the plugin:

```ts
export async function runPluginFromEnv(factory: (config: PluginConfig) => OwlPlugin, env?: NodeJS.ProcessEnv): Promise<OwlPlugin>;
```

`OWL_API_BASE` is required and maps to `core_api_base`; if it is missing, the
helper reports a clear error and exits with code 1. `OWL_API_TOKEN` maps to
optional `api_token`, and `OWL_WS_URL` maps to optional `core_ws_url`.
`OWL_PLUGIN_NAME` supplies `plugin_name`. When `OWL_PLUGIN_STATE_DIR` is
set, the helper uses a `FileConnectorStateStore` at
`<OWL_PLUGIN_STATE_DIR>/state.json`. After `start()`, SIGTERM or SIGINT calls
`stop()` and exits with code 0.

```ts
import {
  BasePlugin,
  runPluginFromEnv,
  type OwlEvent,
  type PluginConfig,
} from '@owl/plugin-sdk';

class LogPlugin extends BasePlugin {
  readonly name: string;

  constructor(config: PluginConfig) {
    super(config);
    this.name = config.plugin_name;
  }

  async onEvent(event: OwlEvent): Promise<void> {
    console.log(JSON.stringify(event));
  }
}

void runPluginFromEnv((config) => new LogPlugin(config));
```

### Using the SDK from another repository

For a private plugin repository named `my-private-plugins` alongside
`owl-agents`, build the SDK in the Owl checkout first:

```sh
# In owl-agents
pnpm --filter @owl/plugin-sdk build
```

Then reference the local SDK package from the plugin repository's
`package.json` (the path is relative to that package):

```json
{
  "dependencies": {
    "@owl/plugin-sdk": "file:../owl-agents/packages/plugin-sdk"
  }
}
```

Install the dependency in that repository with `npm install` before building
the plugin.

### Building and starting the log-notify sample

The sample is outside the pnpm workspace, so the root `pnpm install` and
`pnpm build` do not install or build it. From the `owl-agents` repository
root, build the SDK and then install and build the sample in its own directory:

```sh
pnpm --filter @owl/plugin-sdk build
cd examples/plugins/log-notify
npm install
npm run build
```

Register the generated `dist/index.js` with `command: "node"`,
`args: ["dist/index.js"]`, and `cwd: "examples/plugins/log-notify"` when
the configuration file is in the repository root. Set `OWL_PLUGINS_FILE` to
the absolute path of that file and start Owl; the server launches the plugin,
which writes each received event as a single JSON line to stdout.

## Supervisor (optional)

Process monitor that restarts the server on crash.

```bash
node apps/supervisor/dist/supervisor.js
```

## Workspace Layout

| Path | Package | Purpose |
|------|---------|---------|
| `packages/shared` | `@owl/shared` | Shared types & contracts |
| `packages/db` | `@owl/db` | SQLite database layer |
| `packages/core` | `@owl/core` | Workflow engine & state management |
| `packages/agent-runtime` | `@owl/agent-runtime` | AI role runner: prompt builders, response parsers, and CLI provider execution (Claude, Codex, OpenCode, agy) |
| `packages/connector-slack` | `@owl/connector-slack` | Slack connector |
| `packages/connector-discord` | `@owl/connector-discord` | Discord connector |
| `packages/plugin-sdk` | `@owl/plugin-sdk` | SDK for external plugins |
| `apps/server` | `@owl/server` | HTTP/WS server & CLI |
| `apps/web` | `web` | Next.js dashboard |
| `apps/supervisor` | `@owl-agent/supervisor` | Process monitor |
| `apps/connectors` | `@owl-agent/connectors` | Slack & Discord bridges |

## Provider Modes

- **stub**: Hardcoded responses for development/testing (no AI calls and no provider CLI)
- **real**: Spawns the selected provider CLI (`claude`, `codex`, `agy`, and others) as a subprocess for actual AI execution

Set `OWL_PROVIDER=stub` for deterministic offline use. For real mode, configure the
selected `OWL_PROVIDER_ADAPTER`, model, and executable. Owl checks only the selected
adapter at startup; provider CLIs are external dependencies and are never installed
automatically. Existing per-role Claude/Codex settings remain supported when both
executables are available.

### agy (Antigravity CLI)

agy can be chosen as the provider of a role (select "Antigravity (agy)" in **Settings**). To
make it the default provider at startup, set `OWL_PROVIDER=real`,
`OWL_PROVIDER_ADAPTER=agy-cli/v1`, `OWL_PROVIDER_ID=agy`, and `OWL_PROVIDER_MODEL`. agy has no
default model.

- **Executable.** Set `OWL_AGY_EXECUTABLE` to an absolute path. When unset, Owl uses `agy`
  from `PATH`.
- **Models.** The list is the output of `agy models` plus the models added in Settings. The
  server reads `agy models` at startup and when you press **Refresh** under **Settings → Models**. A model that the output does not list can be selected
  and saved after you add it to **Model Lists** of `agy` under **Providers** in **Settings**.
  An ID that agy does not accept fails at run time.
- **Effort.** The effort level is part of the model ID, so Effort cannot be selected.
- **Login and credentials.** Owl only launches the unmodified agy headlessly and does not read
  agy's credentials. The Owner logs in with agy.
- **Your own agy settings.** Your global agy settings and instruction files (`AGENTS.md`,
  `GEMINI.md`, `settings.json`) also apply to Owl's Task runs.
- **Guard check.** Every time Owl launches agy, it first runs one check turn, before the real
  work, to confirm that Owl's guard holds. If the check does not pass, the run fails and the
  reason is shown. The check adds one model call to every agy run. A run also fails when the
  audit after the run finds that the hook came off during it.
- **Remaining gaps.** The check cannot prevent two cases. If the hook is not loaded, the check
  command (it only creates an empty file in Owl's temporary directory), or a tool called at the
  same time, may run before Owl stops agy. If the hook comes off during a run, Owl detects it
  afterwards, but that tool has already run.
- **After updating agy.** Before using it, run the check test against the real agy:
  `pnpm run test:prepare`, then
  `OWL_AGY_SMOKE_MODEL=<model-id> node --test tests/agent/agy-harness.test.mjs`.
- **Not available.** Owl's MCP tools (memory, owl-api, design-mock, dispatch) and the research
  subagent cannot be used.
- **Usage.** The first run resumed right after a Core restart is counted with more usage than
  it used.

For the settings that pause agy on a used-up quota or an expired login, see "Provider rate
limits" in [docs/operations.md](docs/operations.md).

## Supported systems and data

macOS 14+ and Linux are supported. Windows is unsupported/experimental: no
Windows-specific process, native dependency, or service integration is claimed here.

`OWL_DATA_DIR` is the common durable data root for SQLite, logs, PID/state files,
uploads, connector metadata, and settings. The default is `./data` under
`OWL_ROOT`. Connector Tokens are kept in the project `.env` with mode `600`,
alongside custom Provider API keys. Older `.owl-data` files are copied only when
the canonical file is missing; the legacy directory is never deleted or
overwritten. Existing encrypted connector Vaults are accepted for one-time
migration when `OWL_SECRET_PASSPHRASE` is explicitly supplied, but normal
startup never prompts for it.

Back up the complete `OWL_DATA_DIR` while Owl is stopped (including `owl.sqlite`,
settings, and uploads) and the project `.env` if connector access must be
restored. Do not copy secrets or `.env` into source control.

Known limitation: the Typesafe API key settings UI returns a masked value and
stores the key in the mode-0600 settings file. Connector Tokens and custom
Provider API keys are kept in mode-0600 `.env`; restrict access to the project
directory and use a dedicated account.

## License

[MIT](LICENSE)

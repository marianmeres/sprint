# @marianmeres/sprint

[![NPM](https://img.shields.io/npm/v/@marianmeres/sprint)](https://www.npmjs.com/package/@marianmeres/sprint)
[![License](https://img.shields.io/npm/l/@marianmeres/sprint)](LICENSE)

Runs a multistep plan unattended with [Claude Code](https://claude.com/claude-code). One row of the
plan's `PROGRESS.md` becomes one fresh `claude -p` session. The loop lives in this driver, not in
the agent, and whether a task is done is derived from the tracker, the git tree and your own
verification commands, never from the agent saying so.

```sh
npx @marianmeres/sprint --install-skill user    # once: teach Claude Code to write a plan
# in Claude Code: "prepare a multistep plan for <topic>"  →  docs/<slug>/PROGRESS.md
npx @marianmeres/sprint docs/<slug> --dry-run   # every pre-flight check, nothing spent
npx @marianmeres/sprint docs/<slug>             # the sprint
```

## How it works

There are two phases, and this package runs the second.

1. **PLAN.** Your agent, in an ordinary conversation, writes a plan set: a code-verified analysis
   and a `PROGRESS.md` tracker, which is a markdown table of tasks with a status, an id and their
   dependencies, plus the branch to commit to and the commands that verify a task. The convention
   it follows ships with this package as [PLANNING.md](PLANNING.md).
2. **EXECUTE.** `sprint <plan-dir>` picks the first ready row, starts a fresh session told to do
   exactly that row, and then checks the result itself: the row reads done, the tree is clean and
   every `Verify:` command exits 0. Then the next row. Any disagreement stops the run.

Two rules make the result worth trusting:

- **Done is derived, never reported.** The agent's verdict is one input to the check, never a
  substitute for it.
- **Anything ambiguous is a refusal**, before anything is spent: a row that does not parse, a dirty
  tree, a red suite before the first task, a branch the driver cannot resolve. A tracker that
  parses to nothing is an error, not a finished sprint.

It is sized for 5 to 50 curated tasks. Under five, working the rows by hand is faster.

## Requirements

- Node 24.12 or later
- The Claude Code CLI (`claude`) on `PATH`, logged in
- git, and a run started from the root of the repository the plan belongs to
- `curl`, only when a notification target is configured

## Installation

Nothing to install for a one-off: `npx @marianmeres/sprint`. To have `sprint` on `PATH`:

```sh
npm install -g @marianmeres/sprint
```

The examples below say `sprint`. Read it as `npx @marianmeres/sprint` where it is not installed.

## Planning

The driver runs a plan. It does not write one, and your agent only writes a good one when it has
the convention in front of it. Three commands hand it over, always in the version that matches the
driver:

| Command                          | What it does                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `sprint --install-skill user`    | Writes the `sprint-plan` skill to `~/.claude/skills/`, with `PLANNING.md` and `SPEC.md` beside it. Every repository gets it. |
| `sprint --install-skill project` | Writes the same to `./.claude/skills/`, for this repository and whoever clones it.                                           |
| `sprint --guide`                 | Prints `PLANNING.md`. For any other agent: `sprint --guide > PLANNING.md`, then tell the agent to follow that file.          |
| `sprint --spec`                  | Prints `SPEC.md`: the tracker format a plan must end in (§1), and everything the driver does, verifies and refuses.          |

With the skill installed, start a new Claude Code session and ask for "a multistep plan for
`<topic>`", or run `/sprint-plan`. The agent researches, verifies its claims against the code,
writes the documents, asks you for the decisions it cannot make, and stops. Planning changes no
code. Re-run `--install-skill` after upgrading the driver.

Have the agent read the installed files, or a file you redirected `--guide` into. Do not have it run
`sprint --guide` and read the output: both documents are longer than an agent's shell tool prints.

The part of a tracker the driver reads looks like this:

````markdown
## Sprint (parser hardening)

```sprint
Branch: `sprint/parser`
Verify: npm test
Verify: npm run typecheck
```

| Status | ID  | Deps | Task                   | Source                  | Commit |
| ------ | --- | ---- | ---------------------- | ----------------------- | ------ |
| ⬜     | T01 | —    | Refuse duplicate ids   | [01](./01-parser.md) #2 | —      |
| ⬜     | T02 | T01  | Report the line number | [01](./01-parser.md) #3 | —      |
| 🔒     | T03 | T02  | Publish                | [01](./01-parser.md) #4 | —      |
````

In a public repository the plan set belongs under a gitignored `tmp/<slug>/` and is never
committed. `PLANNING.md` §2 has the reasons.

## Running

```sh
sprint docs/<slug> --dry-run                                  # rehearse: checks everything, prints the first prompt
sprint docs/<slug> --max-tasks 1 --model haiku --budget 2     # one cheap real task
sprint docs/<slug>                                            # the sprint
```

`<plan-dir>` is the directory holding `PROGRESS.md`. The driver switches to the branch the plan
declares, runs the `Verify:` commands once as a baseline, and then works the rows. It never pushes.
When it stops it prints the commits this run added and, beside any row that did not verify, the
`claude --resume <session-id>` that reopens that session.

**`sprint -h` is the reference** for every flag and for the current default ceilings. Most flags can
be declared once in the plan, on an `Options:` line.

| Exit code | Meaning                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------ |
| `0`       | Nothing needs you: the sprint is complete, or a healthy run reached a ceiling and can be re-run. |
| `1`       | Refused to start. Nothing was spent.                                                             |
| `2`       | Stopped mid-sprint, or only rows that need a person are left. Re-running changes nothing.        |
| `130`     | Interrupted.                                                                                     |

To stop between tasks, `touch <plan-dir>/.runs/STOP`. Ctrl-C stops the task in flight and
everything it started. Run logs land in `<plan-dir>/.runs/`, which git ignores.

## What a run costs and what it can touch

Read this before the first unattended run.

- **It spends money or subscription quota.** The defaults are ceilings set high enough not to cut
  off legitimate work, and the model and reasoning effort are pinned by the driver, not inherited
  from your Claude Code configuration. `sprint -h` prints all of them. Lower them for a first run.
- **The default mode gates shell commands** against a short allow list. It also refuses ordinary
  shell such as a loop or a pipe, so tasks struggle in it. `--bypass` removes the gate: a task can
  then run any command and reach files outside the repository.
- **What holds in either mode:** the session has only the tools the driver names (no subagents, no
  web, no scheduling), a `git push` to a network remote fails however it is spelled, and Claude
  Code itself refuses writes under `.claude/` and `.git/`. The deny list is a tripwire, not a wall.
  [SPEC.md](SPEC.md) §5 says exactly which limits are real.
- **Your standing instructions go along.** `~/.claude/CLAUDE.md` is appended to every task
  session's system prompt. `SPRINT_RULES=<file>` names a different file and `SPRINT_RULES=` hands
  over none.

## Notifications

Set `SPRINT_NTFY` and every run sends exactly one [ntfy](https://ntfy.sh) message as it ends,
whether it completed, stopped, refused to start, crashed or was interrupted.

```sh
export SPRINT_NTFY=<your-topic>         # a topic on ntfy.sh, host/topic, or a full URL
sprint docs/<slug> --dry-run            # shows the target, sends nothing
sprint docs/<slug> --no-notify          # this run stays quiet
```

On ntfy.sh the topic name is the whole credential: anyone who knows it can read your messages. Pick
one nobody can guess, and keep it out of the plan. The driver ignores a target declared in a
tracker for that reason. `SPRINT_NTFY_TOKEN` supplies a bearer token for a server that wants one.

## Library

The tracker parser is exported for anything else that reads a `PROGRESS.md`. It is a set of pure
functions of the file's text.

```ts
import { parse, selectNext } from "@marianmeres/sprint";

const { tasks, malformed } = parse(text);
const next = selectNext(tasks); // the first ⬜ sprint row whose Deps are all ✅
```

See [API.md](API.md) for the complete API.

## Documentation

| Document                   | For                                                                   |
| -------------------------- | --------------------------------------------------------------------- |
| [PLANNING.md](PLANNING.md) | The agent writing a plan: procedure, layout, document templates.      |
| [SPEC.md](SPEC.md)         | The contract: tracker format, stop conditions, ceilings, confinement. |
| [API.md](API.md)           | The parser as a library.                                              |
| [AGENTS.md](AGENTS.md)     | Agents working on this repository.                                    |

## Status

`0.x`: the tracker format is versioned (`<!-- tracker: v1 -->`), the command line may still change
between minor versions. `SPEC.md` is implemented except for three things it specifies ahead of the
code: the standalone `--check` (§1.7), the scope check (§2.1) and the staleness warning (§2.2).

It drives the Claude Code CLI and depends on that CLI's flags and stream format, some of them
undocumented. A CLI release can change what the driver sees; `--dry-run` shows what a run would
pass.

## Development

Node LTS (`.node-version`), pnpm, Biome, `node:test`. The source is erasable-only TypeScript that
Node runs directly, so a checkout needs no build: `node src/cli.ts <plan-dir>`.

| Command              | Does                                                                              |
| -------------------- | --------------------------------------------------------------------------------- |
| `pnpm install`       | installs the two runtime dependencies and the dev tooling                         |
| `pnpm test`          | unit tests, then the end-to-end suite against the source                          |
| `pnpm run test:unit` | the parser and the helpers (`node:test`)                                          |
| `pnpm run test:e2e`  | the driver against throwaway git repos and a stub `claude`                        |
| `pnpm run typecheck` | `tsc --noEmit`. Node strips types and never checks them                           |
| `pnpm run lint`      | `biome check .`, read-only                                                        |
| `pnpm run format`    | `biome check --write .`                                                           |
| `pnpm run build`     | `tsc -p tsconfig.build.json` → `dist/`, the only code that is published           |
| `pnpm run smoke`     | builds, packs, installs the tarball and runs the end-to-end suite on that install |
| `pnpm run ci`        | typecheck, lint, unit tests and the smoke test. What CI runs                      |

No suite makes an API call, sends a notification or costs anything. `tests/e2e.sh` puts a stub
`claude` and a stub `curl` on `PATH`, which is the only practical way to exercise the refusals, the
ceilings and the stop conditions.

## License

[MIT](LICENSE)

#!/usr/bin/env node
/**
 * sprint — EXECUTE-phase driver for the multistep-plan convention.
 *
 *   sprint docs/analysis
 *
 * One ⬜ task = one fresh `claude -p` session. The loop lives here, not in the agent.
 * Termination is derived from PROGRESS.md + git, never from the agent saying "all done".
 *
 * The contract this implements — tracker format, stop conditions, exit codes, ceilings,
 * confinement — is ../SPEC.md. The planning convention it serves is ../PLANNING.md. Both ship
 * with the package, and `--spec` / `--guide` print them (see ./docs.ts).
 *
 * ## What a single run changed
 *
 * A branch answers "what did this sprint do", not "what did this run do". So HEAD is stamped into
 * .runs/ at the start and the commits added since are printed when the loop exits — including when
 * it exits badly, which is when you most want to look at them.
 */

import { readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import process from "node:process";
import { startVerifying } from "./activity.ts";
import { prompt, runTask, type TaskResult } from "./agent.ts";
import { type Cfg, defaults, EFFORTS } from "./config.ts";
import {
	guide,
	installSkill,
	SKILL_NAME,
	SKILL_SCOPES,
	type SkillScope,
	skillDir,
	spec,
	version,
} from "./docs.ts";
import { assertRepoState, ensureSprintBranch, gitClean, renamedInHead } from "./git.ts";
import { haveCurl, type Message, type Notifier, parseTarget, send } from "./notify.ts";
import {
	installSignalHandlers,
	isAborting,
	killChild,
	onAbort,
	type RunResult,
	run,
	sh,
	sleepUnlessAborting,
} from "./proc.ts";
import {
	acquireLock,
	clearCurrent,
	ensureRunsDir,
	leftoverCurrent,
	markCurrent,
	type Paths,
	paths,
	releaseLock,
	relocateRuns,
	stopPending,
	stopRequested,
} from "./runs.ts";
import type { Kind, Task, VerifyCommand } from "./tracker.ts";
import * as tracker from "./tracker.ts";
import { clock, nearlySpent, type UsageWindow, windowName } from "./usage.ts";
import { die, hms, killedBy, num, onDie, shellSplit } from "./util.ts";

/**
 * The built-in defaults, for the usage text. Every number `sprint -h` prints is read from here, so
 * the help cannot drift from `src/config.ts` — and it is the one place the planning convention
 * sends an author for them, instead of restating figures that go stale the day a default moves.
 */
const D = defaults();
/** One whole iteration at the defaults: the task clock, the kill grace and one `Verify:` command. */
const D_WORST_SEC = D.taskTimeoutSec + D.killGraceSec + D.testTimeoutSec;

const USAGE = `sprint — drives a plan's PROGRESS.md: one task, one fresh \`claude -p\` session, done derived

  sprint <plan-dir> [options]        run the sprint, e.g. sprint docs/analysis
  sprint --guide                     print the planning convention (PLANNING.md)
  sprint --spec                      print the tracker format and driver contract (SPEC.md)
  sprint --install-skill <scope>     install the \`sprint-plan\` skill for Claude Code
  sprint --version

Runs one ⬜ sprint task per fresh \`claude -p\` session, verifying PROGRESS.md, the git tree
and the test suite after each. Run it from the root of the repository the plan belongs to;
<plan-dir> is the directory holding PROGRESS.md, and is required — defaulting it just moves
a wrong-path mistake somewhere less obvious.

Planning
  The driver runs a plan; it does not write one. A plan set is written by your agent, in an
  ordinary conversation, following the convention that ships with this package — so it
  always matches the driver that will run it.

  --install-skill user     writes the \`sprint-plan\` skill to ~/.claude/skills/, for every
                           repository on this machine: ask Claude Code for "a multistep plan"
  --install-skill project  writes it to ./.claude/skills/ instead, for this repository
                           Either one puts PLANNING.md and SPEC.md beside the skill, as files an
                           agent reads whole. Re-run it after upgrading the driver.
  --guide                  prints PLANNING.md, for a person or for any other agent:
                           sprint --guide > PLANNING.md, then hand the agent that file
  --spec                   prints SPEC.md: the tracker format a plan must end in (§1), and
                           everything this driver does, verifies and refuses

  Each of these stands alone: no plan directory, no other flag.

Branch
  The sprint branch is the \`Branch:\` line under the sprint heading in PROGRESS.md. If you
  are not on it the driver switches to it — creating it if needed — before spending
  anything, but only from a default branch and only with a clean tree. Sitting on a third
  branch is a refusal, not a guess. One branch per sprint, not per run: re-running the
  driver against the same plan keeps adding to the same branch. When the loop exits it
  prints the commits *this run* added (HEAD is stamped into <plan-dir>/.runs/ at the start).

Plan-declared options
  Everything below can also be declared once in PROGRESS.md, as an \`Options:\` line under
  the sprint heading holding the flags you would otherwise type. The command line still
  wins, so a rehearsal overrides the plan without editing it. \`--bypass\`, \`--dry-run\` and
  \`-h\` are ignored there — a plan file must not drop the permission gate on your behalf.

  Verification is its own directive, because a sprint usually wants more than one command:
  \`Verify:\` lines accumulate and all of them must exit 0. A \`--test-cmd\` anywhere replaces
  the whole list. One of the two is required: the driver has no command of its own to fall
  back on, because which command proves a task landed is a fact about the repository, and
  guessing it is the kind of thing this driver refuses to do.

  The list is also run once before the first task of every run — the baseline. A sprint
  started on a red suite blames its first task for a failure that predates it, after the
  task has spent an hour finding that out. A red baseline is a refusal: nothing is spent.

  A command declared \`Verify-slow:\` is on that list like any other, except for a row whose
  \`Verify\` cell says \`light\` — a docs row that should not wait for an e2e suite. For that
  row it is postponed, not dropped: it runs after the next row that is not light, or once
  before the run ends, and a red one stops the run naming the rows it was owed for. The
  baseline is always the whole list, and a row cannot name commands of its own.

  \`--notify\` is ignored there too, and for a different reason than \`--bypass\`: an ntfy topic
  is the whole credential — anyone who knows it can read your run and publish to it — and a
  tracker is committed. It belongs to whoever started the run, not to the plan, so it comes
  from the environment or the command line.

  A tracker may hold more than one sprint section, each with its own directives, and every
  one of them is scoped to the row about to run. --model, --effort, --task-budget,
  --max-turns, --task-timeout, --test-cmd and --no-activity are re-read before each task,
  so they follow the row. The run-level ceilings — --max-tasks, --budget, --run-deadline,
  --no-branch — bound one counter over the whole loop, so they are fixed from the section
  the run starts in, and a row belonging to a section that declares different ones (or a
  different \`Branch:\`) ends the run at that boundary. Re-run to start that sprint on its
  own settings; from a default branch if it names a different one.

  Declare them in a fenced block. Bare lines parse too, but a markdown formatter on save
  reflows them into one paragraph and the declarations are lost; nothing reflows inside a
  fence. The driver refuses to start on a block that has been reflowed.

    \`\`\`sprint
    Branch: \`console-tweaks\`
    Options: --max-tasks 4 --budget 70
    Verify: npm test
    Verify: npm run typecheck
    \`\`\`

Options
  The defaults are ceilings sized well above an ordinary task, so a plan declares one only
  where it needs something different. A task starts only while a whole
  one still fits: at the defaults, not once $${D.maxCostUsd - D.maxCostUsdPerTask} is spent, nor with less than ${hms(D_WORST_SEC)}
  of the run deadline left (${hms(D.runDeadlineSec - D_WORST_SEC)} of starting time).

  --model <id>          model for every task session: an alias (haiku, sonnet, opus) or a
                        full id (default ${D.model} — pinned by the driver, not
                        inherited from your Claude Code config)
  --effort <level>      reasoning effort: ${EFFORTS.join(", ")}. Default ${D.effort},
                        pinned by the driver too — lower it for mechanical tasks
  --max-tasks <n>       stop after n tasks, however many ⬜ remain (default ${D.maxTasks})
  --budget <usd>        sprint ceiling; a task is not started unless a full task budget
                        fits under it (default ${D.maxCostUsd})
  --task-budget <usd>   per-task ceiling, enforced server-side (default ${D.maxCostUsdPerTask})
  --test-cmd <cmd>      one verification command, replacing the plan's \`Verify:\` list
  --no-baseline         skip the verification that runs before the first task. For a plan
                        whose first row is what makes the commands pass at all (a new
                        package with no suite yet); anywhere else it only postpones the
                        discovery. May be declared on the \`Options:\` line.
  --max-turns <n>       tool-call turns one task session may take (default ${D.maxTurns}). A
                        truncated session is paid for in full and lands nothing, so this
                        sits above legitimate work rather than close to it.
  --task-timeout <sec>  per-task wall clock (default ${D.taskTimeoutSec})
  --api-retries <n>     attempts after the first at a task whose session a transient API error
                        (429, 5xx, 529) cut off before it did anything (default ${D.apiRetries}). Only ever
                        applied when the failed session provably changed nothing — HEAD where
                        it was and a clean tree; one that had already edited or committed
                        stops the run as before. 0 waits for nothing. Either way, an outage
                        the retries cannot outlast ends the run with the row still ⬜ and
                        nothing to repair, so it exits 0: re-running is the whole remedy.
  --api-retry-backoff <sec>
                        the first of those waits (default ${D.apiRetryBackoffSec}); each further attempt waits
                        three times the last, and the wait counts against --run-deadline.
                        After a usage limit it is the pause added once the window has reset.
  --run-deadline <sec>  whole-loop wall clock (default ${D.runDeadlineSec}). A task is not started unless
                        its worst case still fits, so raise this alongside --task-timeout or
                        the loop stops early with tasks left.
  --no-activity         drop the live activity line. It is on by default: one self-rewriting
                        line — spinner, clock, tool count, current tool call — while a task
                        session runs, and the same line naming the command while a
                        verification does, so an unattended loop visibly is doing something
                        (redirected output gets one plain line per tool call or command
                        instead), and the run log lands as .runs/<id>-<ts>.jsonl — the whole
                        session. Turning it off runs the session in the quiet one-blob form: the
                        agent's stderr goes straight to yours, and the run log is .json — the
                        verdict alone.
  --no-branch           don't touch git branches: run on whatever is checked out, ignoring
                        the plan's \`Branch:\` line. A default branch is still refused.
  --notify <target>     ntfy target for the one message this run sends when it ends: a topic
                        (\`your-topic\` → ntfy.sh), a host and topic (\`ntfy.sh/your-topic\`), or a
                        full URL for your own server. \`SPRINT_NTFY\` is the same setting
                        without the typing, \`SPRINT_NTFY_TOKEN\` an \`Authorization: Bearer\`
                        for a server that wants one, and --no-notify turns an environment
                        one off for this run.
  --bypass              run task sessions with no permission gate (bypassPermissions instead
                        of acceptEdits): a task can run any shell command and reach files
                        outside the repo. What still holds: the session has only the tools
                        the driver names (no subagents, no web, no scheduling); a push to a
                        network remote fails however it is spelled; Claude Code itself
                        refuses writes under .claude/ and .git/; and the deny list catches
                        the plain spelling of a command — not \`git -C dir …\`, so read it
                        as a tripwire, not a wall. --max-turns, --task-budget and the
                        timeouts bound the rest. The gated mode refuses ordinary shell (a
                        loop, a pipe into sed), which is why sprints are run with this.
  --dry-run             run every pre-flight check, print the next task and the exact
                        prompt it would get, then exit. Spends nothing, switches nothing.
  -h, --help            this

Stopping
  Ctrl-C once stops the run: the task session *and everything it spawned* are signalled,
  given a few seconds to end the turn and record a result, then killed outright. Ctrl-C
  again quits immediately. Either way the driver is gone within ten seconds — a wedged
  cleanup cannot outlive the decision — and the partial run log is still on disk.
  To stop *between* tasks instead, letting the one in flight finish and be verified,
  touch <plan-dir>/.runs/STOP: the driver consumes the file and stops cleanly.

Notifications
  With a target configured, every run sends exactly one ntfy message as it ends — complete,
  stopped, refused to start, crashed or interrupted — carrying what stopped it, the tracker's
  counts, what it spent and where it ran. Never one per task: this is the ping that says come
  and look, not a progress feed. Sent with \`curl\` (it has to work from inside a signal
  handler and from inside a refusal, where nothing can be awaited), so a configured run
  refuses to start without curl on PATH rather than going quiet.
  \`--dry-run\` never sends: it resolves the target and checks for curl like any other
  pre-flight, prints where a real run would report, and stays silent — however it ends.

Usage limits
  On a subscription the dollar figures are notional and the plan's usage window is what
  stops a run. The session's stream says which window refused it and when that resets, so:
  a row the limit refused before it did anything is run again after the reset — not backed
  off against — if --run-deadline has room for the wait, and otherwise the run ends, exit 0,
  saying when to come back. Once the CLI warns that the 5-hour window is nearly used, the
  next row is not started until it has reset: a row begun then is a row cut off mid-edit.
  A row the limit does cut off mid-edit stops the run (exit 2) with its work in the tree.
  Ctrl-C or the STOP file ends a wait within seconds. None of this is available under
  --no-activity, which has no stream to read it from.

Resuming a session
  Beside any row that did not verify the driver prints \`claude --resume <session-id>\`.
  Run from the same directory, it reopens that session with everything it knew: to read
  why it blocked, to answer it and let it carry on, or to let a session a usage limit cut
  off finish once the window has reset. Re-run the sprint afterwards; a row the resumed
  session flipped to ✅ is taken as done, and the baseline verifies the tree it left.

Rules
  Every task session is handed your standing instructions — ~/.claude/CLAUDE.md, appended to
  its system prompt. It has to be passed explicitly: a task session loads the project's
  settings only, which keeps your permissions and hooks out of it and your CLAUDE.md with
  them. \`SPRINT_RULES=<file>\` names a different file; \`SPRINT_RULES=\` hands over none.
  \`--dry-run\` prints which.

Exit codes
  0  nothing needs you — sprint complete, STOP, a sprint boundary, or a ceiling reached
     with nothing broken
  1  refused to start — bad branch, dirty tree, unparseable PROGRESS.md, lock held
  2  stopped mid-sprint — a task failed, was blocked, or left the tree/suite unhappy;
     or ran dry with ⏸/🔒/dependency-gated rows left, which no re-run can change
  130  interrupted

Cheaper rehearsal: --dry-run first, then --max-tasks 1 --model haiku --budget 2.`;

const VALUE_FLAGS = new Set([
	"model",
	"effort",
	"api-retries",
	"api-retry-backoff",
	"max-tasks",
	"budget",
	"task-budget",
	"test-cmd",
	"max-turns",
	"task-timeout",
	"run-deadline",
	"notify",
	"install-skill",
]);
const BOOL_FLAGS = new Set([
	"help",
	"dry-run",
	"no-branch",
	"no-activity",
	"no-baseline",
	"bypass",
	"no-notify",
	"guide",
	"spec",
	"version",
]);
/**
 * The flags that are not about a run: the package's own documents (see ./docs.ts). Each stands
 * alone on the command line, and none of them means anything on a plan's `Options:` line.
 */
const DOC_FLAGS = ["guide", "spec", "version", "install-skill"];

/** `where` names the source when argv is not the command line — see `parseOptions`. */
function parseArgs(argv: string[], where = "") {
	const at = where ? `${where} — ` : "";
	const opts: Record<string, string | boolean> = {};
	const positional: string[] = [];

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "-h") {
			opts.help = true;
			continue;
		}
		if (!a.startsWith("--")) {
			positional.push(a);
			continue;
		}
		let name = a.slice(2);
		let value: string | undefined;
		const eq = name.indexOf("=");
		if (eq >= 0) {
			value = name.slice(eq + 1);
			name = name.slice(0, eq);
		}
		if (BOOL_FLAGS.has(name)) {
			opts[name] = true;
			continue;
		}
		if (!VALUE_FLAGS.has(name)) die(`🛑 ${at}Unknown option --${name}`, "", USAGE);
		value ??= argv[++i];
		if (value === undefined) die(`🛑 ${at}--${name} needs a value`);
		opts[name] = value;
	}
	return { opts, positional };
}

installSignalHandlers();

const { opts: CLI_OPTS, positional } = parseArgs(process.argv.slice(2));

if (CLI_OPTS.help) {
	console.log(USAGE);
	process.exit(0);
}

// ---- the package's own documents ---------------------------------------------
//
// Answered here, above everything that concerns a run: none of them needs a plan directory, a
// repository or git, and `npx @marianmeres/sprint --guide` has to work in an empty directory.
{
	const asked = DOC_FLAGS.filter((k) => CLI_OPTS[k] !== undefined);
	if (asked.length) {
		// Alone, or refused: `sprint docs/plan --spec` is somebody expecting one of two different
		// things, and printing a document where a run was meant (or the reverse) is a guess.
		if (asked.length > 1 || positional.length || Object.keys(CLI_OPTS).length > 1) {
			die(
				`🛑 --${asked[0]} stands alone — no plan directory and no other flag.`,
				`   It prints or installs one of the driver's own documents and runs nothing.`,
			);
		}
		const [flag] = asked;
		if (flag === "install-skill") {
			const scope = String(CLI_OPTS[flag]);
			if (!(SKILL_SCOPES as readonly string[]).includes(scope)) {
				die(
					`🛑 --install-skill takes ${SKILL_SCOPES.join(" or ")}, got "${scope}".`,
					`   user     ~/.claude/skills/${SKILL_NAME}/ — every repository on this machine`,
					`   project  ./.claude/skills/${SKILL_NAME}/ — this repository`,
				);
			}
			const home = process.env.HOME ?? "";
			if (scope === "user" && !home)
				die("🛑 --install-skill user needs $HOME, which is not set.");
			try {
				const done = installSkill(
					skillDir(scope as SkillScope, { home, cwd: process.cwd() }),
					`sprint --install-skill ${scope}`,
				);
				console.log(
					`✅ ${done.replaced ? "Updated" : "Installed"} the \`${SKILL_NAME}\` skill (sprint ${version()}):`,
				);
				for (const f of done.files) console.log(`   ${done.dir}/${f}`);
				console.log(
					`   In a new Claude Code session, ask for "a multistep plan for <topic>" or run /${SKILL_NAME}.`,
				);
			} catch (e) {
				die(`🛑 ${e instanceof Error ? e.message : String(e)}`);
			}
			process.exit(0);
		}
		const text = flag === "guide" ? guide() : flag === "spec" ? spec() : `${version()}\n`;
		// Waited for, not followed by an exit: a document is longer than a pipe's buffer, and
		// `process.exit()` after an unflushed write truncates `sprint --spec > SPEC.md` silently.
		await new Promise<void>((done) => process.stdout.write(text, () => done()));
		process.exit(0);
	}
}

if (positional.length === 0) {
	console.log(USAGE);
	process.exit(1);
}
if (positional.length > 1) {
	die(`🛑 Expected one plan directory, got ${positional.length}: ${positional.join(" ")}`);
}
/** Mutated in place, never replaced: `acquireLock`'s exit handler closes over this object, and
 * a task that archives its own plan set moves every path in it at once. */
const P: Paths = paths(positional[0].replace(/\/+$/, ""));
let PROGRESS = P.progress;

/** The tracker's current text. Re-read on demand: PROGRESS.md is tracked, so a branch switch or a
 * task's own commit changes it underfoot. */
const trackerText = () => readFileSync(PROGRESS, "utf8");

// ---- what this run says on the way out --------------------------------------
//
// Resolved and armed here, above every refusal that can follow, because "refused to start" is one
// of the endings that has to be announced — a scheduled run that never got going is exactly what
// silence would otherwise be read as. Only the paths are known at this point, and that is all the
// message needs; everything else it reports is state the loop keeps below.

/** Where this run reports to, or null when nothing asked it to. */
const NTFY: Notifier | null = (() => {
	if (CLI_OPTS["no-notify"]) return null;
	const typed = CLI_OPTS.notify !== undefined;
	const raw = String(typed ? CLI_OPTS.notify : (process.env.SPRINT_NTFY ?? "")).trim();
	// An unset — or deliberately emptied — environment variable is simply "no target". A `--notify`
	// typed with nothing after it is a different thing: someone asked for this and it is unusable.
	if (!typed && !raw) return null;

	const where = typed ? "--notify" : "SPRINT_NTFY";
	const target = parseTarget(raw);
	if (target.error !== undefined) {
		die(
			`🛑 ${where} — ${target.error}`,
			`   Give it a topic (\`your-topic\`, on ntfy.sh), a host and topic (\`ntfy.sh/your-topic\`),`,
			`   or a full URL for your own server (\`https://ntfy.example.com/your-topic\`).`,
		);
	}
	// Said now rather than discovered at the end of a four-hour run: once a run notifies, no
	// message means "still going", and a target that can never be reached makes that a lie.
	if (!haveCurl()) {
		die(
			`🛑 ${where} is set but \`curl\` is not on PATH — it is what the driver sends with, because`,
			`   a notification has to work from inside a signal handler, where nothing can be awaited.`,
			`   Install curl, or drop the notification for this run with --no-notify.`,
		);
	}
	return {
		url: target.url,
		token: process.env.SPRINT_NTFY_TOKEN || null,
		timeoutSec: 10,
	};
})();

const startedAt = Date.now();
const elapsed = () => (Date.now() - startedAt) / 1000;

// 0 = nothing needs you (sprint done, STOP, a ceiling reached with nothing broken), 1 = refused
// to start (see die()), 2 = stopped mid-sprint *or* ran dry with rows only a human can move,
// 130 = signalled. SPEC §3.3.
const NEEDS_YOU = 2;

/** What this run tells whatever is watching it — see NEEDS_YOU and SPEC §3.3. */
let exitCode = 0;
let spent = 0;
/**
 * How long each row this run attempted actually took, wall clock, in the order they ran.
 *
 * Observational only. Nothing here feeds a decision — the run deadline still budgets by the
 * declared ceilings (`perTaskWorstCaseSec`), never by a measured average — because a driver that
 * predicted how long the next task "should" take would be accumulating exactly the judgement SPEC
 * keeps out of it. This exists so the person reading the run can see where its hours went.
 */
const timings: { id: string; sec: number; verified: boolean }[] = [];
/** Commits this run added, filled in by `reportRunRange` on the way out. */
let runCommits = 0;
/**
 * Why the loop stopped, in the few words a phone shows — set beside the console line that says the
 * same thing at length. Empty means nothing set it, which the message says rather than papers over.
 */
let ending = "";
/**
 * The run ran dry with nothing left but `🔒` rows and rows gated behind them — the machine did
 * everything it was allowed to and the rest was always yours. Exit 2 all the same (§3.3: a re-run
 * changes nothing), but the message says "your turn", not "needs you": a planned handover must not
 * arrive on a phone looking like the 3am failure it is not. One `⏸` row anywhere and it is not a
 * handover — that is a decision the plan's sweep missed, and it *does* need you.
 */
let handedOver = false;
/**
 * The row whose session did not complete this run. Its agent may still have flipped it to ✅ and
 * committed, and the bookkeeping on the way out will then record that hash — honestly: the commit
 * exists and the cell names it — but nothing checked it, and that has to be said beside the
 * recording rather than left for the reader to work out from a ❌ and a 🔖 on adjacent lines.
 */
let unverified = "";
let notified = false;
/** The branch the run is on, once it is known. Part of the message, not of any decision. */
let BRANCH = "";
/**
 * Set the moment a task session is spawned. It is what separates the two `die()`s that print
 * nearly the same words: a dirty tree found before anything ran is a refusal, and the same tree
 * found at the top of the fourth iteration is a run that stopped with three tasks behind it.
 */
let ran = false;

/**
 * The one message this run sends, whatever the ending. Exactly one: the first caller wins and the
 * rest are no-ops, because an exit can travel through more than one of the hooks below.
 *
 * The counts come off the tracker rather than off a tally the loop kept — the same "derived, never
 * reported" rule the driver judges a task by — and are simply absent when there is no tracker to
 * read, which is the case for most of the refusals.
 */
function announce(kind: "refused" | "stopped" | "crashed" | "end", why: string): void {
	if (!NTFY || notified || DRY_RUN) return;
	notified = true;

	let counts = "";
	let left = -1;
	try {
		const rows = tracker.parse(trackerText()).tasks.filter((t) => t.kind === "sprint");
		const n = (s: string) => rows.filter((t) => t.status === s).length;
		left = n("⬜");
		const parts = [
			`✅ ${n("✅")}`,
			`⬜ ${left}`,
			...(["🚧", "⏸", "🔒", "⏭"] as const).filter((s) => n(s)).map((s) => `${s} ${n(s)}`),
		];
		counts = `${parts.join(" · ")} of ${rows.length}`;
	} catch {
		// no readable tracker — the message says what it can
	}

	const [state, priority, tags]: [string, number, string] =
		kind === "refused"
			? ["refused to start", 4, "no_entry"]
			: kind === "stopped"
				? ["stopped", 4, "warning"]
				: kind === "crashed"
					? ["crashed", 4, "boom"]
					: isAborting()
						? ["interrupted", 2, "octagonal_sign"]
						: handedOver
							? ["your turn", 3, "raised_hand"]
							: exitCode === NEEDS_YOU
								? ["needs you", 4, "warning"]
								: left === 0
									? ["complete", 3, "white_check_mark"]
									: ["stopped early", 3, "hourglass_flowing_sand"];

	const host = (() => {
		try {
			return hostname();
		} catch {
			return "";
		}
	})();
	const spend =
		`$${spent.toFixed(2)} · ${hms(elapsed())}` +
		(runCommits ? ` · ${runCommits} commit${runCommits === 1 ? "" : "s"}` : "");

	const message: Message = {
		title: `sprint ${P.dir}: ${state}`,
		body: [
			why || (isAborting() ? "stopped on a signal" : "(no reason recorded — go and look)"),
			kind === "refused" ? "" : counts,
			kind === "refused" ? "" : spend,
			[P.dir, BRANCH, host].filter(Boolean).join(" · "),
		]
			.filter(Boolean)
			.join("\n"),
		priority,
		tags,
	};

	const sent = send(NTFY, message);
	if (!sent.ok) console.warn(`⚠️  Notification not delivered to ${NTFY.url}: ${sent.why}`);
}

// A rehearsal says nothing on any exit — not the refusals it exists to surface, not its own end.
// The target is still resolved and curl still checked above, so a wrong topic is a refusal here;
// only the sending is off. Spending nothing includes not pinging anybody's phone.
const DRY_RUN = !!CLI_OPTS["dry-run"];

if (NTFY && !DRY_RUN) {
	// Three hooks, because there is no single place a Node program ends. `die()` is a synchronous
	// exit that skips the loop's `finally`; the crash monitor catches a throw that never reaches it
	// either (a module's top-level throw surfaces as an unhandled *rejection*, not an exception);
	// and `exit` is the backstop for every exit that reaches none of them — the signal handler's
	// shutdown deadline above all. The `finally` sends the good message first; these only fire when
	// it never ran.
	//
	// A refusal above the loop never spent anything; the same `die()` below it — the tree found
	// dirty before a task — has a run behind it, and calling that "refused to start" would be a
	// small lie in the one message anybody actually reads.
	onDie((lines) =>
		announce(
			ran ? "stopped" : "refused",
			lines.map((l) =>
				l
					.split("\n")[0]
					.replace(/^🛑\s*/, "")
					.trim(),
			)[0] ?? "",
		),
	);
	// The monitor, not `uncaughtException` / `unhandledRejection`: a listener on either of those
	// replaces Node's crash with carrying on, and a driver that carries on past an error it never
	// handled is worse than one that stops. The monitor only watches. Under Node's default
	// `--unhandled-rejections=throw` an unhandled rejection reaches it too, as `origin`.
	process.on("uncaughtExceptionMonitor", (e, origin) =>
		announce(
			"crashed",
			origin === "unhandledRejection" || !(e instanceof Error) ? String(e) : e.message,
		),
	);
	// Runs after a crash as well; `notified` keeps that to the one message already sent.
	process.on("exit", () => announce("end", ending));
}

// Before git is touched: a typed flag with a bad value must not cost a branch switch first.
checkOptionValues(CLI_OPTS, "");

/**
 * The operator's standing instructions, handed to every task session — or `""` for none.
 *
 * A task session is started with `--setting-sources project`, which keeps the user's permissions,
 * hooks and plugins out of it and, with them, `~/.claude/CLAUDE.md`. That file is where the
 * operator's standing rules live ("kill by PID, never by pattern", what must never be published):
 * rules meant for every session, which the unattended ones would be the only ones not to get. So
 * it is passed explicitly, as a file appended to the system prompt, and arrives without the
 * settings.
 *
 * `SPRINT_RULES` names a different file, and set to nothing it means none. Like the notification
 * target it belongs to whoever starts the run, not to the plan: a tracker is committed, and a
 * plan must not be able to choose what an agent is told about your machine.
 */
const RULES_FILE: string = (() => {
	const typed = process.env.SPRINT_RULES;
	if (typed !== undefined) {
		const path = typed.trim();
		if (!path) return "";
		try {
			if (statSync(path).isFile()) return realpathSync(path);
		} catch {
			// falls through to the refusal
		}
		die(
			`🛑 SPRINT_RULES names ${path}, which is not a readable file.`,
			`   Point it at the instructions every task session should get, or set it to nothing`,
			`   (SPRINT_RULES=) to run without any.`,
		);
	}
	const home = process.env.HOME;
	if (!home) return "";
	try {
		return statSync(`${home}/.claude/CLAUDE.md`).isFile() ? `${home}/.claude/CLAUDE.md` : "";
	} catch {
		return ""; // no such file: nothing to hand over, and nothing ambiguous about that
	}
})();

// The friendliest failure there is, so nothing gets a chance to fail less clearly first:
// every read below is of this file.
try {
	statSync(PROGRESS);
} catch {
	die(
		`🛑 ${PROGRESS} not found (cwd ${process.cwd()}).`,
		`   Run this from the target repository root: sprint docs/<slug>`,
	);
}

/**
 * The tracker parsed for *scoping* only. `Options:` is scoped to the row about to run, which means
 * reading the rows to find it — and this happens before the full validation in `loadTasks()`, which
 * needs the repo state. A file that will be refused there still parses to something here (often
 * nothing), and a scope of "nothing" is the whole document, which is where this reader started.
 */
const scopeTasks = (): Task[] => tracker.parse(trackerText()).tasks;

/**
 * `Options:` carries two kinds of flag and they are resolved differently, because only one of them
 * has a per-row meaning at all.
 *
 * These bound **one counter over the whole run**: the loop's iteration cap, the accumulated spend,
 * the wall clock. "The ceiling changes as the run crosses a heading" would need per-section
 * counters that do not exist, and a `--max-tasks` that moves is a loop bound mutating under itself.
 * So they are resolved once, from the section the run starts in — and a row belonging to a section
 * that declares different ones ends the run instead (see `sectionOf`).
 *
 * Everything else — `--model`, `--effort`, `--task-budget`, `--max-turns`, `--task-timeout`,
 * `--api-retries`, `--api-retry-backoff`, `--test-cmd`, `--no-activity` — is read fresh when a
 * session is spawned, so it is re-resolved per task and a plan may genuinely say "sprint 1 at
 * opus/xhigh, sprint 2 at sonnet/medium".
 */
const RUN_LEVEL_FLAGS = ["max-tasks", "budget", "run-deadline", "no-branch"];

/**
 * One `Options:` value parsed into flags, refusing anything a command line would refuse.
 *
 * `--bypass` is deliberately not honoured here: it is the one flag whose cost is not a number, so
 * dropping the permission gate stays a decision you make at the prompt, per run.
 *
 * `--notify` is not honoured either, for a different reason: an ntfy topic is the whole credential
 * — knowing it is enough to read the run and to publish to it — and a tracker is a committed file.
 * It is also a property of whoever started the run rather than of the plan, so it comes from the
 * environment or the command line, and a plan cannot redirect it or switch it off.
 */
function parseOptions(flags: string, where: string): Record<string, string | boolean> {
	const { opts, positional: extra } = parseArgs(
		shellSplit(flags, `the "Options:" line of ${where}`),
		where,
	);
	if (extra.length) {
		die(
			`🛑 ${where} — the "Options:" line carries a non-flag argument: ${extra.join(" ")}`,
			`   It declares flags only — the plan directory stays on the command line.`,
		);
	}
	// Not a run option at all, so not something to ignore quietly: a plan that carries one was
	// written by somebody who expected it to do something.
	const stray = DOC_FLAGS.find((k) => opts[k] !== undefined);
	if (stray) {
		die(
			`🛑 ${where} — the "Options:" line carries --${stray}, which is not a run option.`,
			`   It prints or installs one of the driver's own documents; type it on its own.`,
		);
	}
	for (const k of ["bypass", "dry-run", "help", "notify", "no-notify"]) delete opts[k];
	return opts;
}

/**
 * Every value check the flags carry, run without applying them.
 *
 * Separate from applying them so that *every* declaration in the file can be checked up front:
 * a later sprint section's flags are applied when the run reaches it, and discovering a typo there
 * mid-run would exit 1 — "refused to start", long past the point where that is true, and past the
 * `finally` that releases the lock and records the commit hashes.
 */
function checkOptionValues(opts: Record<string, string | boolean>, where: string): void {
	if (opts.effort !== undefined && !EFFORTS.includes(String(opts.effort))) {
		die(
			`🛑 ${where ? `${where} — ` : ""}--effort must be one of ${EFFORTS.join(", ")}, got ` +
				`"${opts.effort}"`,
		);
	}
	for (const k of [
		"max-tasks",
		"budget",
		"task-budget",
		"max-turns",
		"task-timeout",
		"run-deadline",
		"api-retry-backoff",
	]) {
		num(k, opts[k], 1, where);
	}
	// The one count whose zero is a choice rather than a typo: "do not wait out an overloaded API".
	num("api-retries", opts["api-retries"], 0, where, 0);
}

/**
 * The plan's declaration for the row about to run — its `Options:` line as flags, or nothing.
 * The branch is already read out of PROGRESS.md on the grounds that it is data rather than a chore;
 * a sprint's test command and its ceilings are the same kind of datum — a property of the plan, not
 * of the invocation.
 */
function planOptions(tasks: Task[]): Record<string, string | boolean> {
	const d = tracker.optionsInForce(trackerText(), tasks);
	return d ? parseOptions(d.flags, `${PROGRESS}:${d.line}`) : {};
}

/** What actually governs the row about to run: the plan's declaration, under the command line. */
const optionsFor = (tasks: Task[]): Record<string, string | boolean> => ({
	...planOptions(tasks),
	...CLI_OPTS,
});

const CFG: Cfg = defaults();
CFG.rulesFile = RULES_FILE;
if (CLI_OPTS.bypass) CFG.permissionMode = "bypassPermissions";

/**
 * The run-level ceilings, applied once. See `RUN_LEVEL_FLAGS` for why they are not per-row.
 */
function applyRunLevelOptions(opts: Record<string, string | boolean>): void {
	// From the pristine defaults, not from CFG: this runs twice — once before the branch switch,
	// for `--no-branch`, and once after it for real — and the second pass must not inherit the
	// first's values as its fallbacks.
	const base = defaults();
	CFG.autoBranch = !opts["no-branch"];
	CFG.maxTasks = num("max-tasks", opts["max-tasks"], base.maxTasks);
	CFG.maxCostUsd = num("budget", opts.budget, base.maxCostUsd);
	CFG.runDeadlineSec = num("run-deadline", opts["run-deadline"], base.runDeadlineSec);
}

/**
 * The per-task half, re-applied before each task from the section the row about to run sits in.
 *
 * Reset from the pristine defaults every time rather than layered on the last ones: a later
 * `Options:` line *replaces* the earlier one (§1.2), so a flag it does not carry has to fall back,
 * not persist. Values are assumed already checked — `checkOptionValues` has seen every declaration
 * in the file — so nothing here exits mid-run.
 */
function applyTaskOptions(opts: Record<string, string | boolean>, initial: boolean): void {
	const base = defaults();
	CFG.model = opts.model ? String(opts.model) : base.model;
	CFG.effort = opts.effort ? String(opts.effort) : base.effort;
	CFG.activity = !opts["no-activity"];
	CFG.maxTurns = num("max-turns", opts["max-turns"], base.maxTurns);
	CFG.taskTimeoutSec = num("task-timeout", opts["task-timeout"], base.taskTimeoutSec);
	CFG.maxCostUsdPerTask = num("task-budget", opts["task-budget"], base.maxCostUsdPerTask);
	CFG.apiRetries = num("api-retries", opts["api-retries"], base.apiRetries, "", 0);
	CFG.apiRetryBackoffSec = num(
		"api-retry-backoff",
		opts["api-retry-backoff"],
		base.apiRetryBackoffSec,
	);
	if (CFG.maxCostUsdPerTask > CFG.maxCostUsd) {
		// A task budget above the sprint budget means the pre-flight check can never pass. Only the
		// first resolution can refuse over it: a later section is reached only with the run budget
		// unchanged, so there the pairing is simply wrong and the run's own ceiling wins.
		if (initial && opts["task-budget"]) {
			die(
				`🛑 --task-budget ($${CFG.maxCostUsdPerTask}) exceeds --budget ($${CFG.maxCostUsd}),`,
				`   so no task could ever start. Raise the sprint budget or lower the task one.`,
			);
		}
		// Only for a value somebody declared. The *default* task budget sitting above a smaller
		// sprint budget is not a plan bug, it is `--budget 2` on a rehearsal: it yields without a
		// word, on every task, instead of being reported as a declaration nobody made.
		if (!initial && opts["task-budget"]) {
			console.warn(
				`⚠️  --task-budget ($${CFG.maxCostUsdPerTask}) declared for this row exceeds the run's` +
					` --budget ($${CFG.maxCostUsd}) — capped at the run's ceiling.`,
			);
		}
		CFG.maxCostUsdPerTask = CFG.maxCostUsd;
	}
}

// `--no-branch` and `Branch:` both have to be known *before* the switch, so they are read from the
// tracker as it is checked out now. Everything else is resolved after it, from the copy on the
// sprint branch — which for a resumed run is the one with the current statuses, and the statuses
// are what scope a declaration to a section.
applyRunLevelOptions(optionsFor(scopeTasks()));

/**
 * The verification commands for the row about to run (SPEC §1.2): the plan's `Verify:` lines,
 * which accumulate and must all pass. An explicit `--test-cmd` — typed, or declared on the
 * `Options:` line — replaces the whole list, which is what makes a cheap rehearsal possible
 * without editing the plan.
 *
 * Empty when the plan declares neither. There is deliberately no built-in command to fall back
 * on: any default would be a guess about the repository's toolchain, and a guess that happens to
 * exit 0 verifies nothing. The callers refuse instead — see `noVerification`.
 *
 * Resolved per task rather than once: `Verify:` is scoped to the row, so a file that has grown a
 * second sprint section verifies each of them the way that section asked for. `opts` is that row's
 * own options for the same reason — a later section may declare its own `--test-cmd`.
 *
 * This is the whole list, `Verify-slow:` commands included and marked as such: it is what the
 * baseline runs and what the deadline budgets for. What one row is verified by is `rowVerify`. A
 * `--test-cmd` is never slow — it is one command somebody chose for this run.
 */
function resolveVerify(tasks: Task[], opts: Record<string, string | boolean>): VerifyCommand[] {
	if (opts["test-cmd"]) return [{ cmd: String(opts["test-cmd"]), slow: false }];
	return tracker.verifyPlan(trackerText(), tasks);
}

/** What one row is verified by, and what it leaves for later. */
type RowVerify = { run: string[]; postponed: string[] };

/**
 * One row's share of the list (SPEC §2.4): all of it, or — for a row the plan marks `light` — the
 * commands not declared `Verify-slow:`, with the rest named as `postponed`.
 *
 * Postponed, not dropped: the loop keeps what it owes those rows (`owed`) and pays before it
 * reports anything. A row can only ever subtract from the list, so whatever it is verified by is
 * something the baseline has already run.
 */
function rowVerify(plan: VerifyCommand[], row: Task): RowVerify {
	const later = (c: VerifyCommand) => row.verify === "light" && c.slow;
	return {
		run: plan.filter((c) => !later(c)).map((c) => c.cmd),
		postponed: plan.filter(later).map((c) => c.cmd),
	};
}

/**
 * A `light` row with nothing to postpone, said rather than refused: it is verified by the whole
 * list, so the mistake costs time and not safety. Quiet under `--test-cmd`, where that is simply
 * what replacing the list means.
 */
function noteIdleLight(
	row: Task,
	plan: VerifyCommand[],
	opts: Record<string, string | boolean>,
): void {
	if (row.verify !== "light" || opts["test-cmd"] || plan.some((c) => c.slow)) return;
	console.warn(
		`⚠️  ${row.id} is marked \`light\`, but no \`Verify-slow:\` command is declared for it — ` +
			`it is verified by the whole list.`,
	);
}

/** What to say when a row has nothing to be verified by. One wording, wherever it is found. */
const noVerification = (id: string): string[] => [
	`🛑 ${PROGRESS} declares no \`Verify:\` command for ${id}, and no --test-cmd was given.`,
	`   The driver has no command of its own to fall back on: which command proves a task landed`,
	`   is a fact about this repository. Add a line to the sprint's fenced block, e.g.`,
	`       Verify: pnpm test`,
	`   or pass --test-cmd "<command>" for this run.`,
];

/** Parse + refuse to run on anything ambiguous. A silent zero-row parse must not read as "done". */
function loadTasks(): Task[] {
	const text = trackerText();
	// Checked before the rows: a formatter pass explains every other kind of drift below it, and
	// its damage is the only one that would otherwise run to completion looking healthy.
	const mangled = tracker.mangledDirectives(text);
	if (mangled.length) {
		die(
			`🛑 ${PROGRESS} has directive lines a markdown formatter has reflowed:`,
			...mangled.map((m) => `  ${PROGRESS}:${m.line} — ${m.why}\n    ${m.raw}`),
			`   Joined or wrapped, they stop parsing and are dropped silently — the sprint would run`,
			`   on default ceilings, without the verification the plan declared. Restore the lines, then put`,
			`   the block in a \`\`\`sprint fence (SPEC §1.2): no formatter reflows inside one.`,
		);
	}
	// The same silent loss by a different route: a line that is not a directive is skipped.
	const unknown = tracker.unknownDirectives(text);
	if (unknown.length) {
		die(
			`🛑 ${PROGRESS} has lines spelled like a directive that are not one:`,
			...unknown.map((m) => `  ${PROGRESS}:${m.line} — ${m.why}\n    ${m.raw}`),
			`   They would be skipped, and the command each one names would never run (SPEC §1.7).`,
		);
	}
	const { tasks, malformed } = tracker.parse(text);
	if (malformed.length) {
		die(
			`🛑 ${PROGRESS} has rows that look like tasks but do not parse:`,
			...malformed.map((m) => `  ${PROGRESS}:${m.line} — ${m.why}\n    ${m.raw}`),
		);
	}
	if (!tasks.length) {
		die(
			`🛑 No task rows parsed from ${PROGRESS}.`,
			`   Expected a table headed \`| Status | ID | Task | Source | Commit |\` with rows like`,
			`   \`| ⬜ | T01 | … | … | — |\` (see SPEC.md §1). Empty output means format drift or the`,
			`   wrong directory — it is never treated as "sprint complete".`,
		);
	}
	const dupes = tracker.duplicateIds(tasks);
	if (dupes.length) {
		die(
			`🛑 Duplicate task ids in ${PROGRESS} — ids are permanent and unique (§3):`,
			...dupes,
			`   A duplicate defeats the no-progress guard: the same task would re-run every pass.`,
		);
	}
	const badDeps = tracker.validateDeps(tasks);
	if (badDeps.length) {
		die(
			`🛑 The Deps column in ${PROGRESS} does not describe a runnable graph (§1.7):`,
			...badDeps,
			`   A ⬜ row runs only once every id it names is ✅, so a dep that cannot resolve is a row`,
			`   that would never run — said now, rather than as "nothing runnable" at 4am.`,
		);
	}
	const bare = tracker.lightRowsUnverified(text, tasks);
	if (bare.length) {
		die(
			`🛑 ${PROGRESS} marks rows \`light\` that would then be verified by nothing (§1.7):`,
			...bare,
			`   A light row leaves the \`Verify-slow:\` commands out, so it needs a \`Verify:\` one left`,
			`   over. Declare a quick command as \`Verify:\`, or clear the row's Verify cell.`,
		);
	}
	if (!tasks.some((t) => t.kind === "sprint")) {
		die(`🛑 ${PROGRESS} has no sprint-table rows — nothing for the driver to run.`);
	}
	return tasks;
}

/** The `⬜` sprint rows that cannot run yet, each with the deps it is still waiting on (§1.6). */
function gatedRows(tasks: Task[]) {
	return tasks
		.filter((t) => t.kind === "sprint" && t.status === "⬜")
		.map((t) => ({ task: t, on: tracker.blockingDeps(t, tasks) }))
		.filter((g) => g.on.length > 0);
}

/**
 * The sprint rows a run cannot move and a human must (SPEC §3.3), in the three flavours the reader
 * cares about and the loop does not: `⏸`, a decision that escaped the plan's sweep · `🔒`, a step
 * that was never the machine's to take · a `⬜` row gated behind one of those. So they are counted
 * apart and worded apart.
 *
 * Any of them makes a dry sprint exit 2 rather than "complete": re-running the driver unchanged
 * cannot move them, so exiting 0 would tell whatever is watching that the sprint landed. The
 * *message* tells them apart, though: `⏸` anywhere is "needs you", while only `🔒` and rows gated
 * on them is "your turn" — see `handedOver`. Backlog rows are excluded deliberately — they are never run in the first place, so a `⏸` down
 * there says nothing about whether *this* sprint finished.
 *
 * Only meaningful once `selectNext` has come back empty: before that, a gated row is simply a row
 * whose turn has not come.
 */
function needsHuman(tasks: Task[]) {
	const rows = (status: string) =>
		tasks.filter((t) => t.kind === "sprint" && t.status === status);
	const blocked = rows("⏸");
	const locked = rows("🔒");
	const gated = gatedRows(tasks);
	const waitingOn = [...new Set(gated.flatMap((g) => g.on))];
	return {
		blocked,
		locked,
		gated,
		any: blocked.length + locked.length + gated.length > 0,
		note: [
			blocked.length ? `${blocked.length} still ⏸ — needs your decision` : "",
			locked.length ? `${locked.length} 🔒 — yours to do` : "",
			gated.length ? `${gated.length} ⬜ waiting on ${waitingOn.join(", ")}` : "",
		]
			.filter(Boolean)
			.join(" · "),
	};
}

// ---- loop -------------------------------------------------------------------

// Order matters: the plan is validated before the branch is read out of it, and the tasks are then
// read *again* below — PROGRESS.md is a tracked file, so a switch can change it underfoot.
const REPO = await assertRepoState(P.dir);

/** The tracker's path *as git knows it*, captured while the plan directory certainly exists — it
 * is the only name a rename can be looked up by once the file is no longer where we left it. */
let PROGRESS_REPO_REL = (() => {
	const abs = realpathSync(P.dir);
	const rel = abs === REPO.root ? "" : abs.slice(REPO.root.length + 1);
	return rel ? `${rel}/PROGRESS.md` : "PROGRESS.md";
})();

await ensureSprintBranch(REPO, loadTasks(), trackerText(), {
	progress: PROGRESS,
	protectedBranches: CFG.protectedBranches,
	autoBranch: CFG.autoBranch,
	dryRun: DRY_RUN,
});

// Read back rather than taken from the plan: with `--no-branch` the plan's `Branch:` line is not
// where the commits are going, and a notification naming the wrong branch is worse than one naming
// none. Nothing decides anything on this — it is here so the message can say where to look.
BRANCH = (await sh("git", ["rev-parse", "--abbrev-ref", "HEAD"])).stdout || "";

// Every `Options:` declaration in the file, not only the one in force: a later sprint section's
// flags are applied when the run reaches it, and a typo there is a refusal now rather than an exit
// code six tasks in. Cheap, and it is the same parser that would later refuse to run.
for (const d of tracker.optionsDeclarations(trackerText())) {
	if (d.flags === null) continue;
	const where = `${PROGRESS}:${d.line}`;
	checkOptionValues(parseOptions(d.flags, where), where);
}

/**
 * What ties this run to one sprint section: the branch it commits to, and the run-level ceilings it
 * was configured with. Both are read from the row *about to run*, so both change as the sprint
 * table crosses a heading — and neither can be honoured retroactively once the loop is under way.
 *
 * Flags typed on the command line are left out: they override the plan everywhere, so a section
 * that declares a different value for one of them changes nothing about this run.
 */
function sectionOf(tasks: Task[]): Record<string, string> {
	const opts = planOptions(tasks);
	const out: Record<string, string> = {};
	if (CFG.autoBranch) out.branch = tracker.declaredBranch(trackerText(), tasks).name ?? "(none)";
	for (const k of RUN_LEVEL_FLAGS) {
		if (k in CLI_OPTS) continue;
		out[k] = String(opts[k] ?? "(default)");
	}
	return out;
}

// Resolved here rather than at startup: `ensureSprintBranch` may have switched us, and PROGRESS.md
// is tracked — the copy on the sprint branch is the one with the current statuses, and the statuses
// are what scope a declaration to a section.
const PLAN_OPTS = planOptions(loadTasks());
const OPTS = { ...PLAN_OPTS, ...CLI_OPTS };
applyRunLevelOptions(OPTS);
applyTaskOptions(OPTS, true);

/**
 * Verify before the first task of this run (SPEC §2), unless the plan or the operator says the
 * commands cannot pass yet. Resolved once, like the run-level ceilings, but deliberately not one of
 * `RUN_LEVEL_FLAGS`: it is a fact about where the run *starts*, so a later section that does not
 * repeat it is not a boundary.
 */
const BASELINE = !OPTS["no-baseline"];

/** The section this run belongs to. A row from any other one ends it — see the loop. */
const RUN_SECTION = sectionOf(loadTasks());

if (Object.keys(PLAN_OPTS).length) {
	const at = tracker.optionsInForce(trackerText(), loadTasks());
	const shown = Object.keys(PLAN_OPTS).map((k) =>
		k in CLI_OPTS ? `--${k} (overridden)` : `--${k}`,
	);
	console.log(`   plan:   ${PROGRESS}:${at?.line} declares ${shown.join(" ")}`);
}

// Two ways of saying the same thing, in the same file, is a plan bug worth naming exactly once.
if (PLAN_OPTS["test-cmd"] && tracker.verifyCommands(trackerText(), loadTasks()).length) {
	console.warn(
		`⚠️  ${PROGRESS} declares both --test-cmd and Verify: lines. --test-cmd wins and the` +
			` Verify: lines are ignored — keep one of them.`,
	);
}

// A driver that died outright (a SIGKILL, a login session torn down, a machine out of swap) ran
// none of its exits, so the marker it wrote before the row still names that row (§2.3). Say so
// before anything else, and in a rehearsal too. It is the first thing to know after a crash, and
// it explains the dirty tree and the stale lock that come with it. A real run clears it below,
// once it holds the lock. A rehearsal leaves it, so it can be repeated.
const died = leftoverCurrent(P);
if (died) {
	console.warn(`⚠️  An earlier run died mid-row, and its marker still names the row: ${died}`);
	console.warn(
		`   Its run log is that row's newest ${P.runs}/<id>-*.jsonl, written as the session ran,` +
			` so it ends where the driver did. Whatever the session changed is still in the tree.`,
	);
}

if (DRY_RUN) {
	const tasks = loadTasks(); // same validation as a real run — it exits 1 on anything ambiguous
	const count = (kind: Kind, status: string) =>
		tasks.filter((t) => t.kind === kind && t.status === status).length;
	const clean = await gitClean();
	const next = tracker.selectNext(tasks);

	console.log(`   tree:   ${clean.ok ? "clean" : clean.why.split("\n")[0]}`);
	// Every status a sprint row can hold, the two the driver will never run included: "3 ⬜ · 2 🔒"
	// is the rehearsal saying which of what is left is yours (§1.5).
	console.log(
		`   sprint: ${count("sprint", "⬜")} ⬜ · ${count("sprint", "🚧")} 🚧 · ` +
			`${count("sprint", "⏸")} ⏸ · ${count("sprint", "🔒")} 🔒 · ` +
			`${count("sprint", "✅")} ✅ · ${count("sprint", "⏭")} ⏭   backlog: ${
				tasks.filter((t) => t.kind === "backlog").length
			} rows`,
	);
	// Only the gated rows *above* the one about to run: without them, "would run T03" when T01 is
	// sitting right there reads as a driver bug. The gated rows below it are simply rows whose turn
	// has not come, and listing a whole topologically-ordered plan back says nothing. When nothing
	// is runnable at all, the `!next` branch below names every one of them instead.
	const skipped = next ? gatedRows(tasks).filter((g) => g.task.line < next.line) : [];
	if (skipped.length) {
		console.log(
			`   gated:  ${skipped
				.map((g) => `${g.task.id} waits on ${g.on.join(", ")}`)
				.join(" · ")} — passed over`,
		);
	}
	console.log(
		`   limits: ${CFG.maxTasks} tasks · $${CFG.maxCostUsd} sprint / $${CFG.maxCostUsdPerTask} task · ` +
			`${CFG.maxTurns} turns · ${CFG.taskTimeoutSec}s task · ${CFG.runDeadlineSec}s run · ` +
			`${CFG.apiRetries ? `${CFG.apiRetries} API retries` : "no API retries"}`,
	);
	// Which line those came from, not just what they are. A tracker with a second sprint section
	// declares two sets, and "10 tasks" reads as a property of the plan until it is named — which
	// is the whole difference between rehearsing this run and rehearsing some other one.
	const declaredAt = tracker.optionsInForce(trackerText(), tasks);
	if (declaredAt) {
		console.log(
			`   source: ${PROGRESS}:${declaredAt.line} — the "Options:" line in force for ` +
				`${next ? next.id : "the last sprint row"}`,
		);
	}
	console.log(
		`   model:  ${CFG.model || "(config default)"} · effort ${
			CFG.effort || "(config default)"
		} · context compacts at a ${CFG.autoCompact || "(config default)"} window`,
	);
	// Loud on purpose: --bypass is the one flag whose cost is not a number, and a rehearsal is
	// where you want to notice you left it on.
	console.log(
		CFG.permissionMode === "bypassPermissions"
			? "   perms:  ⚠️  bypassPermissions — no permission gate, no cwd containment"
			: `   perms:  ${CFG.permissionMode} · allow ${CFG.allowedTools}`,
	);
	// What holds in either mode, said where the mode is: the tools that exist for the session, and
	// the one outward-facing git act. The deny list is not on this line because it is not a limit.
	console.log(
		`   tools:  ${CFG.tools} — nothing else exists for the session` +
			`${CFG.blockPush ? " · git push blocked" : ""}`,
	);
	console.log(
		CFG.rulesFile
			? `   rules:  ${CFG.rulesFile} — appended to every task session's system prompt`
			: "   rules:  none (no ~/.claude/CLAUDE.md, or SPRINT_RULES is empty)",
	);
	const plan = resolveVerify(tasks, OPTS);
	// The row's own share of the list — with no row to run, the list as declared.
	const rehearsed: RowVerify = next
		? rowVerify(plan, next)
		: { run: plan.map((c) => c.cmd), postponed: [] };
	// A row with nothing to be verified by is a refusal, and a rehearsal has to predict it.
	if (next && !rehearsed.run.length) die(...noVerification(next.id));
	for (const [i, c] of rehearsed.run.entries()) {
		console.log(`   ${i ? "       " : "verify:"} ${c}`);
	}
	// What a `light` row leaves out is part of the answer to "how is this row verified" (§2.4).
	if (next && rehearsed.postponed.length) {
		for (const [i, c] of rehearsed.postponed.entries()) {
			console.log(`   ${i ? "       " : "later: "} ${c}`);
		}
		console.log(
			`           ${next.id} is a \`light\` row: postponed to the next row that is not, or to the` +
				` end of the run`,
		);
	}
	if (next) noteIdleLight(next, plan, OPTS);
	// Named, not run: it executes the project's own commands, and a rehearsal spends nothing.
	if (next) {
		console.log(
			BASELINE
				? `   baseline: ${
						rehearsed.postponed.length
							? `all ${plan.length} commands run`
							: plan.length === 1
								? "that command runs"
								: "those commands run"
					} once before ${next.id}, and a red one refuses the run — not run in a rehearsal`
				: "   baseline: skipped (--no-baseline)",
		);
	}
	console.log(
		CFG.activity
			? "   output: live tool line, run log as .jsonl"
			: "   output: --no-activity — quiet session, run log as .json",
	);
	// Described, not sent. The target has already been parsed and curl found — that much is
	// pre-flight — but a rehearsal that pinged a phone would be a rehearsal that spent something.
	if (NTFY) {
		console.log(
			`   notify: ${NTFY.url} — not sent (--dry-run); a real run reports here as it ends`,
		);
	}

	if (!next) {
		// A rehearsal that predicts exit 0 for a sprint whose tail is 🔒 rehearsed the wrong run.
		const human = needsHuman(tasks);
		console.log(
			human.any
				? `\n✋ Nothing the driver can run (${human.note}).`
				: "\n🎉 Nothing to do — no ⬜ sprint tasks.",
		);
		process.exit(human.any ? NEEDS_YOU : 0);
	}
	console.log(`\n▶️  would run ${next.id} — ${next.title}\n`);
	console.log(
		prompt(next, P, rehearsed.run, rehearsed.postponed)
			.split("\n")
			.map((l) => `   │ ${l}`)
			.join("\n"),
	);
	console.log("\n(dry run — nothing spawned, nothing spent)");
	process.exit(0);
}

ensureRunsDir(P);
acquireLock(P);
// Reported above, and this run is now the one that names the row in flight. `exit` is the
// backstop for every exit this process lives through (`die()`, the signal handler's deadline), so
// a marker that survives always means a death the process never saw. It closes over `P`, which
// is mutated in place when a task moves the plan, exactly as `acquireLock`'s handler does.
clearCurrent(P);
process.on("exit", () => clearCurrent(P));

// The branch shows what the *sprint* did; this shows what *this run* did. Stamped to disk as well
// as held in memory, so even a run killed outright leaves the range behind to `git log`.
const startSha = (await sh("git", ["rev-parse", "HEAD"])).stdout;
if (startSha) writeFileSync(`${P.runs}/run-${Date.now()}.start`, `${startSha}\n`);

/** Commits added since the run began — printed on every exit, including the unhappy ones. */
async function reportRunRange() {
	if (!startSha) return;
	const log = await sh("git", ["log", "--oneline", "--no-decorate", `${startSha}..HEAD`]);
	if (log.code !== 0) return;
	if (!log.stdout) {
		console.log("\n📦 This run added no commits.");
		return;
	}
	const commits = log.stdout.split("\n");
	runCommits = commits.length;
	const range = `${startSha.slice(0, 9)}..HEAD`;
	console.log(`\n📦 ${commits.length} commit${commits.length === 1 ? "" : "s"} from this run:`);
	console.log(commits.map((l) => `   ${l}`).join("\n"));
	console.log(`   git log ${range} · git diff ${range}`);
}

/**
 * Follow PROGRESS.md when the task just archived its own plan set.
 *
 * The last row of a plan set is routinely "archive this plan set", which moves the tracker the
 * driver is about to re-read. Reading it blind throws an uncaught `ENOENT` *after* the summary
 * has printed — and the row check, the cleanliness check and the verification never run at all, so
 * the one task that ships unverified is the last one. Ask git where the file went instead, follow
 * it, and take the run artifacts along.
 */
async function followTracker(): Promise<{
	ok: boolean;
	movedTo: string | null;
}> {
	if (await stat(PROGRESS).catch(() => null)) return { ok: true, movedTo: null };

	const to = await renamedInHead(PROGRESS_REPO_REL);
	if (!to) {
		console.error(
			`❌ ${PROGRESS} is gone and HEAD records no rename for it. Stopping.\n` +
				`   A task deleted the tracker, or moved it in some way git did not record as a rename.`,
		);
		return { ok: false, movedTo: null };
	}

	const fromDir = P.dir,
		fromRuns = P.runs;
	Object.assign(P, paths(`${REPO.root}/${to}`.replace(/\/PROGRESS\.md$/, "")));
	PROGRESS = P.progress;
	PROGRESS_REPO_REL = to;
	const carried = relocateRuns(fromRuns, P);
	// The old plan directory is now either empty or holds something we did not put there. Removing
	// it only when it is empty is what keeps a `.runs/` the driver recreated from outliving the plan.
	try {
		rmdirSync(fromDir);
	} catch {
		// still has content — leave it for the human
	}
	console.log(
		`   tracker: followed to ${to}` +
			`${
				carried.length
					? ` (${carried.length} run artifact${carried.length === 1 ? "" : "s"} with it)`
					: ""
			}`,
	);
	return { ok: true, movedTo: to };
}

const lastLines = (s: string, n = 25) => s.split("\n").slice(-n).join("\n");

/**
 * Every verification command, in declared order. The first non-zero exit stops the sprint, and is
 * named in the answer: which command went red decides whose change it may be (§2.4).
 * `when` is what the failure line says it followed: a task, or nothing at all (the baseline).
 */
async function runVerify(
	cmds: string[],
	when = "after the task",
): Promise<{ ok: true } | { ok: false; failed: string }> {
	for (const [i, cmd] of cmds.entries()) {
		// No terminal on stdin. A verification is unattended, and a tool handed the driver's TTY
		// may decide it is interactive: vitest picks watch mode on `stdin.isTTY` unless it detects
		// an agent, so the very `pnpm test` that had exited for the agent sat "waiting for file
		// changes" under the driver until the verification timeout — failing a task whose suite
		// was green. Closed stdin is also what the agent's own Bash tool gives it.
		//
		// The live line is up meanwhile: the command's output is held back until it fails, so a
		// suite that takes minutes would otherwise look like a driver that hangs. What `run()` has
		// to say itself goes through the line, or it lands on the row of the line's last frame.
		const live = CFG.activity ? startVerifying(cmd, i + 1, cmds.length) : null;
		const unhook = live ? onAbort(() => live.stop()) : null;
		let r: RunResult;
		try {
			r = await run("sh", ["-c", cmd], {
				timeoutSec: CFG.testTimeoutSec,
				killGraceSec: CFG.killGraceSec,
				stdin: "null",
				warn: live?.warn,
			});
		} finally {
			unhook?.();
			live?.stop();
		}
		if (r.code === 0) continue;
		const sig = killedBy(r.code);
		console.error(
			`❌ Verification${cmds.length > 1 ? ` ${i + 1} of ${cmds.length}` : ""} ` +
				`${
					r.timedOut
						? "timed out"
						: sig
							? `was killed by ${sig} (exit ${r.code})`
							: `fails (exit ${r.code})`
				} ${when}: ${cmd}. Stopping.`,
		);
		// The driver signals a verification only at its timeout or on an abort, so a kill that is
		// neither came from elsewhere on the machine — and "fails (exit 143)" sent the last one
		// hunting for a broken test in a suite that was green. It was a `pkill -f "node --test"`
		// in a parallel session, and a re-run passed. Still a stop: the tree is not verified.
		// Only the signals one process sends another: a SIGSEGV or SIGABRT is the suite crashing.
		const sent = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGKILL", "SIGTERM"].includes(sig ?? "");
		if (sent && !r.timedOut && !isAborting()) {
			console.error(
				`   The driver did not send that ${sig}: something else on this machine did (a` +
					` pattern kill such as \`pkill -f\` in another session reaches this run too).` +
					` Re-run the command by hand before suspecting the task.`,
			);
		}
		// BOTH streams, not the first non-empty one. A test runner puts the failing
		// assertions on stdout and keeps stderr for its own noise — `deno test` ends a
		// failed run with a lockfile warning and a bare `error: Test failed`, which is
		// exactly what `stderr || stdout` selected and printed, and it says nothing
		// about which test failed or why. A verification that stops the sprint and then
		// withholds the reason costs a whole re-run to diagnose.
		for (const [name, s] of [
			["stdout", r.stdout],
			["stderr", r.stderr],
		] as const) {
			if (s.trim()) console.error(`--- ${name} (last 25 lines) ---\n${lastLines(s)}`);
		}
		return { ok: false, failed: cmd };
	}
	return { ok: true };
}

/**
 * Fill in the `Commit` column of every row that has landed, in one commit at the end of the run.
 *
 * **A commit cannot contain its own hash** — writing the cell changes the tree, which changes the
 * hash — so the agent leaves the cell as `—` and the driver fills it afterwards, when the hash
 * exists and is final. The arrangement this replaces had the agent write the hash and then fold
 * the edit in with `git commit --amend`, which is the same trap wearing a hat: the amend rewrote
 * the very commit the cell had just named, so every hash a driven sprint ever recorded pointed at
 * a discarded object that only the reflog could still resolve.
 *
 * Once per run rather than once per task: one extra commit instead of one per row. Cells an
 * earlier run left empty are picked up too, so a run that died still gets its hashes recorded by
 * the next one.
 *
 * A tracker git ignores (a plan set kept in a gitignored `tmp/`) gets its cells and no commit:
 * there is nothing to commit, and the tree is as clean afterwards as before. Trying to commit it
 * anyway fails on `git add`, which used to put the file back and warn on every run, so such a
 * tracker never got a hash.
 */
async function recordCommitHashes(): Promise<string[]> {
	if (isAborting()) return [];
	const text = await readFile(PROGRESS, "utf8").catch(() => null);
	if (text === null) return [];

	const want = tracker
		.parse(text)
		.tasks.filter(
			(t) => t.kind === "sprint" && t.status === "✅" && tracker.commitCellEmpty(t.commit),
		);
	if (!want.length) return [];

	// Anything uncommitted here belongs to whatever stopped the loop; do not bundle it into a
	// bookkeeping commit, and do not leave a dirty tree behind that refuses the next run.
	const clean = await gitClean();
	if (!clean.ok) {
		console.warn(`⚠️  Tree not clean — leaving ${want.length} Commit cell(s) for the next run.`);
		return [];
	}

	// The agent is told to open its subject line with the task id, which is what makes this a
	// lookup rather than a guess. Newest wins: a re-run's commit supersedes an earlier attempt's.
	const log = await sh("git", ["log", "--format=%h%x09%s", "-n", "500"]);
	if (log.code !== 0) return [];
	const byId = new Map<string, string>();
	for (const line of log.stdout.split("\n")) {
		const [hash, subject = ""] = line.split("\t");
		const id = subject.match(/^(T\d+):/)?.[1];
		if (id && !byId.has(id)) byId.set(id, hash);
	}

	let out = text;
	const filled: string[] = [];
	for (const t of want) {
		const hash = byId.get(t.id);
		const next = hash ? tracker.setCommitCell(out, t.id, hash) : null;
		if (next === null) continue;
		out = next;
		filled.push(t.id);
	}
	if (!filled.length) return [];

	await writeFile(PROGRESS, out);
	const n = `${filled.length} commit hash${filled.length === 1 ? "" : "es"}`;
	// Exit 0 means ignored. A tracked file is never "ignored" to check-ignore, so this cannot skip
	// the commit for a tracker that has one to make.
	if ((await sh("git", ["check-ignore", "-q", "--", PROGRESS])).code === 0) {
		console.log(
			`🔖 Recorded ${n}: ${filled.join(", ")} — the tracker is gitignored, no commit`,
		);
		return filled;
	}
	const add = await sh("git", ["add", "--", PROGRESS]);
	const done =
		add.code === 0
			? await sh("git", [
					"commit",
					"-m",
					`sprint: record commit hashes (${filled.join(", ")})`,
				])
			: add;
	if (done.code !== 0) {
		// Put the file back rather than leave the next run refusing to start on our own debris.
		await writeFile(PROGRESS, text);
		await sh("git", ["reset", "--quiet", "--", PROGRESS]);
		console.warn(`⚠️  Could not record the commit hashes: ${done.stderr || done.stdout}`);
		return [];
	}
	console.log(`🔖 Recorded ${n}: ${filled.join(", ")}`);
	return filled;
}

// One iteration can occupy the task clock, the kill grace and *every* verification command, so the
// worst case follows the list the row about to run declares rather than assuming a single command.
// The whole list, for a `light` row too: what it postpones is owed, and the run has to have room
// to pay it (§2.4).
const perTaskWorstCaseSec = (verifyCount: number) =>
	CFG.taskTimeoutSec + CFG.killGraceSec + CFG.testTimeoutSec * verifyCount;

/**
 * The head commit, or null when git will not say — an unborn branch, a repo it cannot read. Null is
 * not "unchanged": it is "cannot prove it is unchanged", which is what the caller treats it as.
 */
async function headSha(): Promise<string | null> {
	const r = await sh("git", ["rev-parse", "HEAD"]);
	return r.code === 0 && r.stdout ? r.stdout : null;
}

/**
 * Was the repository left exactly as it was at `head`? HEAD back where it started and a clean tree
 * is the whole test, and it says more than it looks: PROGRESS.md is *tracked*, so an unflipped row
 * falls out of it rather than needing a check of its own, and `.runs/` is invisible to git, so the
 * driver's own log cannot be mistaken for the agent's debris.
 */
async function repoUntouchedSince(head: string | null): Promise<boolean> {
	if (head === null) return false;
	if ((await headSha()) !== head) return false;
	return (await gitClean()).ok;
}

/** 30s, 90s, 270s by default — geometric, so a blip costs seconds and a real outage stops the run. */
const apiBackoffSec = (attempt: number) => CFG.apiRetryBackoffSec * 3 ** (attempt - 1);

type Attempt = TaskResult & {
	/**
	 * Set when the row was never attempted and that is the last word on it for this run: a
	 * transient API error or a usage limit, with the attempts, the budget or the deadline run out
	 * before it cleared. Only ever set for a row nothing was done to — the repository is as the
	 * run found it — which is what keeps this out of the "come and look" endings. `remedy` is what
	 * to do about it, which differs: an outage is over when it is over, a usage window at a time.
	 */
	neverRan: { why: string; remedy: string } | null;
};

/**
 * What the stream last said about each of the subscription's usage windows, across the sessions of
 * this run. Empty until a session has run, and empty for good under `--no-activity`. See usage.ts.
 */
const usageSeen = new Map<string, UsageWindow>();

/**
 * Wait `sec`, in slices, so that the two things a human can do to a waiting run still work within
 * seconds: Ctrl-C, and the STOP file. A wait for a usage window can be hours long, and one that
 * could only be ended by killing the driver would be the "still running at 4am" failure again.
 * The STOP file is only looked at here, not consumed — the caller decides what stopping means.
 */
async function waitOut(sec: number): Promise<"waited" | "aborted" | "stop"> {
	const until = Date.now() + sec * 1000;
	while (Date.now() < until) {
		if (isAborting()) return "aborted";
		if (stopPending(P)) return "stop";
		await sleepUnlessAborting(Math.min(10, Math.max(0.05, (until - Date.now()) / 1000)));
	}
	return isAborting() ? "aborted" : "waited";
}

/**
 * One task, with the attempts a session that never started is worth.
 *
 * A session the API cut short with a 429/5xx/529 did not fail the task — it never got to attempt
 * it. There is no verdict, no cost and nothing in the tree to look at, so the honest response is to
 * wait and run it again, not to stop the sprint and report `❌ Task did not complete` for a row
 * nothing touched. That is what this loop is for, and it is the only retry the driver has.
 *
 * It is deliberately narrow, because a retry the driver gets wrong is the worst bug it could carry:
 * two attempts at the same edit is exactly the compounding SPEC §3.1 exists to prevent. So an
 * attempt is repeated ONLY when it provably changed nothing — see `repoUntouchedSince`. A session
 * that had already edited or committed before the API dropped it falls through to the ordinary
 * stop, as does a git that will not answer the question. And "done is derived" is untouched:
 * nothing here decides that a task succeeded, only that an attempt never happened.
 *
 * **How long to wait depends on what refused the session.** An overloaded server clears in
 * seconds, so that wait is a short geometric backoff. A subscription's usage window (usage.ts)
 * clears at a time the stream names, and arrives as the same 429: backing off against it is three
 * more sessions refused within two seconds each, and several rejections logged for one actual
 * limit. So a usage limit is waited out *to its reset* — and only if the run
 * deadline has room for the wait and a whole task after it. Otherwise the run ends, exit 0,
 * saying when to come back.
 *
 * The ceilings bind every attempt. Each one is a real session against a real budget, so the spend
 * and the deadline are re-checked before the next, and the wait itself is counted against the
 * deadline rather than slipped past it.
 */
async function attemptTask(t: Task, verify: RowVerify): Promise<Attempt> {
	const verifyCount = verify.run.length + verify.postponed.length;
	for (let attempt = 1; ; attempt++) {
		const head = await headSha();
		const sessionStart = Date.now();
		const r = await runTask(t, CFG, P, verify.run, verify.postponed);
		const session = (Date.now() - sessionStart) / 1000;
		spent += r.cost;
		for (const w of r.usage) usageSeen.set(w.type, w);
		console.log(
			`   ${r.verdict.outcome} · $${r.cost.toFixed(2)} (total $${spent.toFixed(2)}) · ` +
				`${hms(session)} · exit ${r.code}${attempt > 1 ? ` · attempt ${attempt}` : ""}`,
		);
		console.log(`   ${r.verdict.summary}`);

		const limit = r.usageLimit;
		if ((!r.retryableApiError && !limit) || isAborting()) return { ...r, neverRan: null };

		// Everything below decides whether there is an attempt `attempt + 1`. Each "no" names its
		// own reason, because that reason is all the ending line — and the phone — will carry.
		const resets = limit?.resetsAtMs ?? null;
		const cause = limit
			? `the ${windowName(limit.type)} usage limit was reached` +
				`${resets ? `, and resets at ${clock(resets)}` : ""}`
			: `${r.retryableApiError}`;
		const comeBack = limit
			? `re-run the sprint ${resets ? `after ${clock(resets)}` : "once the window has reset"}`
			: "re-run the sprint once the API is back";
		const giveUp = (because: string): Attempt => ({
			...r,
			neverRan: { why: `${cause} (${because})`, remedy: comeBack },
		});

		if (!(await repoUntouchedSince(head))) {
			console.error(
				limit
					? `   The ${windowName(limit.type)} usage limit cut the session off after it had ` +
							`changed the repository, so running it again is not a clean retry — leaving it for you.`
					: `   The session had already changed the repository when the API dropped it, so ` +
							`running it again is not a clean retry — leaving it for you.`,
			);
			return { ...r, neverRan: null };
		}
		if (attempt > CFG.apiRetries) {
			return giveUp(
				CFG.apiRetries === 0
					? "--api-retries 0, so no second attempt"
					: `${attempt} attempts, no retries left of ${CFG.apiRetries}`,
			);
		}
		if (limit && resets === null) {
			// Refused, and the stream did not say until when. A blind backoff is the mistake this
			// branch exists to stop making.
			return giveUp("the CLI did not say when it resets");
		}
		// To the reset, plus the same short pause any retry takes: the two clocks need not agree
		// to the second, and a session started a moment early is refused again.
		const wait =
			limit && resets !== null
				? Math.max(0, (resets - Date.now()) / 1000) + CFG.apiRetryBackoffSec
				: apiBackoffSec(attempt);
		if (spent + CFG.maxCostUsdPerTask > CFG.maxCostUsd) {
			return giveUp("no budget left for another attempt");
		}
		if (elapsed() + wait + perTaskWorstCaseSec(verifyCount) > CFG.runDeadlineSec) {
			return giveUp(
				limit
					? "the run deadline leaves no room to wait for that"
					: "no run deadline left for another attempt",
			);
		}
		console.log(
			limit
				? `⏳ Nothing was changed — the ${windowName(limit.type)} usage limit refused ${t.id} ` +
						`before it was attempted. Waiting until ${clock(
							Date.now() + wait * 1000,
						)} (attempt ${attempt + 1} of ${CFG.apiRetries + 1}). Ctrl-C or the STOP file ends the wait.`
				: `🔁 Nothing was changed — the API cut the session off before ${t.id} was attempted. ` +
						`Retrying in ${wait}s (attempt ${attempt + 1} of ${CFG.apiRetries + 1}).`,
		);
		const waited = await waitOut(wait);
		if (waited === "aborted") return { ...r, neverRan: null };
		if (waited === "stop") {
			stopRequested(P); // consumed here: the row never ran, and the run ends on it
			return {
				...r,
				neverRan: {
					why: `${cause} (stopped by the STOP file during the wait)`,
					remedy: comeBack,
				},
			};
		}
	}
}

/** The baseline has had its turn this run — whether it ran, was skipped, or was not wanted. */
let baselined = false;

/**
 * What this run owes its `light` rows (SPEC §2.4): each one that verified, with the `Verify-slow:`
 * commands it was verified without and that have not passed over its commit since.
 *
 * `light` is the plan's prediction that a row changes nothing those commands cover, made before the
 * commit existed. Keeping the debt is what turns that prediction back into something derived: the
 * commands still run over the row's commit — after the next row whose own list holds them, or in
 * `payOwed` — so a run never calls a sprint complete over a tree the whole list has not passed.
 */
const owed: { id: string; cmds: string[] }[] = [];
/** HEAD as the last verified row left it, while anything is owed: the only tree to pay on. */
let owedAt: string | null = null;

/** `cmds` have now run over every owed row's commit and given their answer, so are owed no longer. */
function answered(cmds: string[]): void {
	for (const o of owed) o.cmds = o.cmds.filter((c) => !cmds.includes(c));
	for (let i = owed.length - 1; i >= 0; i--) if (!owed[i].cmds.length) owed.splice(i, 1);
}

/** A row has cleared its checks: what it ran is answered for the rows before it, and it may owe. */
async function settleOwed(id: string, verify: RowVerify): Promise<void> {
	answered(verify.run);
	if (verify.postponed.length) owed.push({ id, cmds: [...verify.postponed] });
	owedAt = owed.length ? await headSha() : null;
}

/**
 * Pay what is still owed once the loop has ended, whatever ended it.
 *
 * Only on the tree the owed rows were verified on — HEAD where the last of them left it, nothing
 * uncommitted. That is derived rather than read off the ending, because the endings do not divide
 * that way: a row that returned `blocked` without touching anything leaves exactly that tree, and
 * a row that failed after committing does not. On any other tree a red command would be testing
 * someone else's debris, so nothing runs, the rows are named, and the next run's baseline — always
 * the whole list — is what pays.
 *
 * A red command here needs a human whatever the loop had concluded: "every sprint row is done" is
 * not true of rows the list has just failed. So the loop calls this before it says so, and again
 * on its way out for every other ending. The debt is cleared whatever the answer — paid, or said —
 * which is what makes the second call a no-op after the first.
 */
async function payOwed(): Promise<"nothing" | "paid" | "unpaid" | "red"> {
	if (!owed.length) return "nothing";
	const ids = owed.map((o) => o.id);
	const cmds = [...new Set(owed.flatMap((o) => o.cmds))];
	const one = ids.length === 1;
	const named = cmds.map((c) => `\`${c}\``).join(", ");
	owed.length = 0;

	if (isAborting() || (await headSha()) !== owedAt || !(await gitClean()).ok) {
		console.warn(
			`⚠️  ${ids.join(", ")} ${one ? "was" : "were"} verified without ${named} (\`light\`), and ` +
				`the run ended before ${cmds.length === 1 ? "that" : "those"} passed over ` +
				`${one ? "it" : "them"}. The next run's baseline runs the whole list.`,
		);
		return "unpaid";
	}

	console.log(
		`\n🧪 Postponed — ${cmds.length === 1 ? cmds[0] : `${cmds.length} commands`}, left out for ` +
			`${ids.join(", ")}`,
	);
	const t0 = Date.now();
	const checked = await runVerify(
		cmds,
		`for the \`light\` row${one ? "" : "s"} ${ids.join(", ")}`,
	);
	if (isAborting()) return "unpaid";
	if (checked.ok) {
		console.log(`   green · ${hms((Date.now() - t0) / 1000)}`);
		return "paid";
	}
	console.error(
		`   Every commit since that command last passed belongs to ${ids.join(", ")}: ` +
			`${one ? "it was" : "they were"} verified without it.`,
	);
	const failed = `the postponed verification failed — ${ids.join(", ")} ${
		one ? "was" : "were"
	} verified without it`;
	// Beside whatever already needed a human, in place of an ending that said nothing did.
	ending = exitCode === NEEDS_YOU && ending ? `${ending} · ${failed}` : failed;
	exitCode = NEEDS_YOU;
	handedOver = false;
	return "red";
}

try {
	for (let n = 1; n <= CFG.maxTasks; n++) {
		if (isAborting()) break;
		if (stopRequested(P)) {
			ending = "stopped by the STOP file";
			break;
		}

		const before = await gitClean();
		if (!before.ok) {
			die(`🛑 Working tree not clean before starting — fix by hand.\n${before.why}`);
		}

		const tasks = loadTasks();
		const stale = tasks.find((t) => t.status === "🚧");
		if (stale) {
			console.error(
				`🛑 ${stale.id} left at 🚧 by an earlier run. Resume or reset it by hand.`,
			);
			ending = `${stale.id} was left at 🚧 by an earlier run`;
			exitCode = NEEDS_YOU;
			break;
		}
		const next = tracker.selectNext(tasks);

		if (!next) {
			// Nothing is called finished over a debt (§2.4): what the `light` rows left out is run
			// first, and a red answer is the ending — not a footnote under "no tasks left".
			if ((await payOwed()) === "red" || isAborting()) break;
			const human = needsHuman(tasks);
			const backlog = tasks.filter((t) => t.kind === "backlog" && t.status === "⬜").length;
			console.log(
				`${human.any ? "✋" : "🎉"} ${
					human.gated.length ? "Nothing runnable left" : "No ⬜ sprint tasks left"
				}` +
					`${human.any ? ` (${human.note})` : ""}` +
					`${
						backlog
							? ` · ${backlog} ⬜ in the backlog, promote them to the sprint table to run them`
							: ""
					}.`,
			);
			// "Complete" and "nothing runnable, three rows are waiting on you" must not look the
			// same to whatever is watching the run (§3.3) — and nor must "your turn on the 🔒 rows"
			// and "a ⏸ row escaped the plan", which is what `handedOver` keeps apart on the phone.
			ending = human.any
				? `nothing runnable left — ${human.note}`
				: "every sprint row is done";
			if (human.any) {
				exitCode = NEEDS_YOU;
				handedOver = human.blocked.length === 0;
			}
			break;
		}

		// The row about to run may sit in a *later* sprint section, which declares its own branch
		// and its own run-level ceilings (§1.2). Neither can be adopted mid-run: the branch is
		// already checked out, and the ceilings already bound counters that have been counting. So
		// a run belongs to one section, and crossing out of it ends the run — cleanly, because
		// re-running is exactly what starts the next sprint, under its own settings.
		const here = sectionOf(tasks);
		const moved = Object.keys(RUN_SECTION).filter((k) => RUN_SECTION[k] !== here[k]);
		if (moved.length) {
			console.log(
				`🏁 ${next.id} is in a later sprint section of ${PROGRESS}, which declares its own` +
					` settings:`,
			);
			for (const k of moved) console.log(`      ${k}: ${RUN_SECTION[k]} → ${here[k]}`);
			console.log(
				`   Stopping at the sprint boundary — re-run to start that sprint on them` +
					`${
						moved.includes("branch")
							? ", from a default branch so the driver can switch"
							: ""
					}.`,
			);
			ending = `${next.id} starts a later sprint section — re-run to drive it`;
			break;
		}

		// Re-resolved per task, from the section this row sits in: `Verify:` accumulates to it and
		// the per-task half of `Options:` is scoped to it, so both follow the row rather than the
		// invocation.
		const opts = optionsFor(tasks);
		applyTaskOptions(opts, false);
		// The whole list, and this row's share of it: a `light` row postpones the slow commands
		// (§2.4). The baseline and the deadline go by the first, the session and the check after
		// it by the second.
		const plan = resolveVerify(tasks, opts);
		const verify = rowVerify(plan, next);
		if (!verify.run.length) {
			// Before anything ran this is a refusal like any other. Mid-run it can only be a later
			// section that swapped an `Options: --test-cmd` away and declared no `Verify:` — a
			// plan defect found with tasks already landed, so a stop, not a "refused to start".
			if (!ran) die(...noVerification(next.id));
			for (const l of noVerification(next.id)) console.error(l);
			ending = `${next.id} has no verification command — nothing to check it by`;
			exitCode = NEEDS_YOU;
			break;
		}

		// The baseline (SPEC §2): the same commands that will judge every task, run once before
		// the first one. A sprint started on a red suite blames its first task for a failure that
		// predates it — and the task finds that out the slow way, by stashing its work and
		// re-running the suite an hour in. Placed after every cheaper reason not to start, and
		// before the deadline and budget checks so the time it takes is counted by them.
		// Always the whole list: a first row that happens to be `light` must not leave the slow
		// commands unproven for the rows behind it.
		if (!baselined) {
			baselined = true;
			if (BASELINE) {
				const all = plan.map((c) => c.cmd);
				console.log(
					`🧪 Baseline — ${all.length === 1 ? all[0] : `${all.length} commands`}` +
						`, before ${next.id}`,
				);
				const t0 = Date.now();
				const green = (await runVerify(all, "before any task ran")).ok;
				if (isAborting()) break;
				if (!green) {
					die(
						`🛑 The verification baseline is red, so nothing was started.`,
						`   Fix the failure above (or the \`Verify:\` line, if it names the wrong command), and`,
						`   re-run. For a plan whose first row is what makes these commands pass at all,`,
						`   declare --no-baseline on its \`Options:\` line.`,
					);
				}
				console.log(`   green · ${hms((Date.now() - t0) / 1000)}`);
			}
		}

		// The usage window (SPEC §4). A row started when the five-hour window is nearly used is a
		// row cut off mid-edit: a dirty tree, exit 2, and a human clearing up at the far end of
		// it. The CLI says when the window is nearly used, so the row is not started — the run
		// waits for the reset if the deadline has room for that and a whole task after it, and
		// otherwise ends here, healthy, saying when to come back. Nothing is known before the
		// first session of a run, and nothing at all under `--no-activity`: then this is skipped,
		// not guessed.
		const nearly = nearlySpent(usageSeen.values(), Date.now());
		if (nearly) {
			const name = windowName(nearly.type);
			const used =
				nearly.utilization === null ? "" : ` (${Math.round(nearly.utilization * 100)}%)`;
			const wait = (nearly.resetsAtMs - Date.now()) / 1000 + CFG.apiRetryBackoffSec;
			if (elapsed() + wait + perTaskWorstCaseSec(plan.length) > CFG.runDeadlineSec) {
				console.log(
					`⏳ The ${name} usage window is nearly used${used} and resets at ` +
						`${clock(nearly.resetsAtMs)}, which the run deadline leaves no room to wait ` +
						`for. Stopping before ${next.id} rather than starting a row that would be cut ` +
						`off — re-run the sprint after ${clock(nearly.resetsAtMs)}.`,
				);
				ending = `the ${name} usage window is nearly used — re-run after ${clock(
					nearly.resetsAtMs,
				)}`;
				break;
			}
			console.log(
				`⏳ The ${name} usage window is nearly used${used}. Waiting until ` +
					`${clock(Date.now() + wait * 1000)} before ${next.id} rather than starting a row ` +
					`that would be cut off. Ctrl-C or the STOP file ends the wait.`,
			);
			const waited = await waitOut(wait);
			if (waited === "aborted") break;
			// What was seen is history now, whichever way the wait ended.
			usageSeen.delete(nearly.type);
			// Hours may have passed, and PROGRESS.md and the tree are things a person can touch
			// in hours. So nothing decided above is carried across the wait: this iteration is
			// handed back unspent and every check runs again — the STOP file first, which is how
			// a stop asked for during the wait is honoured.
			n--;
			continue;
		}

		if (elapsed() + perTaskWorstCaseSec(plan.length) > CFG.runDeadlineSec) {
			console.log(
				"⏰ Not enough time left in the run budget to start another task — stopping.",
			);
			ending = `out of run deadline (${CFG.runDeadlineSec}s) with ${next.id} still to go`;
			break;
		}
		if (spent + CFG.maxCostUsdPerTask > CFG.maxCostUsd) {
			console.log(
				`💸 Budget reached — $${spent.toFixed(2)} spent, a task may cost up to ` +
					`$${CFG.maxCostUsdPerTask.toFixed(2)} of the $${CFG.maxCostUsd.toFixed(
						2,
					)} ceiling. Stopping.`,
			);
			ending = `budget reached — $${spent.toFixed(2)} of $${CFG.maxCostUsd.toFixed(2)}`;
			break;
		}

		console.log(`\n▶️  ${next.id} — ${next.title}`);
		if (verify.postponed.length) {
			console.log(
				`   light · verified without ${verify.postponed.map((c) => `\`${c}\``).join(", ")}` +
					` — postponed, not skipped`,
			);
		}
		noteIdleLight(next, plan, opts);
		ran = true;
		// The row's own clock: every attempt at it, the backoff between them, and — if it gets
		// that far — the checks that decide whether it is done. That is what the row cost the run.
		const rowStart = Date.now();
		// Held across the whole row (every attempt, then the checks), because a death in the
		// verification is as much this row's as a death in the session.
		markCurrent(P, next.id);
		const attempted = await attemptTask(next, verify);
		// Recorded before the row's fate is known and corrected below if it verifies. Every path
		// out of here in between is a `break`, so at most one row per run is left holding this
		// first figure — and a row that burned an hour and landed nothing still says so.
		const timing = {
			id: next.id,
			sec: (Date.now() - rowStart) / 1000,
			verified: false,
		};
		timings.push(timing);
		const { code, verdict, timedOut } = attempted;
		if (verdict.task_id && verdict.task_id !== next.id) {
			console.warn(
				`⚠️  Verdict is for ${verdict.task_id}, not ${next.id} — check the run log.`,
			);
		}
		if (isAborting()) break;

		// Neither a failure nor a ✅: the API never let the row start, and the repository is as
		// this run found it. That is a ceiling being reached rather than something to come and
		// look at — exit 0, and re-running the sprint is the whole remedy (§3.1, §3.3).
		if (attempted.neverRan) {
			console.error(`🚫 ${next.id} never ran — ${attempted.neverRan.why}.`);
			console.error(
				`   Nothing was committed and nothing was left behind, so there is nothing to ` +
					`repair: ${attempted.neverRan.remedy}.`,
			);
			ending = `${next.id} never ran — ${attempted.neverRan.why}`;
			break;
		}

		// For every ending below in which the row is not verified: the session is still on disk,
		// and reopening it is the cheapest way to find out why — or to answer it and let it carry
		// on with everything it had already worked out. Said once, beside the reason.
		const sessionHint = () => {
			if (!attempted.sessionId) return;
			console.error(
				`   That session is resumable: claude --resume ${attempted.sessionId}` +
					`   (from this directory — to read it, answer it, or let it finish)`,
			);
		};

		if (verdict.outcome === "blocked") {
			console.log(`⏸️  Needs a decision: ${verdict.blocker ?? "(unspecified)"}`);
			sessionHint();
			ending = `${next.id} is blocked: ${verdict.blocker ?? "(unspecified)"}`;
			exitCode = NEEDS_YOU;
			unverified = next.id;
			break;
		}
		// A `done` read from the stream after the deadline kill is still the agent's verdict, and
		// the exit code beside it is the kill's, not the session's: it goes through the same checks
		// as any other and the loop stops *after* them (§3.1) — so the stop line can say whether
		// the work verified instead of leaving that to whoever reads the run log.
		if (verdict.outcome !== "done" || (code !== 0 && !timedOut)) {
			console.error("❌ Task did not complete. Stopping so you can look.");
			ending = `${next.id} did not complete — ${verdict.outcome}, exit ${code}`;
			// A usage limit that landed mid-row is the one "did not complete" with nothing wrong
			// in it: the work so far is in the tree and the session can pick it up again once the
			// window has reset. Say when that is, because the session id alone does not.
			const cut = attempted.usageLimit;
			if (cut) {
				const until = cut.resetsAtMs ? `, which resets at ${clock(cut.resetsAtMs)}` : "";
				console.error(
					`   It was cut off by the ${windowName(cut.type)} usage limit${until}. What it ` +
						`had done is still in the tree.`,
				);
				ending = `${next.id} was cut off by the ${windowName(cut.type)} usage limit${until}`;
			}
			sessionHint();
			exitCode = NEEDS_YOU;
			unverified = next.id;
			break;
		}

		// Trust, but verify: the tracker and the tree are the source of truth. The tracker first,
		// because the task may have moved it — and every check below reads it.
		const { ok, movedTo } = await followTracker();
		if (!ok) {
			ending = `${next.id} left no tracker behind — see the terminal`;
			exitCode = NEEDS_YOU;
			break;
		}
		const after = loadTasks().find((t) => t.id === next.id);
		if (after?.status !== "✅") {
			console.error(
				`❌ ${next.id} claims done but ${PROGRESS} says ${after?.status}. Stopping.`,
			);
			sessionHint();
			ending = `${next.id} claims done but the tracker says ${after?.status}`;
			exitCode = NEEDS_YOU;
			break;
		}
		const clean = await gitClean();
		if (!clean.ok) {
			console.error(`❌ Tree not clean after the task. Stopping.\n${clean.why}`);
			sessionHint();
			ending = `${next.id} left the tree dirty`;
			exitCode = NEEDS_YOU;
			break;
		}
		const checked = await runVerify(verify.run);
		if (!checked.ok) {
			// The command that went red may never have run over the `light` rows before this one
			// (§2.4) — in which case the failure is as likely theirs, and the row that happened to
			// be next must not take the blame alone.
			const also = owed.filter((o) => o.cmds.includes(checked.failed)).map((o) => o.id);
			if (also.length) {
				console.error(
					`   ${also.join(", ")} ${also.length === 1 ? "was" : "were"} verified without that ` +
						`command (\`light\`), so the failure may be ${
							also.length === 1 ? "its" : "theirs"
						} rather than ${next.id}'s.`,
				);
			}
			// It has run over them now, and this is its answer: nothing further to say on the way out.
			answered([checked.failed]);
			sessionHint();
			ending =
				`verification failed after ${next.id}` +
				(also.length ? ` — or in ${also.join(", ")}, verified without that command` : "");
			exitCode = NEEDS_YOU;
			break;
		}
		// The row has cleared every check, which is the point the loop is free to move on — so
		// this is where its clock stops. The figure covers the whole row: the session, any retry
		// and its backoff, the tracker and tree checks, and every Verify: command. That is the
		// quantity the deadline budgets for the next row, measured rather than assumed.
		timing.sec = (Date.now() - rowStart) / 1000;
		timing.verified = true;
		clearCurrent(P);
		console.log(`   ✅ ${next.id} verified · ${hms(timing.sec)}`);
		// What just passed has now passed over every row before this one too, and what this row
		// left out is owed from here (§2.4).
		await settleOwed(next.id, verify);
		// Everything agrees the task is done — and the session still had to be killed at the
		// deadline, which §3.1 makes a come-look condition regardless. Stop here, after the checks,
		// so the message can say "verified" rather than "go and verify".
		if (timedOut) {
			console.error(
				`⏱️  ${next.id} hit the ${CFG.taskTimeoutSec}s task timeout and was killed, though its ` +
					`verdict, its ✅ row, a clean tree and every Verify: command agree it is done. A ` +
					`killed session is still a come-look condition (SPEC §3.1) — stopping.`,
			);
			ending = `${next.id} verified done, but its session had to be killed at the task timeout`;
			exitCode = NEEDS_YOU;
			break;
		}

		// A verified archive task is the end of the road for this plan directory: the lock, the
		// artifacts and the tracker have all moved, and driving on from a path that no longer names
		// the plan is exactly the kind of guess this driver does not make.
		if (movedTo) {
			const left = loadTasks().filter((t) => t.kind === "sprint" && t.status === "⬜").length;
			console.log(
				`📦 ${next.id} archived the plan set — the tracker now lives at ${movedTo}.`,
			);
			ending = `${next.id} archived the plan set to ${movedTo}`;
			if (left) {
				console.error(
					`❌ ${left} ⬜ row${left === 1 ? "" : "s"} left behind. Re-run against the new path ` +
						`if that was intended.`,
				);
				ending = `${next.id} archived the plan set with ${left} ⬜ row(s) left behind`;
				exitCode = NEEDS_YOU;
			}
			break;
		}

		// The last statement of a completed iteration, so this is only ever the loop's own bound
		// being reached — every other way out of here has already said what it was.
		if (n === CFG.maxTasks) ending = `--max-tasks ${CFG.maxTasks} reached`;
	}
	// Every other way out of the loop comes through here, before anything is reported: a ceiling,
	// the STOP file or a row that never ran still leaves rows this run landed, and what the
	// `light` ones postponed is owed over them all the same (§2.4).
	await payOwed();
} finally {
	killChild("SIGKILL");
	// Bookkeeping first, lock second: the hashes are a commit, and the lock is what stops a second
	// driver from racing us for the tree while we make it.
	const recorded = await recordCommitHashes();
	if (unverified && recorded.includes(unverified)) {
		console.warn(
			`⚠️  ${unverified}'s row is ✅ and its commit is now recorded — but the driver did NOT ` +
				`verify it: the session did not complete. Run the Verify: list by hand before resuming.`,
		);
		ending += ` — its ✅ row and commit are recorded, unverified`;
	}
	clearCurrent(P);
	releaseLock(P);
	await reportRunRange();
	if (timings.length) {
		const each = timings.map(
			(t) => `${t.id} ${hms(t.sec)}${t.verified ? "" : " (not verified)"}`,
		);
		console.log(`⏱️  ${each.join(" · ")}`);
	}
	console.log(`⏱️  ${hms(elapsed())} · $${spent.toFixed(2)} across this run.`);
	// Last, so it carries everything the lines above just derived — the commit count included.
	// The hooks armed at startup only fire for an exit that never reaches this.
	announce("end", ending);
}

process.exit(isAborting() ? 130 : exitCode);

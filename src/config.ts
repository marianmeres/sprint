/**
 * The driver's settings and their defaults. Anything not exposed as a flag stays editable here.
 *
 * The confinement fields deserve a note, because the obvious reading of them has been wrong twice
 * (SPEC §5 has the whole account):
 *
 * - `allowedTools` is not a ceiling. `--allowedTools` only ADDS to whatever settings.json grants,
 *   and it means anything at all only in the gated mode — under `--bypass`, which is how nearly
 *   every sprint is run, there is no gate for it to widen.
 * - `disallowedTools` is a tripwire, not a wall. Deny rules apply in every mode, but a rule matches
 *   the command as written: `Bash(git push*)` stops `git push` and lets `git -C . push` through.
 * - `tools` and `blockPush` are the two that hold however a command is spelled, in both modes.
 */

export type Cfg = {
	/** The built-in tools a task session has at all (`--tools`). Everything else does not exist. */
	tools: string;
	allowedTools: string;
	settingSources: string;
	/**
	 * A file of standing instructions appended to every task session's system prompt, or `""` for
	 * none. Resolved by the driver at startup (`SPRINT_RULES`, else `~/.claude/CLAUDE.md`).
	 */
	rulesFile: string;
	disallowedTools: string;
	/** Make every `git push` to a network remote fail in the session's process tree. */
	blockPush: boolean;
	maxTasks: number;
	maxCostUsd: number;
	maxCostUsdPerTask: number;
	maxTurns: number;
	taskTimeoutSec: number;
	killGraceSec: number;
	/**
	 * Attempts *after* the first at a task whose session a transient API error cut short before it
	 * touched anything. 0 waits for nothing, which is what the driver did before.
	 */
	apiRetries: number;
	/** The first of those waits; each further attempt waits three times the last. */
	apiRetryBackoffSec: number;
	runDeadlineSec: number;
	testTimeoutSec: number;
	protectedBranches: string[];
	autoBranch: boolean;
	permissionMode: string;
	model: string;
	effort: string;
	/** The context window a task session compacts at, as `claude --autocompact` takes it. */
	autoCompact: string;
	activity: boolean;
};

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export function defaults(): Cfg {
	return {
		// The whole tool surface, by name. A deny list has to know what to deny, and the CLI keeps
		// adding: by 2.1.316 a bypass session was also handed Workflow (subagents by another
		// name, spending outside --max-turns — the reason `Agent` is denied below), CronCreate,
		// RemoteTrigger, PushNotification, SendMessage, EnterWorktree and WebFetch, with nothing
		// but the prompt in the way. Named here, a tool exists; left out, it does not, in either
		// permission mode and whatever the next release ships. A name the CLI does not know is
		// ignored, not an error.
		//
		// Beyond the six a task works with: Monitor and TaskStop are how an agent waits on and
		// ends a background job it started (a dev server, a long suite), and Skill lets a task
		// load a project's or the CLI's own instructions for the work in hand. `--json-schema`
		// adds the verdict tool by itself. The web stays out: untrusted text into an agent that
		// commits, and the prompt already says to return `blocked` instead.
		tools: [
			"Bash",
			"Read",
			"Edit",
			"Write",
			"Glob",
			"Grep",
			"Monitor",
			"TaskStop",
			"Skill",
		].join(","),
		allowedTools: [
			"Read",
			"Edit",
			"Write",
			"Glob",
			"Grep",
			"Bash(deno *)",
			// With `--setting-sources project` a repo without its own .claude/settings.json grants
			// nothing else — a Node package's task could not install, test or lint. No new class
			// of risk: any interpreter on this list already runs arbitrary code with network
			// access (SPEC §5).
			"Bash(node *)",
			"Bash(pnpm *)",
			"Bash(git *)",
			"Bash(rg *)",
		].join(","),
		// Drops the user and local settings layers: a long-lived personal allow list, hooks,
		// plugins. Under `--bypass` the allow list is moot, and what this flag then mostly does is
		// keep ambient configuration out of a run whose value is that every task ran under the
		// same rules. It also drops `~/.claude/CLAUDE.md` (checked on 2.1.316: a session started
		// with it sees none of that file) — so `rulesFile` hands the instructions back by
		// themselves. Without that, a rule written for every session never reaches the
		// unattended ones, which are the ones that need it most.
		settingSources: "project",
		rulesFile: "", // resolved in cli.ts — a default cannot know $HOME
		// A tripwire: it catches the plain spelling of a command and turns the attempt into a
		// `permission_denials` warning the driver prints. It does not catch `git -C dir push`,
		// and agents write git that way constantly — what stops a push is `blockPush`, and what
		// keeps a tool away is its absence from `tools` above.
		disallowedTools: [
			"Agent", // subagents spend outside --max-turns
			"Task", // legacy name for the same tool, still honoured by the permission layer
			"WebSearch", // unbounded spend, and untrusted text into an agent that commits
			// Several sprints and interactive sessions can share one machine, and a pattern kill
			// reaches all of them: one task's `pkill -f "node --test"` takes out another repo's
			// verification mid-run. An agent stops what it started by the PID it captured, and
			// the prompt says so.
			"Bash(pkill*)",
			"Bash(pkill:*)",
			"Bash(killall*)",
			"Bash(killall:*)",
			// both the old glob and the newer colon form, since deny always wins
			"Bash(git push*)",
			"Bash(git push:*)",
			"Bash(git reset*)",
			"Bash(git reset:*)",
			"Bash(git clean*)",
			"Bash(git clean:*)",
			"Bash(git remote*)",
			"Bash(git remote:*)",
			"Bash(git rebase*)",
			"Bash(git rebase:*)",
			"Bash(git filter-branch*)",
			"Bash(git filter-branch:*)",
		].join(","),
		// The one outward-facing git act, stopped where a spelling cannot get around it: in the
		// environment the whole session tree inherits. See `pushBlockEnv` in git.ts.
		blockPush: true,
		// A ceiling is there to stop a runaway, not to budget the work, so each per-task one
		// below is meant to sit clear of the longest legitimate task and not near the typical
		// one. A ceiling that sits inside the work gets raised by every plan's `Options:` line,
		// and a false kill is not a saving: the session is paid for in full, lands nothing, and
		// ends the run. Re-derive them from run logs (SPEC §2.3) when the work changes shape.
		maxTasks: 20, // hard stop even if more ⬜ remain
		// Whole-sprint ceiling; a task is not started unless a whole task budget still fits.
		// Sized, with the run deadline, for `maxTasks` tasks well above the ordinary one, so
		// the three run-level defaults describe the same run.
		maxCostUsd: 450,
		maxCostUsdPerTask: 50, // server-enforced via --max-budget-usd
		// A backstop, not a loop detector: what reaches a low one is a long task still making
		// distinct calls. The clock and the budget bound a loop too; this only has to sit
		// above legitimate work.
		maxTurns: 400,
		taskTimeoutSec: 5400, // per task wall clock
		killGraceSec: 60, // SIGINT → SIGKILL grace
		// A 529 is the server itself saying "temporary". Three retries at 30s, 90s and 270s ride
		// out the usual overload episode; anything outlasting seven and a half minutes of waiting
		// is not a blip, and the run ends for a human to re-run like any other ceiling. Only ever
		// applied to a session that provably changed nothing — `attemptTask` in cli.ts owns that.
		apiRetries: 3,
		apiRetryBackoffSec: 30,
		runDeadlineSec: 12 * 3600, // whole-loop wall clock — see `maxCostUsd`
		testTimeoutSec: 600, // the verification step can hang too
		protectedBranches: ["master", "main", "trunk"],
		autoBranch: true, // switch to (or create) the branch PROGRESS.md declares; --no-branch opts out
		// `acceptEdits` gates every Bash call against the allow list above, and refuses ordinary
		// shell with it: a loop, a pipeline into `sed`, a `cd … &&`. A task limps through that
		// collecting denials, which is why `--bypass` is how sprints usually end up being run.
		// `--bypass` removes that gate and the working-directory containment with it. What it
		// leaves is `tools`, `blockPush`, Claude Code's own refusal to write under `.claude/`
		// and `.git/`, and the deny list for what it is worth. It stays a flag typed per run,
		// never a plan's to declare.
		permissionMode: "acceptEdits",
		// Pinned, not inherited. An empty value omits `--model` and lets the child session take
		// whatever the ambient Claude Code config selects — and that is per-directory state in
		// `~/.claude.json`, so the same sprint silently runs on a different model depending on which
		// repo it is pointed at. A driver whose output is only trustworthy because every task ran
		// under the same rules cannot have its most consequential setting decided by a file nobody
		// looked at. Override per run with `--model`, or per plan on its `Options:` line; change
		// the default here.
		model: "claude-opus-5-6",
		// Pinned for the same reason as the model, and set high on purpose. An empty value
		// inherits the ambient config, so the same sprint would think harder or less hard
		// depending on which repo it was started from. A task session gets one shot, cannot ask
		// a question, and is judged by whether the tree still verifies — the cheap failure mode
		// is not an expensive task, it is a plausible-looking wrong one that costs the same and
		// has to be reverted. Drop it per run with `--effort` where the work is mechanical.
		effort: "xhigh",
		// Pinned for the same reason again, and this is the one that moves by itself. Up to Claude
		// Code 2.1.116 the model pinned then ran on a 200k window and compacted at about 168k.
		// From 2.1.312 that same model id gets a 1M window and, by the CLI's own docs, compacts
		// near 967k, which a task session never reaches: the context a task carries grows instead,
		// and since every turn re-reads the whole context, so does the cost of a turn. Nothing
		// in the driver had changed. The CLI compacts about 30k below the window it is given
		// (seen in `-p` at 100k and at 200k), so 400k compacts near 370k: that leaves the
		// ordinary task alone and bounds the longest ones, where a turn costs a multiple of
		// the usual. Raise it for less compaction, lower it for cheaper turns; either way it is
		// a decision made here.
		autoCompact: "400k",
		// On by default: a loop that prints nothing for twenty minutes reads as hung, and the
		// stream-json session it needs also leaves a fuller run log. `--no-activity` opts back out
		// to the quiet one-blob form — see src/activity.ts.
		activity: true,
	};
}

/**
 * Git state, and the one piece of git *policy* the driver owns: which branch a sprint lands on.
 *
 * The agent commits directly to whatever is checked out, so which branch that is cannot be left to
 * chance. PROGRESS.md already declares it (SPEC §1.2), so the driver reads it and puts you there —
 * creating it if needed — before anything is spent.
 *
 * The unit is the *sprint*, not the run. The loop is deliberately re-entrant: it stops at
 * --max-tasks, at a ceiling, on a blocked task, and you re-run it against the same plan. A branch
 * per invocation would scatter one reviewable change across a stack of them, so ensuring the
 * declared branch is idempotent — already on it and nothing happens.
 *
 * The point is less the saved `git switch` than the hole it closes. Refusing to run on a default
 * branch only ever rejected master/main/trunk; every *other* branch was accepted silently,
 * including whatever unrelated feature branch happened to be checked out — and a whole sprint
 * would land on it unattended. Knowing the intended name turns that into a refusal too.
 *
 * Switching is therefore only ever done *from* a default branch, *onto* the declared one, with a
 * clean tree. Sitting on some third branch is ambiguous — is the sprint meant to be based on that
 * work? — and is a hard stop rather than a guess.
 */

import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import process from "node:process";
import { sh } from "./proc.ts";
import { declaredBranch, type Task } from "./tracker.ts";
import { die } from "./util.ts";

export type RepoState = { branch: string; remoteDefault: string; root: string };

export type BranchPolicy = {
	/** Path to PROGRESS.md, for messages and for the post-switch existence check. */
	progress: string;
	protectedBranches: string[];
	autoBranch: boolean;
	dryRun: boolean;
};

/** The scheme a blocked push is rewritten to. git reports it by name, and the name is the message. */
export const PUSH_BLOCK_SCHEME = "push-blocked-by-sprint";

/**
 * The environment that makes `git push` to a network remote fail — however it is spelled.
 *
 * "Do not push" is in the prompt, and `Bash(git push*)` is on the deny list, and neither is a
 * limit: the deny rule matches the command as written, so `git -C . push` walks past it (checked
 * on Claude Code 2.1.316, and the CLI's own docs say as much), and a release script that pushes
 * never contains the words at all. The one place a spelling cannot get around is git's own
 * configuration. `url.<base>.pushInsteadOf` rewrites any push URL that starts with a given prefix,
 * and `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` supply configuration through
 * the environment, which the whole session tree inherits: every Bash call, every script, every
 * `git -C`. So every network prefix is rewritten to a scheme git has no transport for, and a push
 * dies with `remote helper 'push-blocked-by-sprint'` before it reaches the network. Fetch, clone
 * and submodule updates are untouched — only the push URL is rewritten — and so is a push to a
 * local path, which a repository's own tests may legitimately do.
 *
 * Entries are appended after any the caller's environment already carries rather than replacing
 * them. Returns only the variables to add; the caller merges them over its own environment.
 *
 * Not covered: an scp-style remote under a user other than `git` (`deploy@host:repo.git`). There
 * is no prefix that names those without naming every path with an `@` in it.
 */
export function pushBlockEnv(existing: Record<string, string | undefined>): Record<string, string> {
	const n = Number.parseInt(existing.GIT_CONFIG_COUNT ?? "", 10);
	const base = Number.isFinite(n) && n > 0 ? n : 0;
	const prefixes = ["https://", "http://", "ssh://", "git://", "git@"];
	const env: Record<string, string> = { GIT_CONFIG_COUNT: `${base + prefixes.length}` };
	prefixes.forEach((prefix, i) => {
		env[`GIT_CONFIG_KEY_${base + i}`] = `url.${PUSH_BLOCK_SCHEME}://.pushInsteadOf`;
		env[`GIT_CONFIG_VALUE_${base + i}`] = prefix;
	});
	return env;
}

/** Clean means git said so — an erroring git is "unknown", never "clean". */
export async function gitClean(): Promise<{ ok: boolean; why: string }> {
	const r = await sh("git", ["status", "--porcelain"]);
	if (r.code !== 0) {
		return { ok: false, why: `git status failed (exit ${r.code}): ${r.stderr || r.stdout}` };
	}
	if (r.stdout !== "") return { ok: false, why: `uncommitted changes:\n${r.stdout}` };
	return { ok: true, why: "" };
}

export async function assertRepoState(planDir: string): Promise<RepoState> {
	const top = await sh("git", ["rev-parse", "--show-toplevel"]);
	if (top.code !== 0) die(`🛑 Not inside a git repository (cwd ${process.cwd()}).`);

	// Everything the driver commits and verifies happens in the *current* repo, so a plan dir
	// pointing anywhere else is a wrong-cwd mistake — easy to make once this is on your PATH.
	const repoRoot = realpathSync(top.stdout);
	const resolved = realpathSync(planDir);
	if (resolved !== repoRoot && !resolved.startsWith(`${repoRoot}/`)) {
		die(
			`🛑 ${planDir} resolves outside this repository.`,
			`   plan dir: ${resolved}`,
			`   repo:     ${repoRoot}`,
			`   Run from the root of the repo the plan belongs to.`,
		);
	}

	const head = await sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
	const branch = head.code === 0 ? head.stdout : "";
	if (!branch || branch === "HEAD") {
		die("🛑 Detached HEAD — check out a sprint branch first.");
	}

	const originHead = await sh("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
	const remoteDefault = originHead.code === 0 ? originHead.stdout.replace(/^origin\//, "") : "";

	return { branch, remoteDefault, root: repoRoot };
}

/**
 * Where `repoRelPath` moved to in HEAD's own commit, or null if it did not move.
 *
 * A task whose job is to archive its own plan set renames `PROGRESS.md` out from under the driver,
 * and the driver still has three things to check afterwards — the row, the tree and the
 * verification. Asking git where the file went turns "the tracker vanished" from an uncaught
 * `NotFound` into a known, reportable state. Only HEAD is inspected: a rename by any earlier commit
 * is not this task's doing.
 */
export async function renamedInHead(repoRelPath: string): Promise<string | null> {
	const r = await sh("git", ["show", "--name-status", "--find-renames", "--format=", "HEAD"]);
	if (r.code !== 0) return null;
	for (const line of r.stdout.split("\n")) {
		const [status, from, to] = line.split("\t");
		if (status?.startsWith("R") && from === repoRelPath && to) return to;
	}
	return null;
}

/** Where a branch name already resolves — a local ref beats a remote-tracking one. */
export async function branchLocation(name: string): Promise<"local" | "remote" | "none"> {
	const local = await sh("git", ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
	if (local.code === 0) return "local";
	const remote = await sh("git", [
		"for-each-ref",
		"--format=%(refname)",
		`refs/remotes/*/${name}`,
	]);
	return remote.code === 0 && remote.stdout !== "" ? "remote" : "none";
}

/**
 * Put us on the sprint's branch before anything is spent. Every path through here prints one
 * `branch:` line, and every path that would move HEAD refuses instead when the move is ambiguous.
 */
export async function ensureSprintBranch(
	repo: RepoState,
	tasks: Task[],
	trackerText: string,
	policy: BranchPolicy,
): Promise<void> {
	const { progress: PROGRESS } = policy;
	const { branch: current, remoteDefault } = repo;
	const onDefault =
		policy.protectedBranches.includes(current) ||
		(!!remoteDefault && current === remoteDefault);

	/** The old hard refusal, kept for every path that does not end up moving HEAD. */
	const refuseDefault = (...why: string[]): never =>
		die(
			`🛑 Refusing to run on '${current}' — that is a default branch.`,
			`   The sprint commits directly to whatever is checked out.`,
			...why,
		);

	if (!policy.autoBranch) {
		if (onDefault) {
			refuseDefault(
				`   --no-branch means the driver will not move you, so check the sprint branch out`,
				`   yourself first, e.g.:  git switch -c analysis/first-sprint`,
			);
		}
		console.log(`   branch: ${current} (--no-branch)`);
		return;
	}

	const { name: want, placeholder } = declaredBranch(trackerText, tasks);
	if (placeholder) {
		console.warn(
			`⚠️  ${PROGRESS} still carries the template's \`Branch: <branch>\` placeholder — fill it` +
				` in and the driver will put you on the sprint branch itself.`,
		);
	}
	if (!want) {
		if (onDefault) {
			refuseDefault(
				`   ${PROGRESS} declares no usable "Branch:" line for the driver to move you to, so`,
				`   check the sprint branch out yourself, e.g.:  git switch -c analysis/first-sprint`,
			);
		}
		console.log(`   branch: ${current} (none declared in ${PROGRESS})`);
		return;
	}

	// A name git will not accept is a typo in the plan, not something to discover mid-switch.
	const fmt = await sh("git", ["check-ref-format", "--branch", want]);
	if (fmt.code !== 0) {
		die(
			`🛑 The "Branch:" line of ${PROGRESS} names '${want}', which git rejects as a branch name.`,
			`   ${fmt.stderr || fmt.stdout}`,
		);
	}

	if (want === current) {
		console.log(`   branch: ${current} (declared in ${PROGRESS})`);
		return;
	}

	// From a default branch the base is unambiguous. From anything else it is a question —
	// is this sprint meant to sit on top of that work? — and the human owns the answer.
	if (!onDefault) {
		die(
			`🛑 On '${current}', but ${PROGRESS} declares the sprint branch '${want}'.`,
			`   Moving between two non-default branches would silently pick a base for the sprint.`,
			`   Either switch yourself, fix the "Branch:" line, or pass --no-branch to commit this`,
			`   sprint onto '${current}' deliberately.`,
		);
	}

	const clean = await gitClean();
	if (!clean.ok) {
		die(
			`🛑 Working tree not clean, so the driver will not switch to '${want}'.`,
			`   Commit the plan (and anything else) first — the loop requires a clean tree anyway.`,
			clean.why,
		);
	}

	const where = await branchLocation(want);
	if (policy.dryRun) {
		const what = where === "none" ? `create '${want}' off ${current}` : `switch to '${want}'`;
		console.log(`   branch: ${current} → would ${what} (dry run — not switching)`);
		return;
	}

	// A remote-only name is switched to bare, so git sets up tracking instead of shadowing it
	// with a fresh branch cut from HEAD. If more than one remote has it, git refuses — good.
	const args = where === "none" ? ["switch", "-c", want] : ["switch", want];
	const sw = await sh("git", args);
	if (sw.code !== 0) {
		die(
			`🛑 \`git ${args.join(" ")}\` failed (exit ${sw.code}):`,
			`   ${sw.stderr || sw.stdout}`,
		);
	}
	const how =
		where === "none"
			? `created off ${current}`
			: `switched from ${current}${where === "remote" ? ", tracking the remote" : ""}`;
	console.log(`   branch: ${want} (${how})`);

	// PROGRESS.md is tracked, so a branch that already existed need not carry the plan at all.
	// (A branch we just created always does — it is HEAD's tree under a new name.) Exit 1 means
	// "refused to start", so undo the switch and leave the repo as we found it.
	if (!(await stat(PROGRESS).catch(() => null))) {
		const back = await sh("git", ["switch", current]);
		die(
			`🛑 ${PROGRESS} does not exist on '${want}' — the plan was never committed there, or`,
			`   the branch predates it.`,
			back.code === 0
				? `   Put you back on '${current}'.`
				: `   ⚠️  and \`git switch ${current}\` failed, so you are still on '${want}': ${back.stderr}`,
		);
	}
}

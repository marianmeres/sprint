/**
 * The documents that ship with the driver, and the one thing done with them besides printing.
 *
 * The driver runs a plan; it does not write one. A plan is written by an agent in an ordinary
 * conversation, following the planning convention (PLANNING.md) and ending in the tracker format
 * (SPEC.md §1). Both files are versioned with the driver that will later refuse or run their
 * output, so the driver is where a consumer gets them from: there is never a second copy to drift.
 *
 * Two ways out of the package:
 *
 * - `--guide` / `--spec` print one of them. For a person, a pipe, or any agent.
 * - `--install-skill` writes both beside a Claude Code skill that tells the agent to read them.
 *   Files, because the documents are longer than a shell tool's output limit: an agent told to
 *   "run `sprint --guide` and follow it" reads a truncated convention and does not know it.
 *
 * Nothing here knows about a plan directory, a repository or git, and nothing here exits: the
 * caller decides what a failure means.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The package root: one level above this module, which holds for the source tree (`src/`) and for
 * the published build (`dist/`) alike. That is the reason the entry points live in `src/`.
 */
const ROOT = fileURLToPath(new URL("../", import.meta.url));

const read = (name: string): string => readFileSync(join(ROOT, name), "utf8");

/** The driver's own version, from the manifest it was installed with. */
export function version(): string {
	return String((JSON.parse(read("package.json")) as { version?: unknown }).version ?? "");
}

/** The planning convention: what an agent follows to produce a plan set. */
export const guide = (): string => read("PLANNING.md");

/** The tracker format and the driver contract. */
export const spec = (): string => read("SPEC.md");

/** The skill's directory name, and so the name Claude Code lists it under. */
export const SKILL_NAME = "sprint-plan";

export const SKILL_SCOPES = ["user", "project"] as const;
export type SkillScope = (typeof SKILL_SCOPES)[number];

/**
 * Where a scope's skills live. `user` is every repository on this machine, `project` is this one
 * (and whoever clones it, if the directory is committed).
 */
export function skillDir(scope: SkillScope, at: { home: string; cwd: string }): string {
	return join(scope === "user" ? at.home : at.cwd, ".claude", "skills", SKILL_NAME);
}

/** What every SKILL.md written here carries, and what an existing one is recognised by. */
const INSTALLED_BY = "Installed by `@marianmeres/sprint`";

export type SkillInstall = { dir: string; files: string[]; replaced: boolean };

/**
 * Write the skill into `dir`: SKILL.md, and the two documents it points at beside it.
 *
 * Re-running it is how an installed skill is brought up to the driver's version, so its own files
 * are overwritten without asking. A SKILL.md it did not write is somebody's own skill that happens
 * to share the name, and that is refused: nothing is written, and the error says which file.
 *
 * `how` is the command line that would repeat this install, recorded in the file for whoever reads
 * it next.
 */
export function installSkill(dir: string, how: string): SkillInstall {
	const target = join(dir, "SKILL.md");
	const replaced = existsSync(target);
	if (replaced && !readFileSync(target, "utf8").includes(INSTALLED_BY)) {
		throw new Error(
			`${target} exists and was not written by this command. Move it away, or pick the other scope.`,
		);
	}

	const skill =
		`${read(join("skill", SKILL_NAME, "SKILL.md")).trimEnd()}\n\n---\n\n` +
		`${INSTALLED_BY} ${version()} (\`${how}\`). Re-run that after upgrading the driver, so the\n` +
		`two documents here match the version that will run the plan.\n`;

	mkdirSync(dir, { recursive: true });
	const files = {
		"SKILL.md": skill,
		"PLANNING.md": guide(),
		"SPEC.md": spec(),
	};
	for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
	return { dir, files: Object.keys(files), replaced };
}

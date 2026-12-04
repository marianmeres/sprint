/**
 * The documents that ship with the driver (src/docs.ts): that they are found from wherever the
 * module sits, and that installing the skill never costs somebody a file they wrote.
 *
 * The command-line side — `--guide` through a pipe, the refusals, `$HOME` — is in tests/e2e.sh,
 * because that is where a truncated pipe and an exit code can be seen.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { guide, installSkill, SKILL_NAME, skillDir, spec, version } from "../src/docs.ts";

const ROOT = new URL("../", import.meta.url);
const repoFile = (name: string) => readFileSync(new URL(name, ROOT), "utf8");

/** A throwaway directory, removed whatever the test does. */
function withTmp(fn: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "sprint-docs-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("the documents are the files at the package root", () => {
	assert.deepStrictEqual(guide(), repoFile("PLANNING.md"));
	assert.deepStrictEqual(spec(), repoFile("SPEC.md"));
	assert.deepStrictEqual(version(), JSON.parse(repoFile("package.json")).version);
});

test("the two documents name each other by the names they ship under", () => {
	// A link to a file the package does not carry is a dead end for the agent following it.
	assert.ok(guide().includes("](./SPEC.md)"));
	assert.ok(spec().includes("](./PLANNING.md)"));
});

test("a scope is a directory under .claude/skills", () => {
	const at = { home: "/home/me", cwd: "/work/repo" };
	assert.deepStrictEqual(skillDir("user", at), `/home/me/.claude/skills/${SKILL_NAME}`);
	assert.deepStrictEqual(skillDir("project", at), `/work/repo/.claude/skills/${SKILL_NAME}`);
});

test("installing writes the skill and both documents beside it", () => {
	withTmp((tmp) => {
		const dir = join(tmp, "a", "b", SKILL_NAME); // parents are created
		const done = installSkill(dir, "sprint --install-skill user");

		assert.deepStrictEqual(done, {
			dir,
			files: ["SKILL.md", "PLANNING.md", "SPEC.md"],
			replaced: false,
		});
		assert.deepStrictEqual(readFileSync(join(dir, "PLANNING.md"), "utf8"), guide());
		assert.deepStrictEqual(readFileSync(join(dir, "SPEC.md"), "utf8"), spec());

		const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
		assert.ok(skill.startsWith(`---\nname: ${SKILL_NAME}\n`), "front matter comes first");
		assert.ok(skill.includes(`\`@marianmeres/sprint\` ${version()}`), "says which version");
		assert.ok(skill.includes("`sprint --install-skill user`"), "says how to repeat it");
		// What the skill sends the agent to must be what was written next to it.
		assert.ok(skill.includes("](./PLANNING.md)") && skill.includes("](./SPEC.md)"));
	});
});

test("installing again replaces its own files", () => {
	withTmp((dir) => {
		installSkill(dir, "sprint --install-skill project");
		writeFileSync(join(dir, "PLANNING.md"), "stale");

		assert.deepStrictEqual(installSkill(dir, "sprint --install-skill project").replaced, true);
		assert.deepStrictEqual(readFileSync(join(dir, "PLANNING.md"), "utf8"), guide());
	});
});

test("a SKILL.md it did not write is refused, and nothing is written", () => {
	withTmp((dir) => {
		writeFileSync(join(dir, "SKILL.md"), "---\nname: sprint-plan\n---\nmine\n");

		assert.throws(() => installSkill(dir, "sprint --install-skill user"), /was not written by/);
		assert.deepStrictEqual(
			readFileSync(join(dir, "SKILL.md"), "utf8"),
			"---\nname: sprint-plan\n---\nmine\n",
		);
		assert.throws(() => readFileSync(join(dir, "PLANNING.md")), /ENOENT/);
	});
});

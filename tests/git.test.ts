/**
 * The push block — the one git limit that does not depend on how a command is spelled.
 *
 * The function only builds an environment, so what is pinned here is its shape. That the shape
 * stops a real `git push` is checked twice more: against real git at the bottom of this file, and
 * end to end in e2e.sh, where a stub agent pushes with `git -C . push` — the spelling the deny
 * list cannot see.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { PUSH_BLOCK_SCHEME, pushBlockEnv } from "../src/git.ts";

test("every network prefix is rewritten to a scheme git cannot open", () => {
	const env = pushBlockEnv({});
	const n = Number(env.GIT_CONFIG_COUNT);
	assert.ok(n >= 4, "https, http, ssh and scp-style at the least");
	const prefixes: string[] = [];
	for (let i = 0; i < n; i++) {
		assert.deepStrictEqual(
			env[`GIT_CONFIG_KEY_${i}`],
			`url.${PUSH_BLOCK_SCHEME}://.pushInsteadOf`,
		);
		prefixes.push(env[`GIT_CONFIG_VALUE_${i}`]);
	}
	for (const p of ["https://", "http://", "ssh://", "git@"]) {
		assert.ok(prefixes.includes(p), `${p} must be covered`);
	}
});

test("configuration already in the environment is appended to, not replaced", () => {
	const mine = {
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "user.name",
		GIT_CONFIG_VALUE_0: "t",
		GIT_CONFIG_KEY_1: "user.email",
		GIT_CONFIG_VALUE_1: "t@t",
	};
	const env = pushBlockEnv(mine);
	assert.deepStrictEqual(
		env.GIT_CONFIG_KEY_0,
		undefined,
		"the caller's own entries are left alone",
	);
	assert.deepStrictEqual(env.GIT_CONFIG_KEY_1, undefined);
	assert.deepStrictEqual(env.GIT_CONFIG_KEY_2, `url.${PUSH_BLOCK_SCHEME}://.pushInsteadOf`);
	assert.deepStrictEqual(
		Number(env.GIT_CONFIG_COUNT),
		2 + Number(pushBlockEnv({}).GIT_CONFIG_COUNT),
	);
});

test("a count nobody can read starts from nothing rather than from NaN", () => {
	for (const bad of ["", "abc", "-3", undefined]) {
		const env = pushBlockEnv({ GIT_CONFIG_COUNT: bad });
		assert.deepStrictEqual(
			env.GIT_CONFIG_COUNT,
			pushBlockEnv({}).GIT_CONFIG_COUNT,
			`count "${bad}"`,
		);
		assert.ok("GIT_CONFIG_KEY_0" in env);
	}
});

test("real git refuses the push, and still fetches from the same remote", async () => {
	const dir = await mkdtemp(join(tmpdir(), "sprint-git-test-"));
	try {
		// `env` adds to the inherited environment, as the driver's own `run()` does.
		const git = async (args: string[], env: Record<string, string> = {}) => {
			const r = spawnSync("git", ["-C", dir, ...args], {
				env: { ...process.env, ...env },
				encoding: "utf8",
			});
			return { code: r.status ?? 1, out: r.stdout + r.stderr };
		};
		await git(["init", "-q", "."]);
		await git([
			"-c",
			"user.email=t@t",
			"-c",
			"user.name=t",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"x",
		]);

		for (const url of ["https://example.invalid/x.git", "git@example.invalid:x.git"]) {
			await git(["remote", "remove", "origin"]);
			await git(["remote", "add", "origin", url]);
			const pushed = await git(["push", "origin", "HEAD"], pushBlockEnv({}));
			assert.ok(pushed.code !== 0, `a push to ${url} must fail`);
			assert.ok(
				pushed.out.includes(PUSH_BLOCK_SCHEME),
				`…and say why, not time out on the network: ${pushed.out}`,
			);
			// Only the push URL is rewritten: the fetch URL is still the real one.
			const remotes = await git(["remote", "-v"], pushBlockEnv({}));
			assert.ok(remotes.out.includes(`${url} (fetch)`), remotes.out);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

/**
 * `run()`'s teardown, which is the only part of the driver that has to be right about processes
 * it does not own.
 *
 * The case that matters: a session reports its result and then leaves a background process
 * behind. The driver's next act is to run the verification commands, and if that leftover is a
 * test run against the same database, verification is racing it — which is how a task that
 * passed all of its own checks got failed by the driver's re-run of the very same commands.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { test } from "node:test";
import { run } from "../src/proc.ts";

/**
 * A pattern only this run's processes can match, so `pgrep` cannot pick up a bystander. Unique
 * per run, not merely per test: a second run of this suite on the same machine has a leftover of
 * its own alive for ten seconds, and a fixed pattern counts it as one this run failed to reap.
 */
const MARK = `sprint-proc-test-leftover-${randomUUID()}`;

const strays = (): string[] =>
	spawnSync("pgrep", ["-f", MARK], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
		.stdout.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);

test("a background process the session left behind is gone before run() returns", async () => {
	// `trap "" INT` is the point: `claude` obeys the SIGINT that ends an outlived session
	// within the second, and the `deno test` it backgrounded does not. A leftover that died
	// on the first signal would prove nothing.
	const r = await run(
		"sh",
		["-c", `sh -c 'trap "" INT; sleep 25 # ${MARK}' & echo RESULT_EVENT; sleep 60`],
		{ timeoutSec: 120, onStdoutLine: (l) => l.includes("RESULT_EVENT") },
	);

	assert.deepStrictEqual(r.outlived, true, "the session outlived its own result event");
	assert.deepStrictEqual(strays(), [], "the tree is fully reaped by the time run() hands back");
});

test("what run() has to say itself goes to the caller's warn", async () => {
	// A caller with a status line up clears it before anything is printed, so the warning must
	// reach it instead of the terminal. The leftover holds the output pipe past the child's exit,
	// which is what run() warns about; its pid comes off the stream, since the pipe never drains.
	const said: string[] = [];
	let leftover = 0;
	try {
		const r = await run("sh", ["-c", "sleep 30 & echo $!"], {
			timeoutSec: 60,
			stdin: "null",
			onStdoutLine: (l) => {
				leftover = Number(l);
				return false;
			},
			warn: (msg) => said.push(msg),
		});
		assert.deepStrictEqual(r.code, 0);
		assert.deepStrictEqual(said.length, 1, JSON.stringify(said));
		assert.match(said[0] ?? "", /still holds its output pipe/);
	} finally {
		// By the pid this test started, so the pipe closes and the suite does not wait it out.
		try {
			if (leftover > 0) process.kill(leftover);
		} catch {
			// gone already
		}
	}
});

test('stdin: "null" gives the child no terminal and nothing to wait on', async () => {
	// What decides a watch mode is `isTTY`; `cat` stands in for anything that would read the
	// terminal and wait for a human. Both only bite when the suite itself runs in a terminal.
	const r = await run("sh", ["-c", "[ -t 0 ] && echo tty || echo no-tty; cat"], {
		timeoutSec: 10,
		stdin: "null",
	});
	assert.deepStrictEqual([r.timedOut, r.stdout], [false, "no-tty"]);
});

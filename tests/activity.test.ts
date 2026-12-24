/**
 * The live line and what the driver prints around it.
 *
 * Only a terminal has the problem these are about: a line that rewrites itself in place leaves the
 * cursor at the end of its last frame, so whatever is written next lands on that row. The e2e
 * suite runs redirected and never sees it, so this fakes a terminal: stdout as a TTY, and both
 * streams captured in the order they were written. Everything under test is synchronous, which is
 * what makes swapping the process's own streams safe for the length of one call.
 */

import assert from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";
import { startVerifying } from "../src/activity.ts";

const ERASE = "\r\x1b[K";

/** Everything `body` writes to stdout and stderr, in order, with stdout a terminal or not. */
function written(tty: boolean, body: () => void): string[] {
	const out: string[] = [];
	const { stdout, stderr, env } = process;
	const saved = {
		out: stdout.write,
		err: stderr.write,
		tty: stdout.isTTY,
		ci: env.CI,
		term: env.TERM,
	};
	const capture = (chunk: unknown) => {
		out.push(String(chunk));
		return true;
	};
	stdout.write = capture as typeof stdout.write;
	stderr.write = capture as typeof stderr.write;
	stdout.isTTY = tty;
	// The line does not animate under CI or on a dumb terminal, whatever stdout is.
	delete env.CI;
	env.TERM = "xterm";
	try {
		body();
	} finally {
		stdout.write = saved.out;
		stderr.write = saved.err;
		stdout.isTTY = saved.tty;
		if (saved.ci === undefined) delete env.CI;
		else env.CI = saved.ci;
		if (saved.term === undefined) delete env.TERM;
		else env.TERM = saved.term;
	}
	return out;
}

test("a warning under the live line erases the frame first", () => {
	const out = written(true, () => {
		const live = startVerifying("pnpm test", 1, 1);
		live.warn("⚠️  something is still running");
		live.stop();
	});
	// The frame, its erasure, the warning on a row of its own. Without the erasure the warning
	// starts where the frame ended. Nothing after it: the frame is already gone when stop() runs.
	assert.deepStrictEqual(out.length, 3, JSON.stringify(out));
	assert.ok(out[0]?.startsWith("\r") && out[0] !== ERASE, "a frame was drawn");
	assert.deepStrictEqual(out.slice(1), [ERASE, "⚠️  something is still running\n"]);
});

test("a warning after the line has stopped is still printed", () => {
	// The abort path: the signal handler stops the line, and run() may warn after that.
	const out = written(true, () => {
		const live = startVerifying("pnpm test", 1, 1);
		live.stop();
		live.warn("⚠️  late");
	});
	assert.deepStrictEqual(out.slice(-2), [ERASE, "⚠️  late\n"]);
});

test("redirected, a verification is one plain line with no clock", () => {
	const out = written(false, () => {
		startVerifying("pnpm test", 2, 3).stop();
		startVerifying("pnpm\n  test", 1, 1).stop();
	});
	// A line per command would always read 0:00, which in a log looks like a duration.
	assert.deepStrictEqual(out, ["   ⋯ verifying 2/3 pnpm test\n", "   ⋯ verifying pnpm test\n"]);
});

/**
 * The bits of the driver that are pure functions of their input. `hms` is here because the run
 * summary and the phone message both read from it, and a duration that rounds or pads wrongly is
 * the kind of thing nobody notices until they are reading a 3am notification.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { hms, killedBy } from "../src/util.ts";

test("hms — seconds, then minutes, then hours", () => {
	assert.deepStrictEqual(hms(0), "0s");
	assert.deepStrictEqual(hms(0.4), "0s");
	assert.deepStrictEqual(hms(48), "48s");
	assert.deepStrictEqual(hms(59.6), "1m");
	assert.deepStrictEqual(hms(60), "1m");
	// Padded, so a column of them lines up and 6m4s cannot be misread as 6m40s.
	assert.deepStrictEqual(hms(364), "6m04s");
	assert.deepStrictEqual(hms(374), "6m14s");
	assert.deepStrictEqual(hms(3599), "59m59s");
	assert.deepStrictEqual(hms(3600), "1h");
	assert.deepStrictEqual(hms(3720), "1h02m");
	assert.deepStrictEqual(hms(45296), "12h34m"); // 12h34m56s — minutes truncate, they do not round up
});

test("hms — a negative clock is a clock, not a crash", () => {
	// Nothing should hand it one, but a duration is derived from two Date.now() readings and the
	// summary line is printed on the way out of a run that may already be going badly.
	assert.deepStrictEqual(hms(-5), "0s");
});

test("killedBy — a shell's 128+N is a signal, anything else is an exit", () => {
	assert.deepStrictEqual(killedBy(143), "SIGTERM");
	assert.deepStrictEqual(killedBy(137), "SIGKILL");
	assert.deepStrictEqual(killedBy(130), "SIGINT");
	assert.deepStrictEqual(killedBy(0), undefined);
	assert.deepStrictEqual(killedBy(1), undefined);
	assert.deepStrictEqual(killedBy(128), undefined);
	// SIGBUS is 7 on Linux and 10 on macOS: a number the platforms disagree on is not named.
	assert.deepStrictEqual(killedBy(138), undefined);
});

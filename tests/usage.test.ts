/**
 * The usage window, read off an undocumented event.
 *
 * Everything the driver does about a subscription's limit hangs on reading this one line right,
 * and nobody has promised its shape. So the tests are mostly about what must *not* happen: a line
 * that is not the event, or is half of one, or has grown a field nobody has seen, has to come back
 * as "unknown" — never as a window that is fine, and never as one that refused.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { clock, nearlySpent, type UsageWindow, usageEventOf, windowName } from "../src/usage.ts";

// As the CLI emits them, trimmed to the fields the driver reads.
const allowed =
	`{"type":"rate_limit_event","rate_limit_info":{"status":"allowed",` +
	`"resetsAt":1792929600,"rateLimitType":"five_hour","overageStatus":"allowed",` +
	`"isUsingOverage":false},"uuid":"00000000","session_id":"00000000"}`;
const warning =
	`{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning",` +
	`"resetsAt":1787745600,"rateLimitType":"seven_day","utilization":0.94,` +
	`"isUsingOverage":false,"surpassedThreshold":0.75}}`;
const rejected =
	`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected",` +
	`"resetsAt":1793626200,"rateLimitType":"five_hour"}}`;

test("the event is read as the CLI emits it", () => {
	assert.deepStrictEqual(usageEventOf(allowed), {
		type: "five_hour",
		status: "allowed",
		resetsAtMs: 1792929600_000,
		utilization: null, // only present once the CLI is warning
	});
	assert.deepStrictEqual(usageEventOf(warning), {
		type: "seven_day",
		status: "allowed_warning",
		resetsAtMs: 1787745600_000,
		utilization: 0.94,
	});
	assert.deepStrictEqual(
		usageEventOf(`  ${rejected}  `)?.status,
		"rejected",
		"whitespace is not a difference",
	);
});

test("a reset given in milliseconds is not read as the year 58,000", () => {
	const ms = rejected.replace("1793626200", "1793626200000");
	assert.deepStrictEqual(usageEventOf(ms)?.resetsAtMs, 1793626200_000);
});

test("anything that is not the event is unknown, not a window", () => {
	for (const l of [
		"",
		"not json at all",
		`{"type":"result","subtype":"success","result":"rate_limit_event"}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"\\"rate_limit_event\\""}]}}`,
		`{"type":"rate_limit_event"}`,
		`{"type":"rate_limit_event","rate_limit_info":null}`,
		`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected"}}`,
		`{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour"}}`,
		`{"type":"rate_limit_event","rate_limit_info":{"status":"rej`,
	]) {
		assert.deepStrictEqual(
			usageEventOf(l),
			null,
			`must not read as a window: ${l.slice(0, 50)}`,
		);
	}
});

test("a reset or a utilization nobody can read is null, and the rest still stands", () => {
	const odd =
		`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected",` +
		`"resetsAt":"soon","rateLimitType":"five_hour","utilization":"lots"}}`;
	assert.deepStrictEqual(usageEventOf(odd), {
		type: "five_hour",
		status: "rejected",
		resetsAtMs: null,
		utilization: null,
	});
	const zero = odd.replace('"soon"', "0");
	assert.deepStrictEqual(usageEventOf(zero)?.resetsAtMs, null, "epoch zero is not a reset time");
});

const NOW = 1_800_000_000_000;
const win = (over: Partial<UsageWindow>): UsageWindow => ({
	type: "five_hour",
	status: "allowed_warning",
	resetsAtMs: NOW + 3600_000,
	utilization: 0.93,
	...over,
});

test("a five-hour window the CLI is warning about holds the next row back", () => {
	assert.deepStrictEqual(nearlySpent([win({})], NOW)?.type, "five_hour");
	assert.deepStrictEqual(nearlySpent([win({ status: "rejected" })], NOW)?.status, "rejected");
	// Found among the others, whatever order they were seen in.
	assert.deepStrictEqual(
		nearlySpent([win({ type: "seven_day" }), win({})], NOW)?.type,
		"five_hour",
	);
});

test("nothing else does", () => {
	assert.deepStrictEqual(
		nearlySpent([], NOW),
		null,
		"nothing seen is unknown, and unknown starts the row",
	);
	assert.deepStrictEqual(nearlySpent([win({ status: "allowed" })], NOW), null);
	assert.deepStrictEqual(
		nearlySpent([win({ resetsAtMs: NOW - 1 })], NOW),
		null,
		"it has reset since",
	);
	assert.deepStrictEqual(
		nearlySpent([win({ resetsAtMs: null })], NOW),
		null,
		"no reset time, no wait",
	);
	// The seven-day window warns from a long way out; its last tenth is still dozens of tasks.
	assert.deepStrictEqual(nearlySpent([win({ type: "seven_day", utilization: 0.99 })], NOW), null);
});

test("windowName — what a person calls it", () => {
	assert.deepStrictEqual(windowName("five_hour"), "5-hour");
	assert.deepStrictEqual(windowName("seven_day"), "7-day");
	assert.deepStrictEqual(
		windowName("seven_day_opus"),
		"seven day opus",
		"one not seen yet is still readable",
	);
});

test("clock — a time today, a date and time otherwise", () => {
	const at = new Date(2026, 10, 5, 14, 30).getTime();
	assert.deepStrictEqual(clock(at, new Date(2026, 10, 5, 9, 0).getTime()), "14:30");
	assert.deepStrictEqual(clock(at, new Date(2026, 10, 4, 23, 0).getTime()), "2026-11-05 14:30");
	assert.deepStrictEqual(clock(new Date(2026, 0, 2, 3, 4).getTime(), at), "2026-01-02 03:04");
});

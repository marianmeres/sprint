/**
 * Which API errors the driver is allowed to wait out.
 *
 * The distinction is the whole retry: a 529 means "the server is busy, the task never started",
 * and a 401 means "go and fix your account". Getting it backwards either stops a sprint on a blip
 * or spends the run's clock rediscovering that the credentials are wrong — so the classifier is
 * worth the ten lines it takes to pin down, including for the shapes nobody promised.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { isTransientApiStatus } from "../src/agent.ts";

test("a temporary status is waited out", () => {
	for (const s of [408, 429, 500, 502, 503, 504, 529]) {
		assert.deepStrictEqual(isTransientApiStatus(s), true, `${s} is transient`);
	}
});

test("an account problem is not", () => {
	for (const s of [400, 401, 403, 404, 413, 422]) {
		assert.deepStrictEqual(isTransientApiStatus(s), false, `${s} must stop the run`);
	}
});

test("the status is read out of whatever shape it arrives in", () => {
	// `api_error_status` has been seen as a string; the message is the fallback the driver reads
	// from when it is neither.
	assert.deepStrictEqual(isTransientApiStatus("529"), true);
	assert.deepStrictEqual(isTransientApiStatus("API Error: 529 Overloaded"), true);
	assert.deepStrictEqual(isTransientApiStatus("401"), false);
});

test("anything unrecognised stops the run rather than retrying blind", () => {
	for (const s of [undefined, null, "", "overloaded", NaN, {}, [], 0, "1"]) {
		assert.deepStrictEqual(
			isTransientApiStatus(s),
			false,
			`${JSON.stringify(s) ?? s} is not a retry`,
		);
	}
});

/**
 * Which `result` event ends a session, and which one speaks for it.
 *
 * Both were "the last one" once: the model stream idles out mid-task, Claude Code reports that
 * as a result event, re-inits and carries on — and a driver reading any result as the end SIGINTs
 * a live session, then classifies the abort's own empty result as "no structured output". Nothing
 * is committed and nothing says why.
 */

import { endsSession, pickResult, resultEvents } from "../src/agent.ts";

const ok = (extra = "") =>
	`{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.5,` +
	`"structured_output":{"task_id":"T01","outcome":"done","summary":"s"}${extra}}`;
// Verbatim shapes from that run's log, trimmed to the fields the driver reads.
const streamIdle =
	`{"type":"result","subtype":"success","is_error":true,"api_error_status":null,` +
	`"stop_reason":"stop_sequence","total_cost_usd":4.4874215,` +
	`"result":"API Error: Stream idle timeout - partial response received"}`;
const aborted =
	`{"type":"result","subtype":"error_during_execution","is_error":true,` +
	`"stop_reason":"tool_use","total_cost_usd":4.56695125,` +
	`"errors":["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"]}`;

test("a clean result ends the session", () => {
	assert.deepStrictEqual(endsSession(ok()), true);
	assert.deepStrictEqual(endsSession(`  ${ok()}  `), true, "whitespace is not a difference");
});

test("an error result does not — the session may be recovering", () => {
	assert.deepStrictEqual(endsSession(streamIdle), false);
	assert.deepStrictEqual(endsSession(aborted), false);
});

test("narration, noise and half-written lines are not result events", () => {
	for (const l of [
		`{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}`,
		`{"type":"system","subtype":"init"}`,
		"not json at all — must be survived, not parsed",
		`{"type":"result","subty`,
		"",
		"null",
		`"result"`,
	]) {
		assert.deepStrictEqual(endsSession(l), false, `must not end on: ${l.slice(0, 40)}`);
	}
});

test("the verdict is read from the event that has one, not from the last", () => {
	const events = resultEvents([streamIdle, "narration", ok(), aborted].join("\n"));
	assert.deepStrictEqual(events.length, 3, "three results, one line of narration");
	assert.deepStrictEqual(pickResult(events)?.structured_output?.task_id, "T01");
});

/**
 * What a `light` row's session is told (SPEC §2.4). The prompt is the only convention text a
 * driven agent sees, so a command the driver postpones has to be named in it: an agent that knows
 * the repository runs the slow suite out of habit otherwise, which is the cost the row was marked
 * to avoid.
 */

import { prompt } from "../src/agent.ts";
import { paths } from "../src/runs.ts";
import { parse } from "../src/tracker.ts";

const ROW = parse(`| Status | ID | Task | Source |
|--|--|--|--|
| ⬜ | T01 | update the README | [01](./01.md) #1 |
`).tasks[0];

test("an ordinary row's prompt says nothing about postponed commands", () => {
	const text = prompt(ROW, paths("docs/plan"), ["pnpm test", "pnpm e2e"]);
	assert.ok(text.includes("run `pnpm test` then `pnpm e2e`"));
	assert.ok(!text.includes("light"), "no light paragraph for a full row");
});

test("the prompt says a background job is waited for in the foreground", () => {
	// Ending the turn on a background wait is the end of the session under --json-schema: the
	// verdict is demanded at once, and a green-so-far row lands as `failed`.
	const text = prompt(ROW, paths("docs/plan"), ["pnpm test", "pnpm e2e"]);
	assert.ok(text.includes("waited for in the foreground"));
	assert.ok(text.includes("never with Monitor or a second background job"));
});

test("a light row's prompt names what was left out, and when to run it anyway", () => {
	const text = prompt(ROW, paths("docs/plan"), ["pnpm test"], ["pnpm e2e"]);
	assert.ok(text.includes("run `pnpm test` and report"), "only its own share is the list to run");
	assert.ok(text.includes("Not on that list for this row: `pnpm e2e`"));
	assert.ok(text.includes("the driver runs them later"));
	assert.ok(text.includes("If your change could affect"));
});

test("with no verdict anywhere, the last result is still the account of the run", () => {
	const picked = pickResult(resultEvents([streamIdle, aborted].join("\n")));
	assert.deepStrictEqual(picked?.subtype, "error_during_execution");
	// And a stream with nothing in it at all is the "unparseable output" verdict, not a throw.
	assert.deepStrictEqual(pickResult(resultEvents("just narration\n")), null);
});

/**
 * Unit tests for the parser — the component where a silent mis-read is most expensive.
 *
 * These are deliberately separate from `e2e.sh`: that harness proves the *driver* behaves (branch
 * policy, stop conditions, ceilings) and costs a few seconds of git repos per case, while these
 * run in milliseconds and cover the table of malformed input that markdown makes easy to write.
 *
 * The rule being tested throughout is **refuse, never guess**: every ambiguity has to come back as
 * a `malformed` entry naming its line, never as a silently dropped or silently shifted row.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	blockingDeps,
	commitCellEmpty,
	declaredBranch,
	duplicateIds,
	lightRowsUnverified,
	mangledDirectives,
	optionsDeclarations,
	optionsInForce,
	optionsLine,
	parse,
	selectNext,
	setCommitCell,
	splitCells,
	unknownDirectives,
	validateDeps,
	verifyCommands,
	verifyPlan,
} from "../src/mod.ts";

const SPRINT = `# Implementation Progress — demo

## First sprint

Branch: \`plan/one\`

| Status | ID | Task | Source | Commit |
|--------|----|------|--------|--------|
| ⬜ | T01 | first thing | [01](./01-a.md) #1 | — |
| ✅ | T02 | second thing | [01](./01-a.md) #2 | abc1234 |

## Backlog (ranked)

| Status | ID | Rank | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T09 | 1 | later thing | [02](./02-b.md) #1 |
`;

test("parses sprint and backlog rows, and tells them apart by the Rank column", () => {
	const { tasks, malformed } = parse(SPRINT);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(
		tasks.map((t) => [t.id, t.kind, t.status]),
		[
			["T01", "sprint", "⬜"],
			["T02", "sprint", "✅"],
			["T09", "backlog", "⬜"],
		],
	);
	assert.deepStrictEqual(tasks[0].title, "first thing");
	assert.deepStrictEqual(tasks[0].source, "[01](./01-a.md) #1");
});

test("binds cells by header name, so column order and extra columns are cosmetic", () => {
	const { tasks, malformed } = parse(`
| Owner | Task | ID | Source | Status |
|-------|------|----|--------|--------|
| mm | do a thing | T04 | [01](./x.md) | ⬜ |
`);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(tasks.length, 1);
	assert.deepStrictEqual(
		[tasks[0].id, tasks[0].status, tasks[0].title],
		["T04", "⬜", "do a thing"],
	);
});

test("the ⏸️ variation selector is stripped, so both spellings parse", () => {
	const { tasks, malformed } = parse(`
| Status | ID | Task | Source |
|--------|----|------|--------|
| ⏸️ | T01 | with selector | x |
| ⏸ | T02 | without | x |
`);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(
		tasks.map((t) => t.status),
		["⏸", "⏸"],
	);
});

test("an escaped pipe stays inside its cell", () => {
	const { tasks, malformed } = parse(`
| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | accept a \\| b | x |
`);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(tasks[0].title, "accept a | b");
});

// The table of things markdown makes easy to write and a parser must never interpret.
const REFUSALS: [string, string, string][] = [
	["an unescaped pipe", "| ⬜ | T01 | a | b | x |", "cells but the header has"],
	["a bold id", "| ⬜ | **T01** | a | x |", "ID cell must be exactly a T##"],
	["a backticked id", "| ⬜ | `T01` | a | x |", "ID cell must be exactly a T##"],
	[
		"an id with a trailing note",
		"| ⬜ | T01 (was T7) | a | x |",
		"ID cell must be exactly a T##",
	],
	["a lowercase id", "| ⬜ | t01 | a | x |", "ID cell must be exactly a T##"],
	[
		"an annotated status",
		"| ⏭️ deferred → see T09 | T01 | a | x |",
		"Status cell must be the icon alone",
	],
	["a bold status", "| **⬜** | T01 | a | x |", "Status cell must be the icon alone"],
	["a worded status", "| done | T01 | a | x |", "Status cell must be the icon alone"],
	[
		"an annotated human-only status",
		"| 🔒 publish | T01 | a | x |",
		"Status cell must be the icon alone",
	],
];

// The Deps column needs its own table: the shared one above has no such header.
const DEP_REFUSALS: [string, string, string][] = [
	["a prose dep", "| ⬜ | T01 | after T02 | a | x |", "Deps cell must be ids alone"],
	["a backticked dep", "| ⬜ | T01 | `T02` | a | x |", "Deps cell must be ids alone"],
	["a lowercase dep", "| ⬜ | T01 | t02 | a | x |", "Deps cell must be ids alone"],
	["an annotated dep", "| ⬜ | T01 | T02 (renamed) | a | x |", "Deps cell must be ids alone"],
];

for (const [name, row, why] of DEP_REFUSALS) {
	test(`refuses ${name} rather than guessing`, () => {
		const { tasks, malformed } = parse(`
| Status | ID | Deps | Task | Source |
|--------|----|------|------|--------|
${row}
`);
		assert.deepStrictEqual(tasks, [], "a row that does not parse must never become a task");
		assert.deepStrictEqual(malformed.length, 1);
		assert.ok(malformed[0].why.includes(why), malformed[0].why);
	});
}

// --- deps ---------------------------------------------------------------------

/** A three-row sprint whose last row waits on the middle one. */
const deps = (t02: string) => `
| Status | ID | Deps | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T01 | —   | a | x |
| ${t02} | T02 | —   | b | x |
| ⬜ | T03 | T02 | c | x |
`;

test("the Deps cell is read as ids, whatever the separator", () => {
	const { tasks, malformed } = parse(`
| Status | ID | Deps | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T01 | —        | a | x |
| ⬜ | T02 |          | b | x |
| ⬜ | T03 | T01 T02  | c | x |
| ⬜ | T04 | T01, T02 | d | x |
`);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(
		tasks.map((t) => t.deps),
		[[], [], ["T01", "T02"], ["T01", "T02"]],
	);
});

test("a table with no Deps column behaves as if every row declared none", () => {
	const { tasks } = parse(SPRINT);
	assert.deepStrictEqual(
		tasks.every((t) => t.deps.length === 0),
		true,
	);
	assert.deepStrictEqual(selectNext(tasks)?.id, "T01");
});

test("a ⬜ row runs only once every dep is ✅", () => {
	// T03 waits on a row that is not done, so the ready row before it is the candidate...
	const { tasks: pending } = parse(deps("⬜"));
	assert.deepStrictEqual(selectNext(pending)?.id, "T01");
	assert.deepStrictEqual(blockingDeps(pending[2], pending), ["T02"]);

	// ...and once T01 and T02 have landed, T03 is finally reachable.
	const { tasks: ready } = parse(deps("✅").replace("| ⬜ | T01", "| ✅ | T01"));
	assert.deepStrictEqual(selectNext(ready)?.id, "T03");
	assert.deepStrictEqual(blockingDeps(ready[2], ready), []);
});

test("a dep that is ⏸ or 🔒 gates the rows that need it, rather than being stepped over", () => {
	for (const held of ["⏸️", "🔒"]) {
		const { tasks } = parse(deps(held).replace("| ⬜ | T01", "| ✅ | T01"));
		assert.deepStrictEqual(
			selectNext(tasks),
			undefined,
			`${held} must hold back T03 — the sprint does not build on a foundation never laid`,
		);
	}
});

test("a dep on a backlog row is legal, and gates until it is promoted", () => {
	const { tasks, malformed } = parse(`
| Status | ID | Deps | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T01 | T09 | a | x |

| Status | ID | Rank | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T09 | 1 | backlog thing | x |
`);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(validateDeps(tasks), [], "the id exists — that is all §1.7 asks");
	assert.deepStrictEqual(
		selectNext(tasks),
		undefined,
		"but it can never be ✅ while it sits in the backlog",
	);
});

test("validateDeps refuses an unknown id, a self-dependency and a cycle", () => {
	const of = (rows: string) =>
		validateDeps(
			parse(`
| Status | ID | Deps | Task | Source |
|--------|----|------|------|--------|
${rows}
`).tasks,
		);

	assert.deepStrictEqual(
		of("| ⬜ | T01 | —   | a | x |\n| ⬜ | T02 | T01 | b | x |"),
		[],
		"a sound graph",
	);

	const unknown = of("| ⬜ | T01 | T99 | a | x |");
	assert.deepStrictEqual(unknown.length, 1);
	assert.ok(unknown[0].includes("T99") && unknown[0].includes("not a task id"), unknown[0]);

	const self = of("| ⬜ | T01 | T01 | a | x |");
	assert.deepStrictEqual(self.length, 1);
	assert.ok(self[0].includes("depends on itself"), self[0]);

	// A cycle has to be *named*: "a cycle exists" sends you hunting through the table.
	const two = of("| ⬜ | T01 | T02 | a | x |\n| ⬜ | T02 | T01 | b | x |");
	assert.deepStrictEqual(two.length, 1, two.join("\n"));
	assert.ok(two[0].includes("cycle") && two[0].includes("T01 → T02 → T01"), two[0]);

	const three = of(
		"| ⬜ | T01 | T02 | a | x |\n| ⬜ | T02 | T03 | b | x |\n| ⬜ | T03 | T01 | c | x |",
	);
	assert.deepStrictEqual(three.length, 1, three.join("\n"));
	assert.ok(three[0].includes("T01 → T02 → T03 → T01"), three[0]);

	// A diamond is not a cycle, and must not be reported as one.
	assert.deepStrictEqual(
		of(
			"| ⬜ | T01 | —       | a | x |\n| ⬜ | T02 | T01 | b | x |\n" +
				"| ⬜ | T03 | T01 | c | x |\n| ⬜ | T04 | T02 T03 | d | x |",
		),
		[],
	);
});

test("a dangling dep is reported alone, without a cycle walk over a broken graph", () => {
	const out = validateDeps(
		parse(`
| Status | ID | Deps | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T01 | T99 | a | x |
| ⬜ | T02 | T03 | b | x |
| ⬜ | T03 | T02 | c | x |
`).tasks,
	);
	assert.deepStrictEqual(out.length, 1, out.join("\n"));
	assert.ok(out[0].includes("T99"), out[0]);
});

for (const [name, row, why] of REFUSALS) {
	test(`refuses ${name} rather than guessing`, () => {
		const { tasks, malformed } = parse(`
| Status | ID | Task | Source |
|--------|----|------|--------|
${row}
`);
		assert.deepStrictEqual(tasks, [], "a row that does not parse must never become a task");
		assert.deepStrictEqual(malformed.length, 1);
		assert.ok(
			malformed[0].why.includes(why),
			`expected ${JSON.stringify(malformed[0].why)} to mention ${JSON.stringify(why)}`,
		);
		assert.deepStrictEqual(malformed[0].line, 4, "the offending line has to be nameable");
	});
}

test("separator rows, blank rows and non-table lines are not tasks", () => {
	const { tasks, malformed } = parse(`
| Status | ID | Task | Source |
|--------|----|------|--------|
|  |  |  |  |

| Status | ID | Task | Source |
|:------:|:--:|:-----|-------:|
| ⬜ | T01 | a | x |
`);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(
		tasks.map((t) => t.id),
		["T01"],
	);
});

test("a non-row line ends the table, so a stray row below it is not read", () => {
	const { tasks, malformed } = parse(`
| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | a | x |

prose in between

| ⬜ | T02 | orphaned row under no header | x |
`);
	assert.deepStrictEqual(malformed, [], "an orphaned row belongs to no task table at all");
	assert.deepStrictEqual(
		tasks.map((t) => t.id),
		["T01"],
	);
});

test("a table without the four required column names is ignored entirely", () => {
	const { tasks, malformed } = parse(`
| Package | Version |
|---------|---------|
| some-pkg | 1.2.3 |
`);
	assert.deepStrictEqual([tasks, malformed], [[], []]);
});

test("duplicate ids are reported with both line numbers", () => {
	const { tasks } = parse(`
| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | a | x |
| ⬜ | T02 | b | x |
| ⬜ | T01 | c | x |
`);
	const dupes = duplicateIds(tasks);
	assert.deepStrictEqual(dupes.length, 1);
	assert.ok(dupes[0].includes("T01"));
	assert.ok(dupes[0].includes("4") && dupes[0].includes("6"), dupes[0]);
});

/**
 * `🔒` is the status the tracker format has and the driver did not: a step that was never the
 * machine's to take (SPEC §1.5). It must *parse* — a plan that seeds its publish step from the
 * start would otherwise be unrunnable in its entirety — and must never be selected.
 */
test("🔒 parses as a bare status and is never a candidate", () => {
	const md = `
| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | a | x |
| 🔒 | T02 | publish | x |
| ⬜ | T03 | c | x |
`;
	const { tasks, malformed } = parse(md);
	assert.deepStrictEqual(malformed, [], "a human-only row is well-formed, not broken");
	assert.deepStrictEqual(
		tasks.map((t) => t.status),
		["⬜", "🔒", "⬜"],
	);
	assert.deepStrictEqual(selectNext(tasks)?.id, "T01");

	// The row after a 🔒 is still reachable: it is skipped, not a wall.
	const { tasks: done } = parse(md.replace("| ⬜ | T01", "| ✅ | T01"));
	assert.deepStrictEqual(selectNext(done)?.id, "T03", "🔒 is stepped over, never run");

	// And with nothing ⬜ left, there is no candidate at all — the driver's "needs you" case.
	const { tasks: dry } = parse(md.replace(/\| ⬜ /g, "| ✅ "));
	assert.deepStrictEqual(selectNext(dry), undefined);
});

test("🔒 written with a variation selector parses the same", () => {
	const { tasks, malformed } = parse(`
| Status | ID | Task | Source |
|--------|----|------|--------|
| 🔒 | T01 | bare | x |
| 🔒️ | T02 | with selector | x |
`);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(
		tasks.map((t) => t.status),
		["🔒", "🔒"],
	);
});

test("selectNext takes the first ⬜ sprint row and never a backlog or ⏸ row", () => {
	const { tasks } = parse(SPRINT);
	assert.deepStrictEqual(selectNext(tasks)?.id, "T01");

	const { tasks: none } = parse(`
| Status | ID | Task | Source |
|--------|----|------|--------|
| ✅ | T01 | a | x |
| ⏸️ | T02 | b | x |

| Status | ID | Rank | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T09 | 1 | c | x |
`);
	assert.deepStrictEqual(selectNext(none), undefined, "a ⬜ backlog row is not runnable");
});

test("directives scope to the row that will run, not to the first ⬜", () => {
	// T01 is gated, so the driver's next task is T04 — in the *second* section, whose Branch: is
	// the one it must switch to before spending anything.
	const md = `
## First sprint

Branch: \`plan/one\`
Verify: one

| Status | ID | Deps | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T01 | T02 | a | x |
| ⏸️ | T02 | —   | b | x |

## Second sprint

Branch: \`plan/two\`
Verify: two

| Status | ID | Deps | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T04 | —   | d | x |
`;
	const { tasks } = parse(md);
	assert.deepStrictEqual(selectNext(tasks)?.id, "T04");
	assert.deepStrictEqual(declaredBranch(md, tasks).name, "plan/two");
	assert.deepStrictEqual(verifyCommands(md, tasks), ["one", "two"]);
});

// --- directives --------------------------------------------------------------

const BRANCHES: [string, string, string | null][] = [
	["plain", "Branch: plan/one", "plan/one"],
	["backticked", "Branch: `plan/one`", "plan/one"],
	["bold with the colon inside", "**Branch:** `plan/one`", "plan/one"],
	["bold with the colon outside", "**Branch**: `plan/one`", "plan/one"],
	["bold around a bare value", "**Branch:** plan/one", "plan/one"],
	["bulleted", "- Branch: plan/one", "plan/one"],
	["quoted", `Branch: "plan/one"`, "plan/one"],
	["lowercased key", "branch: plan/one", "plan/one"],
	["a sentence around the datum", "Branch: `plan/one` — cut from master", "plan/one"],
	["a placeholder", "Branch: `<branch>`", null],
	["an empty value is not a match at all", "Branch:", null],
];

for (const [name, line, want] of BRANCHES) {
	test(`declaredBranch reads ${name}`, () => {
		const text = `${line}\n\n| Status | ID | Task | Source |\n|--|--|--|--|\n| ⬜ | T01 | a | x |\n`;
		const { tasks } = parse(text);
		assert.deepStrictEqual(declaredBranch(text, tasks).name, want);
	});
}

test("declaredBranch scopes to the sprint the next task belongs to", () => {
	const text = `## Sprint one

Branch: \`plan/one\`

| Status | ID | Task | Source |
|--------|----|------|--------|
| ✅ | T01 | a | x |

## Sprint two

Branch: \`plan/two\`

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T02 | b | x |
`;
	const { tasks } = parse(text);
	assert.deepStrictEqual(declaredBranch(text, tasks).name, "plan/two");
});

test("a later placeholder does not inherit the earlier section's branch", () => {
	const text = `## Sprint one

Branch: \`plan/one\`

| Status | ID | Task | Source |
|--------|----|------|--------|
| ✅ | T01 | a | x |

## Sprint two

Branch: \`<branch>\`

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T02 | b | x |
`;
	const { tasks } = parse(text);
	assert.deepStrictEqual(declaredBranch(text, tasks), { name: null, placeholder: true });
});

test("with every row done, the branch is the last sprint's, not the first's", () => {
	const text = `Branch: \`plan/one\`

| Status | ID | Task | Source |
|--------|----|------|--------|
| ✅ | T01 | a | x |

Branch: \`plan/two\`

| Status | ID | Task | Source |
|--------|----|------|--------|
| ✅ | T02 | b | x |
`;
	const { tasks } = parse(text);
	assert.deepStrictEqual(declaredBranch(text, tasks).name, "plan/two");
});

test("optionsLine takes the last declaration, unwrapped", () => {
	const opts = (text: string) => optionsLine(text, parse(text).tasks);
	assert.deepStrictEqual(opts("Options: --max-tasks 2"), "--max-tasks 2");
	assert.deepStrictEqual(opts("**Options:** `--budget 5`"), "--budget 5");
	assert.deepStrictEqual(opts("Options: --budget 5\nOptions: --budget 9"), "--budget 9");
	assert.deepStrictEqual(opts("nothing here"), null);
});

// The bug this guards: `Branch:` and `Verify:` were scoped to the row about to run and `Options:`
// was not, so a two-sprint tracker branched to the section it was starting *in* and ran under the
// ceilings of the section it had not reached — silently, since every visible signal said sprint 1.
test("optionsLine scopes to the row about to run", () => {
	const text = `## Sprint one

Options: --max-tasks 10 --effort xhigh

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | a | x |

## Sprint two

Options: --max-tasks 4 --effort medium

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T02 | b | x |
`;
	assert.deepStrictEqual(optionsLine(text, parse(text).tasks), "--max-tasks 10 --effort xhigh");

	const done = text.replace("| ⬜ | T01", "| ✅ | T01");
	assert.deepStrictEqual(optionsLine(done, parse(done).tasks), "--max-tasks 4 --effort medium");
});

test("a section declaring no Options: inherits the previous section's", () => {
	const text = `## Sprint one

Options: --max-tasks 10

| Status | ID | Task | Source |
|--------|----|------|--------|
| ✅ | T01 | a | x |

## Sprint two

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T02 | b | x |
`;
	// Last-at-or-above, not nearest-heading: sprint two declares nothing, so sprint one's stands.
	assert.deepStrictEqual(optionsLine(text, parse(text).tasks), "--max-tasks 10");
});

test("an unfilled Options: placeholder counts as absent, and does not inherit", () => {
	const text = `## Sprint one

Options: --max-tasks 10

| Status | ID | Task | Source |
|--------|----|------|--------|
| ✅ | T01 | a | x |

## Sprint two

Options: <flags>

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T02 | b | x |
`;
	// Exactly the rule `declaredBranch` already follows, asserted so the two cannot drift.
	assert.deepStrictEqual(optionsLine(text, parse(text).tasks), null);
	assert.deepStrictEqual(optionsLine("Options:  `<flags>` ", []), null);
});

test("optionsDeclarations reports every declaration in the file, with its line", () => {
	const text = `Options: --max-tasks 10

Options: <flags>

- **Options:** \`--budget 9\`
`;
	assert.deepStrictEqual(optionsDeclarations(text), [
		{ line: 1, flags: "--max-tasks 10" },
		{ line: 3, flags: null },
		{ line: 5, flags: "--budget 9" },
	]);
});

test("optionsInForce names the line the flags came from", () => {
	const text = `## Sprint one

Options: --max-tasks 10

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | a | x |
`;
	assert.deepStrictEqual(optionsInForce(text, parse(text).tasks), {
		line: 3,
		flags: "--max-tasks 10",
	});
	assert.deepStrictEqual(optionsInForce("no directives here", []), null);
});

test("a directive block joined into one paragraph is caught, not silently dropped", () => {
	// Byte-for-byte what `deno fmt --line-width 100` produces from the four bare lines it replaced.
	const text = `## Sprint

Branch: \`plan/one\` Options: --max-tasks 6 --budget 40 Verify: deno task test Verify: deno check
sprint/**/*.ts
`;
	// The damage being guarded against: the mangled form is not malformed, it is *absent*.
	const { tasks } = parse(text);
	assert.deepStrictEqual(optionsLine(text, tasks), null);
	assert.deepStrictEqual(verifyCommands(text, tasks), []);

	const bad = mangledDirectives(text);
	assert.deepStrictEqual(bad.length, 1);
	assert.deepStrictEqual(bad[0].line, 3);
	assert.ok(bad[0].why.includes("joined"));
});

test("a value wrapped onto a continuation line is caught", () => {
	const text = `## Sprint

- Verify:
  \`deno task test && deno check sprint/**/*.ts && deno lint && deno fmt --check\`
`;
	assert.deepStrictEqual(verifyCommands(text, parse(text).tasks), []); // silently gone without the check
	const bad = mangledDirectives(text);
	assert.deepStrictEqual(bad.length, 1);
	assert.deepStrictEqual(bad[0].line, 3);
	assert.ok(bad[0].why.includes("wrapped"));
});

test("a directive emptied by a wrap is caught in both bold spellings", () => {
	assert.deepStrictEqual(mangledDirectives("**Verify:**").length, 1);
	assert.deepStrictEqual(mangledDirectives("- **Branch**:").length, 1);
});

test("prose naming a directive in backticks is not read as a mangled one", () => {
	const text = `## Sprint

- **\`Branch:\`** is data, not a note — a driver reads it. Same for \`Options:\` and \`Verify:\`.
`;
	assert.deepStrictEqual(mangledDirectives(text), []);
});

test("a fenced directive block parses exactly as the bare lines do", () => {
	const rows = `
| Status | ID | Task | Source | Commit |
|--------|----|------|--------|--------|
| ⬜ | T01 | first | [01](./01-a.md) #1 | — |
`;
	const fenced = `## Sprint

\`\`\`sprint
Branch: \`plan/one\`
Options: --max-tasks 6 --budget 40
Verify: deno task test
Verify: deno check sprint/**/*.ts
\`\`\`
${rows}`;
	const bare = fenced
		.split("\n")
		.filter((l) => !l.startsWith("```"))
		.join("\n");

	for (const text of [fenced, bare]) {
		const { tasks, malformed } = parse(text);
		assert.deepStrictEqual(malformed, []);
		assert.deepStrictEqual(mangledDirectives(text), []);
		assert.deepStrictEqual(declaredBranch(text, tasks).name, "plan/one");
		assert.deepStrictEqual(optionsLine(text, tasks), "--max-tasks 6 --budget 40");
		assert.deepStrictEqual(verifyCommands(text, tasks), [
			"deno task test",
			"deno check sprint/**/*.ts",
		]);
	}
});

test("splitCells rejects a line that is not a table row", () => {
	assert.deepStrictEqual(splitCells("just prose"), null);
	assert.deepStrictEqual(splitCells("| a | b |"), ["a", "b"]);
});

test("verifyCommands accumulates every declaration, in document order", () => {
	const text = `Branch: \`plan/one\`
Verify: deno task test
Verify: \`deno check src/**/*.ts\`

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | a | x |
`;
	const { tasks } = parse(text);
	assert.deepStrictEqual(verifyCommands(text, tasks), [
		"deno task test",
		"deno check src/**/*.ts",
	]);
});

test("verifyCommands is scoped to the sprint the next task belongs to", () => {
	const text = `## Sprint one

Verify: one

| Status | ID | Task | Source |
|--------|----|------|--------|
| ✅ | T01 | a | x |

## Sprint two

Verify: two

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T02 | b | x |
`;
	const { tasks } = parse(text);
	assert.deepStrictEqual(
		verifyCommands(text, tasks),
		["one", "two"],
		"accumulating means the earlier section's command still applies, unlike Branch:",
	);
});

test("verifyCommands ignores an unfilled placeholder and an empty value", () => {
	const text = `Verify: <command>
Verify:
Verify: real

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | a | x |
`;
	const { tasks } = parse(text);
	assert.deepStrictEqual(verifyCommands(text, tasks), ["real"]);
});

test("a plan declaring no Verify: line yields an empty list, never a guessed command", () => {
	const { tasks } = parse(SPRINT);
	assert.deepStrictEqual(verifyCommands(SPRINT, tasks), []);
});

// --- light rows and Verify-slow: (SPEC §2.4) ---------------------------------

const LIGHT = `## Sprint

\`\`\`sprint
Branch: \`plan/one\`
Verify: quick
Verify-slow: e2e
Verify: lint
\`\`\`

| Status | ID | Task | Source | Verify | Commit |
|--------|----|------|--------|--------|--------|
| ⬜ | T01 | code | x | — | — |
| ⬜ | T02 | docs | x | light | — |
| ⬜ | T03 | more docs | x | Light | — |
| ⬜ | T04 | code again | x |  | — |
`;

test("the Verify cell reads as light or full, and nothing else", () => {
	const { tasks, malformed } = parse(LIGHT);
	assert.deepStrictEqual(malformed, []);
	assert.deepStrictEqual(
		tasks.map((t) => t.verify),
		["full", "light", "light", "full"],
	);
	// A table without the column is a table of full rows — every tracker written before it.
	assert.deepStrictEqual(
		parse(SPRINT).tasks.map((t) => t.verify),
		["full", "full", "full"],
	);
});

test("a Verify cell naming a command is a broken row, not a row with its own check", () => {
	for (const cell of ["pnpm test", "skip", "none", "`light`", "light (docs only)"]) {
		const { tasks, malformed } = parse(LIGHT.replace("| light |", `| ${cell} |`));
		assert.deepStrictEqual(malformed.length, 1, `${cell} must not parse`);
		assert.ok(malformed[0].why.includes("Verify cell"), malformed[0].why);
		assert.deepStrictEqual(tasks.length, 3, "the row is reported, not kept");
	}
});

test("Verify-slow: is on the same list as Verify:, in document order, and marked", () => {
	const { tasks } = parse(LIGHT);
	assert.deepStrictEqual(verifyPlan(LIGHT, tasks), [
		{ cmd: "quick", slow: false },
		{ cmd: "e2e", slow: true },
		{ cmd: "lint", slow: false },
	]);
	assert.deepStrictEqual(
		verifyCommands(LIGHT, tasks),
		["quick", "e2e", "lint"],
		"the bare list is the whole list — it is what the baseline runs",
	);
});

test("Verify-slow: takes the spellings Verify: takes, and is not read as Verify:", () => {
	const text = `- **Verify-slow:** \`a\`
**verify-slow**: b
Verify-slow: <command>

| Status | ID | Task | Source |
|--------|----|------|--------|
| ⬜ | T01 | a | x |
`;
	assert.deepStrictEqual(verifyPlan(text, parse(text).tasks), [
		{ cmd: "a", slow: true },
		{ cmd: "b", slow: true },
	]);
	assert.deepStrictEqual(mangledDirectives(text), []);
	assert.deepStrictEqual(unknownDirectives(text), []);
});

test("a reflowed Verify-slow: line is caught like any other directive", () => {
	assert.deepStrictEqual(mangledDirectives("Verify-slow:").length, 1);
	assert.deepStrictEqual(mangledDirectives("Verify: quick Verify-slow: e2e").length, 1);
	assert.deepStrictEqual(mangledDirectives("Branch: `x` Verify-slow: e2e").length, 1);
});

test("a misspelt variant of Verify: is reported, because it would be skipped", () => {
	const text = `Verify: quick
Verify-heavy: e2e
- **Verify_slow:** e2e
verify-light: lint
`;
	const bad = unknownDirectives(text);
	assert.deepStrictEqual(
		bad.map((b) => b.line),
		[2, 3, 4],
	);
	assert.ok(bad[0].why.includes("Verify-slow:"), "the message names the spelling that works");
	// ...and that is all it is for: the commands on those lines are not on the list.
	assert.deepStrictEqual(verifyCommands(text, []), ["quick"]);
});

test("prose that merely starts with the word is not a misspelt directive", () => {
	for (const line of [
		"Verify by hand: open the page and click through",
		"- Verify manually: the PDF renders",
		"`Verify-heavy:` is not a directive",
		"Re-verify-all: no",
	]) {
		assert.deepStrictEqual(unknownDirectives(line), [], line);
	}
});

test("a light row every one of whose commands is slow would be verified by nothing", () => {
	const text = `Verify-slow: e2e

| Status | ID | Task | Source | Verify |
|--------|----|------|--------|--------|
| ✅ | T01 | landed | x | light |
| ⬜ | T02 | docs | x | light |
| ⬜ | T03 | code | x | — |

Verify: quick

| Status | ID | Task | Source | Verify |
|--------|----|------|--------|--------|
| ⬜ | T04 | docs, with a quick command above it | x | light |
`;
	const problems = lightRowsUnverified(text, parse(text).tasks);
	assert.deepStrictEqual(
		problems.length,
		1,
		"only the row still to run, and only where nothing is left",
	);
	assert.ok(problems[0].includes("T02"), problems[0]);
});

test("a light row above which nothing is declared is not this check's refusal", () => {
	const text = `| Status | ID | Task | Source | Verify |
|--------|----|------|--------|--------|
| ⬜ | T01 | docs | x | light |
`;
	// "No verification command at all" is the caller's ordinary refusal, and --test-cmd may answer it.
	assert.deepStrictEqual(lightRowsUnverified(text, parse(text).tasks), []);
});

// --- the Commit column -------------------------------------------------------

test("parse carries the Commit cell, and an absent column reads as empty", () => {
	const { tasks } = parse(SPRINT);
	assert.deepStrictEqual(
		tasks.map((t) => t.commit),
		["—", "abc1234", ""],
	);
	assert.deepStrictEqual(
		[true, false].map((_, i) => commitCellEmpty(tasks[i].commit)),
		[true, false],
	);
});

test("commitCellEmpty knows the em dash and its lookalikes", () => {
	for (const cell of ["", " ", "—", "–", "-", "--"]) {
		assert.ok(commitCellEmpty(cell), `${JSON.stringify(cell)} should read as unlanded`);
	}
	assert.ok(!commitCellEmpty("abc1234"));
});

test("setCommitCell rewrites one cell and leaves the rest of the row byte for byte", () => {
	const text = `| Status | ID | Deps | Task | Source | Commit |
|--------|----|------|------|--------|--------|
| ✅ | T01 | — | keeps  its   spacing | [01](./a.md) #1 | — |
| ⬜ | T02 | T01 | b | x | — |
`;
	const out = setCommitCell(text, "T01", "deadbee");
	assert.ok(out !== null);
	assert.deepStrictEqual(
		out.split("\n")[2],
		"| ✅ | T01 | — | keeps  its   spacing | [01](./a.md) #1 | deadbee |",
	);
	assert.deepStrictEqual(
		out.split("\n")[3],
		"| ⬜ | T02 | T01 | b | x | — |",
		"other rows untouched",
	);
});

test("setCommitCell finds the column by name, wherever it sits", () => {
	const text = `| Commit | ID | Task | Source | Status |
|--------|----|------|--------|--------|
| — | T01 | a | x | ✅ |
`;
	assert.deepStrictEqual(
		setCommitCell(text, "T01", "abc")?.split("\n")[2],
		"| abc | T01 | a | x | ✅ |",
	);
});

test("setCommitCell does not disturb an escaped pipe in another cell", () => {
	const text = `| Status | ID | Task | Source | Commit |
|--------|----|------|--------|--------|
| ✅ | T01 | a \\| b | x | — |
`;
	assert.deepStrictEqual(
		setCommitCell(text, "T01", "abc")?.split("\n")[2],
		"| ✅ | T01 | a \\| b | x | abc |",
	);
});

test("setCommitCell reports nothing to do rather than rewriting the file", () => {
	const text = `| Status | ID | Task | Source | Commit |
|--------|----|------|--------|--------|
| ✅ | T01 | a | x | abc |
`;
	assert.deepStrictEqual(setCommitCell(text, "T01", "abc"), null, "already recorded");
	assert.deepStrictEqual(setCommitCell(text, "T99", "abc"), null, "no such row");
	assert.deepStrictEqual(
		setCommitCell(
			`| Status | ID | Task | Source |\n|--|--|--|--|\n| ✅ | T01 | a | x |\n`,
			"T01",
			"abc",
		),
		null,
		"no Commit column at all",
	);
});

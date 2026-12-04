/**
 * The PROGRESS.md parser — the normative format lives in ../SPEC.md §1.
 *
 * Everything here is a pure function of the file's *text*: no filesystem, no git, no `process.exit`.
 * That is deliberate. This is the component where a silent mis-read is most expensive, so it has
 * to be directly unit-testable, and it has to report problems to a caller that decides what to do
 * about them rather than exiting from inside a parse.
 *
 * The governing rule is **refuse, never guess**. Markdown is a loose container; every ambiguity
 * below is reported rather than interpreted, and a parse that yields nothing is an error — it must
 * never be mistaken for "there is nothing left to do".
 */

export type Kind = "sprint" | "backlog";

export type Task = {
	id: string;
	title: string;
	source: string;
	status: string;
	kind: Kind;
	/** Ids from the `Deps` column, in declared order — `[]` when the table has no such column. */
	deps: string[];
	/** The `Commit` cell verbatim — `""` when the table has no such column. Unfilled is `—`. */
	commit: string;
	/**
	 * What the `Verify` cell asks for (§1.4): `"light"` leaves the sprint's `Verify-slow:` commands
	 * out of this row's verification, `"full"` — the cell empty or `—`, or no such column — runs
	 * them all.
	 */
	verify: "full" | "light";
	/** 1-based line in PROGRESS.md, for error messages and for scoping directive lookups. */
	line: number;
};

/** A row that looks like a task but does not parse. Never silently skipped. */
export type Malformed = { line: number; why: string; raw: string };

/**
 * A cell that says "nothing here": the em dash the convention writes, its lookalikes, or empty.
 * Shared by `Deps` and `Commit` because a human types whichever dash their keyboard offers, and
 * neither column should read one of them as content.
 */
const NONE = new Set(["", "—", "–", "-", "--"]);

/** Status icons (SPEC §1.5), minus the variation selector that `parse()` strips. */
export const STATUS = new Set(["⬜", "🚧", "⏸", "🔒", "✅", "⏭"]);

/** Split a markdown table row into trimmed cells, honouring `\|` escapes. */
export function splitCells(line: string): string[] | null {
	const t = line.trim();
	if (!t.startsWith("|")) return null;
	return t
		.replace(/^\|/, "")
		.replace(/(?<!\\)\|$/, "")
		.split(/(?<!\\)\|/)
		.map((c) => c.replace(/\\\|/g, "|").trim());
}

/** A table's header row as `column name → index`; null if it isn't a task table's header. */
export function headerCols(cells: string[]): Record<string, number> | null {
	const cols: Record<string, number> = {};
	cells.forEach((c, i) => {
		const key = c.toLowerCase().replace(/[^a-z]/g, "");
		if (key && !(key in cols)) cols[key] = i;
	});
	return ["status", "id", "task", "source"].every((k) => k in cols) ? cols : null;
}

/**
 * Rows are read by column *name*, taken from each table's own header row, so the column order is
 * cosmetic and only the header names are load-bearing. Sprint tables are headed
 * `| Status | ID | Task | Source | Commit |`; a `Rank` column marks the backlog table, which is
 * parsed and validated but never run.
 *
 * Inside a recognised table every row must parse — a bad id, a non-bare status or a cell count
 * that disagrees with the header is reported, never skipped. The arity check is what catches an
 * unescaped `|`: the status is not pinned to a fixed column, so a stray pipe would otherwise shift
 * a row silently instead of knocking the icon out of place.
 */
export function parse(text: string): { tasks: Task[]; malformed: Malformed[] } {
	const md = text.replaceAll("️", ""); // strip the U+FE0F variation selector
	const tasks: Task[] = [];
	const malformed: Malformed[] = [];
	let header: Record<string, number> | null = null;
	let width = 0;

	md.split("\n").forEach((line, i) => {
		const cells = splitCells(line);
		if (!cells) {
			header = null; // any non-row line ends the table
			return;
		}
		const cols = headerCols(cells);
		if (cols) {
			header = cols;
			width = cells.length;
			return;
		}
		const h = header;
		if (!h || /^[\s|:-]+$/.test(line)) return; // the |---| separator, or a table we don't read
		if (cells.every((c) => !c)) return;

		const bad = (why: string) => {
			malformed.push({ line: i + 1, why, raw: line.trim() });
		};
		if (cells.length !== width) {
			bad(
				`${cells.length} cells but the header has ${width} — escape any \`|\` inside a cell as \`\\|\``,
			);
			return;
		}
		const at = (k: string) => cells[h[k]];
		if (!/^T\d+$/.test(at("id"))) {
			bad("the ID cell must be exactly a T## id (no bold, backticks or extra text)");
			return;
		}
		if (!STATUS.has(at("status"))) {
			bad("the Status cell must be the icon alone — an annotated status does this");
			return;
		}
		// `Deps` is lexed here rather than validated here: whether the ids it names exist, and
		// whether they form a cycle, is a property of the whole table (`validateDeps`). What a row
		// can be judged on alone is whether the cell holds ids at all — `T01 (after the rename)` is
		// a broken cell for the same reason an annotated status is, and the note goes in prose.
		const depCell = "deps" in h ? at("deps") : "";
		const deps = NONE.has(depCell) ? [] : depCell.split(/[\s,]+/).filter(Boolean);
		if (deps.some((d) => !/^T\d+$/.test(d))) {
			bad("the Deps cell must be ids alone (`T01 T03`, separators free), `—`, or empty");
			return;
		}
		// One word or nothing. A row may leave commands out of the sprint's list and may not name
		// any: a cell holding a command would be a row verified by something the baseline never ran.
		const verifyCell = "verify" in h ? at("verify").toLowerCase() : "";
		if (!NONE.has(verifyCell) && verifyCell !== "light") {
			bad(
				"the Verify cell must be `light`, `—`, or empty — a row cannot name commands of its own",
			);
			return;
		}
		tasks.push({
			id: at("id"),
			title: at("task"),
			source: at("source"),
			status: at("status"),
			deps,
			verify: verifyCell === "light" ? "light" : "full",
			commit: "commit" in h ? at("commit") : "",
			kind: "rank" in h ? "backlog" : "sprint",
			line: i + 1,
		});
	});

	return { tasks, malformed };
}

/**
 * Ids are permanent and unique (§3 of the convention). A duplicate additionally defeats the
 * no-progress guard — the row the driver re-reads after a task is not the row it ran — so it is a
 * refusal rather than a warning. Returns one human-readable line per duplicate.
 */
export function duplicateIds(tasks: Task[]): string[] {
	const seen = new Map<string, number>();
	const dupes: string[] = [];
	for (const t of tasks) {
		const first = seen.get(t.id);
		if (first !== undefined) dupes.push(`  ${t.id} on lines ${first} and ${t.line}`);
		else seen.set(t.id, t.line);
	}
	return dupes;
}

/**
 * The `Deps` graph checked as §1.7 requires: an entry naming an unknown id, a task depending on
 * itself, or a cycle. All three are refusals rather than warnings, and the cycle is why.
 *
 * `selectNext` would simply never pick any row inside a cycle, so a mis-declared graph would surface
 * as "nothing runnable" — which reads exactly like a sprint that finished and is waiting on a human.
 * Distinguishing "your plan is wrong" from "your plan needs you" is the whole job of §3.2 vs §3.3,
 * and a cycle silently collapses the two.
 *
 * Depending on a *backlog* row is deliberately not an error: the id exists. It can never go `✅`
 * while it sits there, so the row stays visibly gated until someone promotes it — which is the
 * honest outcome, not something to guess around.
 *
 * Returns one human-readable line per problem, like `duplicateIds`.
 */
export function validateDeps(tasks: Task[]): string[] {
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const problems: string[] = [];

	for (const t of tasks) {
		for (const d of t.deps) {
			if (d === t.id) problems.push(`  ${t.id} (line ${t.line}) depends on itself`);
			else if (!byId.has(d)) {
				problems.push(
					`  ${t.id} (line ${t.line}) depends on ${d}, which is not a task id in this file`,
				);
			}
		}
	}
	// Walking a graph with dangling edges only adds noise to what is already a refusal.
	if (problems.length) return problems;

	// Depth-first, colouring each id unseen / on-the-stack / done. `path` is carried so a cycle can
	// be *named* — "T02 → T03 → T02" is actionable where "a cycle exists" sends you hunting.
	const state = new Map<string, 1 | 2>();
	const reported = new Set<string>();
	const walk = (t: Task, path: string[]) => {
		state.set(t.id, 1);
		for (const d of t.deps) {
			if (state.get(d) === 1) {
				const cycle = [...path.slice(path.indexOf(d)), d];
				const key = [...cycle].sort().join(",");
				if (!reported.has(key)) {
					reported.add(key);
					problems.push(`  a dependency cycle: ${cycle.join(" → ")}`);
				}
			} else if (state.get(d) !== 2) {
				// Always found: a dangling id has already ended this check above.
				const dep = byId.get(d);
				if (dep) walk(dep, [...path, d]);
			}
		}
		state.set(t.id, 2);
	};
	for (const t of tasks) if (!state.has(t.id)) walk(t, [t.id]);

	return problems;
}

/**
 * The deps of `task` that are not yet `✅` — empty means it may run, given it is `⬜`.
 *
 * Split out from `selectNext` because the driver needs the *reason* as well as the answer: a sprint
 * that runs dry with `⬜` rows still gated has to say what they are waiting on, or "nothing
 * runnable" is indistinguishable from "nothing left to do" (§3.3).
 */
export function blockingDeps(task: Task, tasks: Task[]): string[] {
	if (!task.deps.length) return [];
	const status = new Map(tasks.map((t) => [t.id, t.status]));
	// An id with no row can never be satisfied. `validateDeps` refuses that before a run, but this
	// is a library function and must not answer "runnable" about a graph it cannot fully see.
	return task.deps.filter((d) => status.get(d) !== "✅");
}

/**
 * The next task the driver may run: the first row in document order that is in the sprint table, is
 * `⬜`, and whose every `Deps` entry is `✅` (§1.6). Nothing else is a candidate.
 *
 * `⏸` and `🔒` parse precisely so that they can be *seen* and counted — never selected. A sprint
 * whose tail is one of them, or whose remaining `⬜` rows are gated behind one, is "needs you"
 * rather than "complete" (§3.3). That is the whole difference between a row the driver steps over
 * and a row it refuses to read.
 *
 * Deps are what stop the sprint proceeding onto a foundation that was never laid: without them a
 * `⏸` row does not hold back the rows that need it.
 */
export function selectNext(tasks: Task[]): Task | undefined {
	return tasks.find(
		(t) => t.kind === "sprint" && t.status === "⬜" && blockingDeps(t, tasks).length === 0,
	);
}

/**
 * Match a `Key: value` directive line, tolerant of a leading bullet and of bold written either way
 * round — `**Key**: value` puts the closing marker before the colon, `**Key:** value` after it, and
 * both are what a human writes. The second form used to leave a stray `**` glued to the front of
 * the value, which a branch name silently carried into `git check-ref-format` and an `Options:`
 * line turned into a bogus positional argument.
 */
function directive(line: string, key: string): string | null {
	const m = line.match(
		new RegExp(`^\\s*(?:[-*+]\\s+)?\\*{0,2}\\s*${key}\\s*\\*{0,2}\\s*:\\s*(.+?)\\s*$`, "i"),
	);
	if (!m) return null;
	const v = m[1].startsWith("**") ? m[1].slice(2).trim() : m[1];
	return v || null;
}

/** The directive keys, as one alternation — used to match them and to spot a reflowed line. */
const KEYS = "branch|options|verify-slow|verify";

/** Same shape as `directive()`, but keeps the key and tolerates an empty value, which is the
 * evidence a formatter has been through the file. */
const DIRECTIVE_LINE = new RegExp(
	`^\\s*(?:[-*+]\\s+)?\\*{0,2}\\s*(${KEYS})\\s*\\*{0,2}\\s*:\\s*(.*?)\\s*$`,
	"i",
);

/**
 * Directive lines that a markdown formatter has reflowed (§1.2).
 *
 * `deno fmt` and `prettier --prose-wrap always` both read a run of bare directive lines as one
 * paragraph: they join it, and a value wider than the print width they wrap onto a continuation
 * line. Either way `directive()` stops matching and the declaration is dropped **silently** —
 * `Options:` and `Verify:` fall back to their defaults, so the sprint runs on the wrong ceilings
 * and the wrong verification command while looking entirely well-formed. That is exactly the
 * "guess instead of refuse" failure the format exists to prevent, which is why it is a refusal
 * (§1.7) rather than a warning.
 *
 * Fencing the block stops it happening at all; this catches the tracker written without a fence.
 * Inline code is blanked before the second key is counted, so prose *about* the format — a
 * sentence naming `` `Options:` `` the way this file's own docs do — is not read as a mangled
 * declaration.
 */
export function mangledDirectives(text: string): Malformed[] {
	const out: Malformed[] = [];
	text.split("\n").forEach((line, i) => {
		const m = line.match(DIRECTIVE_LINE);
		if (!m) return;
		const key = m[1].toLowerCase();
		const bad = (why: string) => {
			out.push({ line: i + 1, why, raw: line.trim() });
		};
		const value = (m[2].startsWith("**") ? m[2].slice(2) : m[2]).replace(/\*{2}$/, "").trim();

		if (!value) {
			bad(
				`the \`${key}\` directive has no value — a formatter has wrapped it onto the next` +
					` line, or the line is a leftover and wants deleting`,
			);
			return;
		}
		// Only the *value* is searched: the key that opened the line is not evidence of anything.
		const joined = value
			.replace(/`[^`]*`/g, " ")
			.match(new RegExp(`(?:^|\\s)(?:${KEYS})\\s*:`, "gi"));
		if (joined) {
			bad(
				`this line declares \`${key}\` and ${joined.length} more directive(s) — a formatter has` +
					` joined the block into one paragraph`,
			);
		}
	});
	return out;
}

/** A line that opens like a directive whose key is `Verify` plus a suffix: `Verify-heavy: …`. */
const VERIFY_VARIANT = /^\s*(?:[-*+]\s+)?\*{0,2}\s*(verify[-_][\w-]+)\s*\*{0,2}\s*:/i;

/**
 * Lines spelled like a variant of `Verify:` that is not one (§1.7) — `Verify-heavy:`,
 * `Verify_slow:`. The only variant is `Verify-slow:`.
 *
 * Refused for the reason a reflowed block is: such a line is not a directive, so every reader here
 * would skip it, and the command it names — the slow one, by construction — would never run while
 * the sprint looked entirely well-formed. Only the hyphen and underscore spellings are caught;
 * `Verify by hand: …` is a sentence, and prose is not this function's business.
 */
export function unknownDirectives(text: string): Malformed[] {
	const out: Malformed[] = [];
	text.split("\n").forEach((line, i) => {
		const key = line.match(VERIFY_VARIANT)?.[1];
		if (!key || key.toLowerCase() === "verify-slow") return;
		out.push({
			line: i + 1,
			why: `\`${key}:\` is not a directive — the only variant of \`Verify:\` is \`Verify-slow:\``,
			raw: line.trim(),
		});
	});
	return out;
}

/**
 * The row a directive lookup is scoped to: a file that has grown a second sprint section has two
 * `Branch:` lines, and the one that applies is the last declared at or above the row about to run.
 */
function scopeLine(tasks: Task[]): number {
	// The row that will *run*, not the first `⬜` — with `Deps` those differ, and a gated first row
	// would otherwise scope `Branch:` to a section the driver is not about to commit to.
	const target = selectNext(tasks) ?? tasks.filter((t) => t.kind === "sprint").at(-1);
	return target?.line ?? Number.MAX_SAFE_INTEGER;
}

/**
 * The sprint branch declared in PROGRESS.md — the `Branch:` line under the sprint heading (§1.2).
 * `placeholder` reports an unfilled `<branch>`, which counts as absent and must not inherit an
 * earlier section's value.
 */
export function declaredBranch(
	text: string,
	tasks: Task[],
): { name: string | null; placeholder: boolean } {
	const upto = scopeLine(tasks);
	const lines = text.split("\n");

	let found: string | null = null;
	let placeholder = false;
	for (let i = 0; i < lines.length && i + 1 <= upto; i++) {
		const raw = directive(lines[i], "branch");
		if (raw === null) continue;
		// `Branch: \`x\` — cut from master` is a sentence; the backticked name is the datum.
		const name = (raw.match(/`([^`]+)`/)?.[1] ?? raw).trim().replace(/^["']|["']$/g, "");
		placeholder = !name || /^<.*>$/.test(name);
		found = placeholder ? null : name;
	}
	return { name: found, placeholder };
}

/**
 * Every `Options:` declaration in the file, in document order, with the 1-based line it sits on.
 *
 * The whole file rather than the part in force, because a driver wants to *validate* all of them
 * before it spends anything: a typo in sprint 3's flags is a refusal now, not an exit code six
 * tasks into sprint 1. A `<placeholder>` value is kept as `flags: null` rather than dropped —
 * "declared but unfilled" resets an inherited value exactly as it does for `Branch:`, and a reader
 * that skipped the line would silently inherit instead.
 */
export function optionsDeclarations(text: string): Array<{ line: number; flags: string | null }> {
	const out: Array<{ line: number; flags: string | null }> = [];
	text.split("\n").forEach((line, i) => {
		const raw = directive(line, "options");
		if (raw === null) return;
		const flags = raw.replace(/^`(.*)`$/, "$1").trim();
		out.push({ line: i + 1, flags: !flags || /^<.*>$/.test(flags) ? null : flags });
	});
	return out;
}

/**
 * The `Options:` declaration in force for the row about to run (§1.2), with the line it was
 * declared on — which is what lets a caller say *where* a ceiling came from rather than just what
 * it is. Scoped like `Branch:`, and for the same reason: a file that has grown a second sprint
 * section declares two sets of flags, and the one that applies is the last at or above that row.
 */
export function optionsInForce(
	text: string,
	tasks: Task[],
): { line: number; flags: string } | null {
	const upto = scopeLine(tasks);
	let found: { line: number; flags: string } | null = null;
	for (const d of optionsDeclarations(text)) {
		if (d.line > upto) break;
		found = d.flags === null ? null : { line: d.line, flags: d.flags };
	}
	return found;
}

/**
 * The raw `Options:` line in force — flags the plan declares for itself, exactly as they would be
 * typed. The branch is already read out of PROGRESS.md on the grounds that it is data rather than
 * a chore; a sprint's ceilings and test command are the same kind of datum — a property of the
 * plan, not of the invocation — and re-typing them every run is how they drift from what it needs.
 *
 * Returned raw so this module stays free of any knowledge of the command line. The caller applies
 * it *under* the real command line, so a rehearsal needs no edit.
 */
export function optionsLine(text: string, tasks: Task[]): string | null {
	return optionsInForce(text, tasks)?.flags ?? null;
}

/** One verification command, and whether a `light` row leaves it out (§1.2). */
export type VerifyCommand = { cmd: string; slow: boolean };

/** Every `Verify:` and `Verify-slow:` declaration on lines 1..`upto`, in document order. */
function verifyPlanAt(text: string, upto: number): VerifyCommand[] {
	const lines = text.split("\n");
	const out: VerifyCommand[] = [];
	for (let i = 0; i < lines.length && i + 1 <= upto; i++) {
		const slow = directive(lines[i], "verify-slow");
		const raw = slow ?? directive(lines[i], "verify");
		if (raw === null) continue;
		const cmd = raw.replace(/^`(.*)`$/, "$1").trim();
		if (!cmd || /^<.*>$/.test(cmd)) continue;
		out.push({ cmd, slow: slow !== null });
	}
	return out;
}

/**
 * The verification commands in force for the row about to run (§1.2), each with whether it was
 * declared `Verify-slow:`. Unlike `Branch:` and `Options:`, these **accumulate**: every
 * declaration at or above the scoped row is kept — both kinds as one list, in document order —
 * and the driver requires all of them to exit 0.
 *
 * This is the whole list, whatever the row is marked. Which of it a `light` row postpones is the
 * caller's to work out (§2.4), because the baseline and the deadline both need the list entire.
 *
 * An empty list means the plan declared none — the caller refuses to run on that (§1.7) rather
 * than this module inventing one, because a parser that knows a shell command is a parser that
 * has started making decisions. An unfilled `<placeholder>` counts as absent, exactly as it does
 * for `Branch:`.
 */
export function verifyPlan(text: string, tasks: Task[]): VerifyCommand[] {
	return verifyPlanAt(text, scopeLine(tasks));
}

/** `verifyPlan` as bare commands — the whole list, slow ones included. */
export function verifyCommands(text: string, tasks: Task[]): string[] {
	return verifyPlan(text, tasks).map((c) => c.cmd);
}

/**
 * `light` sprint rows that would be verified by nothing (§1.7): commands are declared at or above
 * the row, and every one of them is `Verify-slow:`. One human-readable line per row, like
 * `duplicateIds`.
 *
 * It is the "no verification command" refusal reached by another route, and checked for every such
 * row that has yet to land rather than for the one about to run: the alternative is finding it
 * mid-run, with tasks already behind it. A row above which nothing at all is declared is not
 * reported here — that one is the caller's ordinary refusal, and a `--test-cmd` may yet answer it.
 */
export function lightRowsUnverified(text: string, tasks: Task[]): string[] {
	return tasks
		.filter(
			(t) => t.kind === "sprint" && t.verify === "light" && !["✅", "⏭"].includes(t.status),
		)
		.filter((t) => {
			const plan = verifyPlanAt(text, t.line);
			return plan.length > 0 && plan.every((c) => c.slow);
		})
		.map(
			(t) =>
				`  ${t.id} (line ${t.line}) is \`light\`, and every command declared for it is \`Verify-slow:\``,
		);
}

/**
 * The offsets each cell's raw content occupies in a table row, or null if the line is not one.
 *
 * `splitCells` throws the offsets away, which is right for reading and useless for writing: the
 * only way to change one cell without reflowing the row a human aligned by hand is to splice the
 * new text between the pipes that delimit it. The two must agree on how many cells a row has, so
 * this deliberately mirrors `splitCells`' rules — leading pipe required, `\|` not a delimiter, a
 * missing trailing pipe leaves the last cell running to end of line.
 */
function cellSpans(line: string): Array<[number, number]> | null {
	const first = line.indexOf("|");
	if (first < 0 || line.slice(0, first).trim() !== "") return null;

	const bars: number[] = [];
	for (let i = first; i < line.length; i++) {
		if (line[i] === "|" && line[i - 1] !== "\\") bars.push(i);
	}
	if (line.slice(bars[bars.length - 1] + 1).trim() !== "") bars.push(line.length);

	const spans: Array<[number, number]> = [];
	for (let i = 0; i + 1 < bars.length; i++) spans.push([bars[i] + 1, bars[i + 1]]);
	return spans.length ? spans : null;
}

/**
 * Write `hash` into `id`'s `Commit` cell, returning the new text — or null when there is nothing
 * to do: no such row, no `Commit` column, or the cell already says exactly that.
 *
 * This exists because **a commit cannot contain its own hash**: writing the cell changes the tree,
 * which changes the hash, so the row is filled in afterwards by whoever can see the commit — the
 * driver — rather than by the agent that made it. Everything outside the one cell is left byte for
 * byte alone.
 */
export function setCommitCell(text: string, id: string, hash: string): string | null {
	const lines = text.split("\n");
	let header: Record<string, number> | null = null;
	let width = 0;

	for (let i = 0; i < lines.length; i++) {
		const cells = splitCells(lines[i]);
		if (!cells) {
			header = null;
			continue;
		}
		const cols = headerCols(cells);
		if (cols) {
			header = cols;
			width = cells.length;
			continue;
		}
		const h = header;
		if (!h || !("commit" in h) || cells.length !== width) continue;
		if (cells[h.id].replaceAll("️", "") !== id) continue;
		if (cells[h.commit] === hash) return null;

		const spans = cellSpans(lines[i]);
		if (!spans || spans.length !== cells.length) return null;
		const [from, to] = spans[h.commit];
		lines[i] = `${lines[i].slice(0, from)} ${hash} ${lines[i].slice(to)}`;
		return lines.join("\n");
	}
	return null;
}

/** An unlanded `Commit` cell: the em dash the convention writes, its lookalikes, or nothing. */
export function commitCellEmpty(cell: string): boolean {
	return NONE.has(cell.trim());
}

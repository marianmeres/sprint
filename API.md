# API

The library export of `@marianmeres/sprint` is the tracker parser: what the driver uses to read a
`PROGRESS.md`, available to anything else that wants to read one.

```ts
import { parse, selectNext, validateDeps } from "@marianmeres/sprint";
```

Every function is a pure function of the tracker's text or of the parsed tasks. None touches the
filesystem or git, and none exits: problems come back as values for the caller to act on. The format
they read is [SPEC.md](SPEC.md) §1.

The driver itself (`sprint`, `dist/cli.js`) is a command, not an import.

Several functions take `text` and `tasks` together. Those read a **directive in force for the row
about to run**: the row `selectNext(tasks)` returns, or the last sprint row when nothing is
runnable. That scoping is what lets one tracker hold several sprint sections.

## Parsing

### `parse(text)`

Reads every task table in the file. Rows bind to column names taken from each table's own header,
so column order is free. A table with a `Rank` column is the backlog.

**Parameters:**

- `text` (string) — the content of a `PROGRESS.md`

**Returns:** `{ tasks: Task[]; malformed: Malformed[] }` — a row inside a recognised table that does
not parse is reported in `malformed`, never skipped.

**Example:**

```ts
const { tasks, malformed } = parse(readFileSync("docs/plan/PROGRESS.md", "utf8"));
if (malformed.length) throw new Error(malformed.map((m) => `${m.line}: ${m.why}`).join("\n"));
```

### `splitCells(line)`

Splits one markdown table row into trimmed cells, honouring `\|` escapes.

**Returns:** `string[] | null` — `null` when the line is not a table row.

```ts
splitCells("| ⬜ | T01 | a \\| b |"); // ["⬜", "T01", "a | b"]
```

### `headerCols(cells)`

Maps a header row to `column name → index`. Names are lower-cased with non-letters removed.

**Returns:** `Record<string, number> | null` — `null` unless the header has `Status`, `ID`, `Task`
and `Source`.

```ts
headerCols(["Status", "ID", "Task", "Source"]); // { status: 0, id: 1, task: 2, source: 3 }
```

## Choosing a row

### `selectNext(tasks)`

The next row a driver may run: the first row in document order that is in a sprint table, is `⬜`,
and whose every `Deps` entry is `✅`.

**Returns:** `Task | undefined`

```ts
const next = selectNext(tasks);
if (!next) console.log("nothing runnable");
```

### `blockingDeps(task, tasks)`

The ids in `task.deps` that are not yet `✅`. An empty array means a `⬜` row may run.

**Returns:** `string[]`

```ts
blockingDeps(tasks[2], tasks); // ["T02"]
```

## Validation

Each returns one human-readable line (or one `Malformed`) per problem, and an empty array when
there is none. A driver refuses to start on any of them.

### `duplicateIds(tasks)`

Ids that appear on more than one row.

**Returns:** `string[]`

### `validateDeps(tasks)`

`Deps` entries naming an unknown id, a row depending on itself, and dependency cycles.

**Returns:** `string[]`

```ts
const problems = [...duplicateIds(tasks), ...validateDeps(tasks)];
```

### `mangledDirectives(text)`

Directive lines a markdown formatter has reflowed: a line declaring a second directive inside its
value, or a directive with no value at all.

**Returns:** `Malformed[]`

### `unknownDirectives(text)`

Lines spelled like a variant of `Verify:` that is not one, such as `Verify-heavy:`. The only variant
is `Verify-slow:`.

**Returns:** `Malformed[]`

### `lightRowsUnverified(text, tasks)`

`light` sprint rows that would be verified by nothing, because every command declared at or above
them is `Verify-slow:`.

**Returns:** `string[]`

## Directives

### `declaredBranch(text, tasks)`

The `Branch:` declaration in force.

**Returns:** `{ name: string | null; placeholder: boolean }` — `placeholder` is `true` for an
unfilled `<branch>`, which counts as absent.

```ts
const { name } = declaredBranch(text, tasks); // "sprint/parser"
```

### `optionsInForce(text, tasks)`

The `Options:` declaration in force, with the 1-based line it sits on.

**Returns:** `{ line: number; flags: string } | null`

### `optionsLine(text, tasks)`

The same declaration as the raw flags string.

**Returns:** `string | null`

```ts
optionsLine(text, tasks); // "--max-tasks 6 --budget 40"
```

### `optionsDeclarations(text)`

Every `Options:` declaration in the file, in document order, so all of them can be validated before
a run starts.

**Returns:** `Array<{ line: number; flags: string | null }>` — `flags` is `null` for an unfilled
`<placeholder>`.

### `verifyPlan(text, tasks)`

The verification commands in force. Unlike `Branch:` and `Options:`, these accumulate: every
`Verify:` and `Verify-slow:` line at or above the row, in document order.

**Returns:** `VerifyCommand[]` — empty when the plan declares none.

```ts
verifyPlan(text, tasks);
// [{ cmd: "npm test", slow: false }, { cmd: "npm run e2e", slow: true }]
```

### `verifyCommands(text, tasks)`

`verifyPlan` as bare command strings, slow ones included.

**Returns:** `string[]`

## Commit cells

### `setCommitCell(text, id, hash)`

Writes `hash` into the `Commit` cell of row `id` and returns the new text. Everything outside that
one cell is left byte for byte alone.

**Returns:** `string | null` — `null` when there is nothing to do: no such row, no `Commit` column,
or the cell already holds that hash.

```ts
const updated = setCommitCell(text, "T01", "a1b2c3d");
if (updated) writeFileSync(path, updated);
```

### `commitCellEmpty(cell)`

Whether a `Commit` cell is unfilled: an em dash, one of its lookalikes, or empty.

**Returns:** `boolean`

## Types

### `Task`

```ts
type Task = {
	id: string; // "T01"
	title: string;
	source: string;
	status: string; // one of STATUS
	kind: Kind;
	deps: string[]; // ids from the Deps column, [] when there is none
	commit: string; // the Commit cell verbatim, "" when there is no such column
	verify: "full" | "light";
	line: number; // 1-based line in the file
};
```

### `Kind`

```ts
type Kind = "sprint" | "backlog";
```

### `Malformed`

```ts
type Malformed = { line: number; why: string; raw: string };
```

### `VerifyCommand`

```ts
type VerifyCommand = { cmd: string; slow: boolean };
```

## Constants

### `STATUS`

`Set<string>` — the status icons a row may carry: `⬜` `🚧` `⏸` `🔒` `✅` `⏭`. `parse()` strips the
emoji variation selector, so `⏸️` in a file is `⏸` here.

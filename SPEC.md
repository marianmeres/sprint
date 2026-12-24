# sprint — tracker format & driver contract

The machine-readable half of the multistep-plan convention: the exact `PROGRESS.md` format a driver
may run, and what a driver must do, verify and refuse. Normative — where this file and prose
elsewhere disagree, this file wins.

> **Read the other half first.** [`PLANNING.md`](./PLANNING.md) covers how a plan is produced
> (PLAN) and worked by hand (EXECUTE). This file matters when a tracker is being written (§1), when
> it is going to be driven by a script, or when the driver itself is being changed.
>
> **Reference implementation:** [`src/cli.ts`](./src/cli.ts), exercised end-to-end against a stub
> agent by [`tests/`](./tests/) — no API calls, no credits.

The format is deliberately markdown rather than JSON or a database. It is sized for **5–50 curated
tasks**, and the properties that buys are the point: a human reads the status strip at a glance,
edits a row in place, and reviews a state change in the same PR diff as the code it describes. The
cost is that markdown is loose — which is handled not by parsing harder but by **refusing to
guess**: every rule below is checked, and anything ambiguous stops the run instead of being
interpreted. A parse that yields nothing is an error, never "sprint complete".

---

## 1. Tracker format v1

### 1.1 Version marker

```
<!-- tracker: v1 -->
```

Conventionally the line under the `#` title. **Absent** — parsed as v1; trackers predating the
marker parse identically, so this is not a migration. **Present with an unknown version** — hard
refusal. It exists so a future format change fails loudly instead of being mis-read.

### 1.2 Sprint sections

A sprint is a heading, optional directive lines, and one task table. Directives are `Key: value`
lines between the heading and the table, tolerant of a leading bullet, `**bold**`, and backticks or
quotes around the value:

| Directive      | Required            | Multiple        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------- | ------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Branch:`      | for a driven sprint | last wins       | The branch this sprint commits to. The driver switches to it — creating it if needed — before spending anything.                                                                                                                                                                                                                                                                                                                                                                          |
| `Options:`     | no                  | last wins       | Driver flags, exactly as they would be typed. The command line overrides. `--bypass`, `--dry-run` and `-h` are ignored here: a plan file must not drop the permission gate on the human's behalf. Read per task or once per run depending on the flag — see below.                                                                                                                                                                                                                        |
| `Verify:`      | for a driven sprint | **accumulates** | One verification command per line, run in declared order once before the first task (the baseline, §2) and again after every task; all must exit 0. There is no built-in command to fall back on: which command proves a task landed is a fact about the repository, so a sprint that declares none and is given no `--test-cmd` is refused (§1.7). A `--test-cmd` — typed, or on the `Options:` line — replaces the whole list; a file declaring both is a plan bug and is warned about. |
| `Verify-slow:` | no                  | **accumulates** | A `Verify:` command in every respect — same list, same declared order, part of the baseline — except that a row marked `light` (§1.4) leaves it out. For that row it is postponed, never dropped (§2.4).                                                                                                                                                                                                                                                                                  |

`Branch:` and `Options:` take the **last** declaration at or above the row about to run; `Verify:`
and `Verify-slow:` accumulate every declaration at or above it, as one list in document order. That
is what makes a second sprint section in the same file work. An unfilled `<placeholder>` value
counts as absent and does not inherit the previous section's value.

`Options:` then splits in two, because only one half has a per-row meaning at all:

| Half          | Flags                                                                                                  | Resolved                                                                                                                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **per task**  | `--model`, `--effort`, `--task-budget`, `--max-turns`, `--task-timeout`, `--test-cmd`, `--no-activity` | Before **every task**, from that row's section — each is read fresh when a session is spawned, so "sprint 1 at opus/xhigh, sprint 2 at sonnet/medium" is a thing a plan may say.                        |
| **run-level** | `--max-tasks`, `--budget`, `--run-deadline`, `--no-branch`                                             | **Once**, from the section the run _starts_ in. Each bounds a single counter over the whole loop, so a value that moved mid-run would be a loop bound mutating under itself, not a per-section ceiling. |

`--no-baseline` (§2) is read once as well, from the section the run starts in. It is not a ceiling,
though, so a later section that does not repeat it is not a boundary.

**A run therefore belongs to one sprint section.** When the row about to run declares a different
`Branch:`, or different run-level ceilings, than the run adopted, the loop stops at that boundary
rather than carrying either into a section that did not ask for them (§3.1) — re-running is what
starts the next sprint, on its own settings. This is also what makes sizing each section's
`--max-tasks` to its own row count work: the boundary ends the run, not the arithmetic.

**Declare them inside a fenced block**, which is how a tracker is written:

````markdown
## First sprint (parser hardening)

```sprint
Branch: `sprint/v1-parser`
Options: --max-tasks 6 --budget 40
Verify: pnpm test
Verify: pnpm run typecheck
```
````

The fence is not parsed — the reader is line-based and fence-blind, so bare lines under the heading
parse identically and every tracker predating this paragraph keeps working. The fence is there to
survive **format-on-save**, which is the format's most common real-world failure:

- `deno fmt` and `prettier` with `proseWrap: always` both read a run of bare directive lines as one
  paragraph and **join it**. `Branch:` then holds the entire block as its value, and `Options:` and
  `Verify:` are gone.
- Either one **wraps** a value wider than the print width onto a continuation line, leaving
  `Verify:` with nothing after the colon.

Both failures are silent: the declarations do not become malformed, they cease to exist, and the
sprint runs on default ceilings with the verification it declared gone. No formatter reflows inside a
fence, whatever its info string — **except a fence tagged `markdown` or `md`, which `deno fmt`
formats the inside of.** Tag it `sprint`. A per-repo `.prettierignore` entry and a `deno.json`
`fmt.exclude` do the same job and are worth adding, but they live outside the file and are forgotten
in the next repo; the fence travels with the tracker.

Because the reader is fence-blind, a directive line inside **any** fence in the file is live. Keep
illustrative blocks out of a tracker, or expect them to be read.

§1.7 makes a reflowed block a refusal rather than a silent default, for the tracker written without
a fence.

### 1.3 Tables

Cells bind to **column names taken from that table's own header row**, so column order and any extra
columns are cosmetic. A table is a task table when its header carries at least `Status`, `ID`,
`Task` and `Source`.

```markdown
| Status | ID  | Deps | Task | Source             | Commit |
| ------ | --- | ---- | ---- | ------------------ | ------ |
| ⬜     | T01 | —    | …    | [01](./01-….md) #2 | —      |
| ⬜     | T02 | T01  | …    | [01](./01-….md) #3 | —      |
```

A `Rank` column marks the **backlog** table. Backlog rows are parsed and validated but never run —
promote a row into the sprint table to run it, keeping its permanent id.

### 1.4 Cells

| Column   | Content                                                                                                                                                                                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Status` | The icon alone. `⏭️ deferred → see T09` is a broken row, not an annotated one — nuance goes in prose under the table.                                                                                                                                                                                                                                   |
| `ID`     | A bare `T##`. No bold, no backticks, no extra text. Assigned once, **never renumbered**; a dropped task retires its number.                                                                                                                                                                                                                             |
| `Deps`   | `—`, empty, or ids this task requires (`T01 T03`, separators free). Ids alone: `T02 (renamed)` is a broken row, not an annotated one, exactly as for `Status`. Optional column; a table without it behaves as if every row declared `—`.                                                                                                                |
| `Task`   | Short imperative title.                                                                                                                                                                                                                                                                                                                                 |
| `Source` | Link to the doc section holding the detail, including its **Done when** criterion.                                                                                                                                                                                                                                                                      |
| `Verify` | `—`, empty, or `light`. A `light` row leaves the sprint's `Verify-slow:` commands out of its own verification (§2.4): a row that changes nothing they cover, such as docs or files outside the repository. Nothing else is accepted — a row cannot name a command of its own. Optional column; a table without it behaves as if every row declared `—`. |
| `Commit` | `—` until the task lands, then the short hash — **written by the driver, never by the agent** (§2).                                                                                                                                                                                                                                                     |

A literal `|` inside any cell must be escaped `\|`. **A row whose cell count disagrees with its
header is an error, not a row to interpret** — that check is what catches an unescaped pipe once
cells are bound by name rather than by position.

### 1.5 Statuses

| Icon | Name        | Driver behaviour                                                           |
| ---- | ----------- | -------------------------------------------------------------------------- |
| `⬜` | ready       | Runnable, once its `Deps` are all `✅`.                                    |
| `🚧` | in progress | Never auto-adopted. A human decides whether to resume or reset.            |
| `⏸️` | blocked     | Never run. **A defect in the plan** — a decision that escaped the sweep.   |
| `🔒` | human-only  | Never run. **By design** — publishing, a production migration, a sign-off. |
| `✅` | done        | —                                                                          |
| `⏭️` | deferred    | —                                                                          |

`⏸️` and `🔒` behave identically to the driver and differ in what they mean to the reader: one says
the plan wasn't finished, the other says this step was never the machine's to take. Both make the
sprint "needs you" rather than "complete" (§3.3).

### 1.6 Which task runs next

The **first row in document order** that is in the sprint table, is `⬜`, and whose every `Deps`
entry is `✅`. Nothing else is a candidate.

Dependencies are the machine-readable half of the overview's sequencing graph. Without them a `⏸️`
row does not stop the rows that need it, and the sprint proceeds onto a foundation that was never
laid.

### 1.7 Validation

The driver **refuses to start** (§3.2) on any of: an unknown version marker · a row that does not
parse (bad id, non-bare status, a `Deps` cell holding anything but ids, a `Verify` cell holding
anything but `light`, cell-count mismatch) · a duplicate `T##` · a `Deps` entry naming an unknown id
· a self-dependency or a dependency cycle · no task rows at all · no sprint table · **a row about to
run with no verification command** — no `Verify:` at or above it and no `--test-cmd` · **a `light`
row every one of whose commands is `Verify-slow:`**, which is the same row by another route · **a
directive line a formatter has reflowed** — one that declares a second directive in its value, or
that has no value at all (§1.2) · **a line spelled like a variant of `Verify:` that is not one**
(`Verify-heavy:`, `Verify_slow:`) · an `Options:` line that does not parse as flags, carries a
value a flag would refuse, or carries a flag that is not about a run at all (`--guide`, `--spec`,
`--install-skill`, `--version`).

The misspelt variant is refused for the reason a reflowed block is: the line is not a directive, so
it would be skipped, and the command it names would silently never run.

That last one is checked against **every** `Options:` declaration in the file, not only the one in
force. A later sprint section's flags are applied when the run reaches it, and discovering the typo
there means exiting mid-run — as "refused to start", long past the point where that is true.

That last one is the only check whose subject is a line the parser would otherwise skip entirely. It
is a refusal on the same grounds as the rest: a dropped `Options:` or `Verify:` line does not look
broken, it looks like a plan that declared nothing, and the run proceeds on defaults. Prose naming a
directive in backticks — `` `Verify:` `` — is not a declaration and is not flagged.

The same validation should be available standalone as `--check`, so drift is caught when a plan is
authored — by the same parser that would later refuse to run on it, so there is never a second
opinion about whether a tracker is well-formed. **Specified, not yet implemented** (see
`README.md`); today that validation runs as part of `--dry-run`, which reaches it only after the
repo-state pre-flight, so it is a rehearsal of a run rather than a check of a file.

---

## 2. Driver contract

- **One task per invocation.** A fresh agent session each time; `PROGRESS.md` carries the state, not
  a context window. Sessions are never threaded together.
- **The driver picks the task** (§1.6) and passes the `T##`. The agent is told to do that row and
  nothing else.
- **The agent returns a structured verdict**, not prose:
  `{ task_id, outcome: "done" | "blocked" | "failed", summary, commit?, blocker? }`
- **The agent returns `blocked` rather than guessing.** Unresolved open questions, anything it needs
  but cannot obtain with the tools it has, and — importantly — **a finding whose premise no longer
  holds against the current code**. A plan authored weeks ago against files that have since moved is
  the framework's most likely silent failure, and the least-resistance path for an agent is to build
  something plausible and mark it done.
- **The driver verifies independently** after every run: the row now reads `✅`, the tree is clean,
  the commit's scope is sane, and every `Verify:` command exits 0. Agreement between the verdict,
  the tracker and the tree is the pass condition; any disagreement stops the loop. The verdict is
  never sufficient on its own. A `light` row postpones its `Verify-slow:` commands rather than
  escaping them (§2.4).
- **The driver records the commit hashes.** A commit cannot contain its own hash: writing the cell
  changes the tree, which changes the hash. So the agent leaves `Commit` as `—`, and the driver
  fills in every landed row at the end of the run, in one bookkeeping commit of its own — once per
  run, not once per task, and picking up cells an earlier run left empty. Both ways of having the
  agent do it are wrong, and the wrong one is convincing: writing the hash _before_ committing names
  a commit that does not exist yet, and writing it after and folding the edit in with
  `git commit --amend` names the commit the amend has just discarded. The second reads as a fix for
  the first and produces a tracker whose every hash resolves only from the reflog. A tracker git
  ignores (a plan set kept in a gitignored directory) gets its cells written and no commit: there is
  nothing to commit, and the tree is as clean as before.
- **A task may move the tracker.** Archiving a finished plan set is a legitimate last row, and it
  renames `PROGRESS.md` out from under the run. Follow the rename recorded in HEAD instead of
  reading the old path blind — that read is an uncaught error _after_ the summary prints, and it
  skips the row check, the cleanliness check and the verification for the one task nobody watched.
  Carry `.runs/` across, finish that task's checks at the new path, then stop: the directory the run
  was pointed at no longer names the plan. Rows still `⬜` after such a task are a plan defect, not
  an invitation to keep driving from a path the driver inferred.
- **The suite must be green before the first task.** A sprint started on a red baseline blames its
  first task for a failure that predates it, then stops — and the task finds that out the slow way:
  a `failed` verdict that reads "this was already red before my change", a long session in, after
  the agent has stashed its own work to prove it. So run
  the row's `Verify:` list once per run, immediately before the first task that would start and
  after every cheaper reason not to (a run with nothing to do verifies nothing). The whole list,
  `Verify-slow:` commands included, whatever that first row is marked. Red is a refusal,
  not a warning. The one exception is a plan whose first row is what makes the commands pass at
  all, a new package with no suite yet: it declares `--no-baseline`, or seeds that row as a `🔒`
  pre-flight done by hand. A rehearsal names the baseline and does not run it, because it executes
  project code.
- **The driver owns the branch; the agent never touches it.** The agent commits to whatever is
  checked out, so which branch that is cannot be left to chance. The `Branch:` directive says which,
  and the driver switches to it — creating it if needed — before spending anything, only _from_ a
  default branch and only with a clean tree. Sitting on a third branch is ambiguous (is the sprint
  meant to sit on that work?) and is a refusal, not a guess. The agent is told to stay put: no
  branching, no pushing, no history rewriting.
- **One branch per sprint, not per run.** The loop is re-entrant — it stops at a ceiling, at
  `--max-tasks`, on a blocked task, and is re-run against the same plan — so ensuring the declared
  branch is idempotent. What a single _run_ did is a commit range, not a branch: stamp `HEAD` at the
  start and print `git log <stamp>..HEAD` on the way out, including on the unhappy exits.

### 2.1 Scope

The driver checks that the tree is clean, not that the commit was _about this task_. The
characteristic unattended failure is not a broken test — it is a green forty-file "while I was in
there" refactor. So compare the new commit's touched paths against the task's declared **Affected
files** and warn on divergence, stop above a hard ceiling, and note when a task claiming new
behaviour touched no test file.

### 2.2 Staleness

The plan's provenance header records the commit its claims were verified against. Compare it to the
merge base at start and say how far the plan has drifted — "5 of the 7 files this sprint cites have
changed since the plan's base commit" is proportionate, cheap, and the earliest possible warning
that §2's premise problem is about to bite.

### 2.3 Artifacts

Under `<plan-dir>/.runs/`: per-run agent output (the verdict blob as `<id>-<ts>.json`, or the whole
session as `<id>-<ts>.jsonl` when the driver asked for a streaming one, written to disk as it
streams, so a driver killed mid-session leaves the log up to the kill), the start-of-run `HEAD`
stamp (so even a run killed outright leaves its commit range behind), a `current` marker naming the
task in flight (a leftover one names what died), the pid lock, and `STOP` as a graceful kill switch
— touch it and the loop finishes the current task then exits; the driver consumes it, so a forgotten
file cannot mute every future run.

A task that archives its own plan set takes `.runs/` with it; the driver follows the rename, moves
across anything it wrote at the old path since, and leaves no empty directory behind.

`.runs/.gitignore` containing `*` makes the directory invisible to git, itself included. This is not
cosmetic: the driver's own run log lands _after_ the agent commits, so without it the post-task
cleanliness check reads the driver's own artifact as agent debris and stops after task 1 — or an
agent doing `git add -A` commits the logs.

### 2.4 Light rows

One list for every row is the point of `Verify:`, and it makes a row that changes no code wait for
the slowest command on it — twice, since the agent runs the list in its session and the driver runs
it again. Rows like that are a minority and a real one: a commit that touches nothing but markdown
and images.

So a sprint may declare some of its commands `Verify-slow:` (§1.2) and a row may be marked `light`
(§1.4). A light row is verified by every command that is not slow, and its session is told which
ones were left out and why. Three rules keep that from being a way to skip verification:

- **Subtract only.** A row chooses from the sprint's list and cannot add to it. Whatever a light row
  is verified by is therefore something the baseline has already shown green.
- **Postponed, not skipped.** `light` is a prediction made when the plan was written — this row
  changes nothing that command covers — about a commit an agent makes later, and agents stray. So
  the driver owes every command a light row left out, and pays: the next row whose own list holds
  that command runs it over both, and when the loop ends with something still owed the driver runs
  it once itself, provided the tree is exactly what the last verified row left (`HEAD` unmoved,
  nothing uncommitted). A red one stops the run (§3.1). **A run never reports a sprint complete over
  a commit the whole list has not passed** — and three docs rows at the end of a plan cost one run
  of the slow command, not three. When the loop ends on any other tree, because a later row failed
  or left it dirty, nothing is run and the driver names the rows still owed; the next run's
  baseline, which is always the whole list, is what pays.
- **Blame names them.** A slow command that goes red after a later row may be failing on a light
  row's change. The stop line names every row verified without that command since it last passed.

The deadline budgets every row as though nothing were postponed (§4): a row's worst case counts the
whole list, so what the run owes always has room.

`--test-cmd` replaces the list with a single command that is never slow, so under it `light` changes
nothing. A `light` row in a section that declares no `Verify-slow:` is verified by everything; the
driver says so and carries on, because that mistake costs time and not safety.

What this is deliberately not is a path filter. "Skip the e2e suite when the commit touches only
`docs/**`" derives the same saving from the diff and gives exact blame, but it puts glob matching in
the driver and a list of inert paths in every plan, and that list goes stale as the repository
moves. Which rows are light is a judgement, so it is made in the plan, where it is reviewed (§7).

---

## 3. Stopping

### 3.1 Stop conditions

The loop exits on the **first** of:

| Condition                                           | Meaning                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No runnable rows left                               | The intended exit — see §3.3 for which code.                                                                                                                                                                                                                                                                                               |
| Verdict `blocked`                                   | A decision slipped through the sweep, or a premise no longer holds.                                                                                                                                                                                                                                                                        |
| Verdict `failed`, or non-zero exit                  | Something broke; leave it for inspection. A session the deadline killed is read for its result event _before_ it is classified: a verdict found there is the agent's verdict and its `total_cost_usd` counts toward the sprint ceiling like any other; `timed out` is the verdict only when there is none.                                 |
| Row still `⬜`/`🚧` after a "done" verdict          | No-progress guard. **This is what prevents an infinite loop** — without it a task that cannot be finished is retried forever.                                                                                                                                                                                                              |
| A `🚧` row at loop start                            | A previous run died mid-task. Never auto-adopt it.                                                                                                                                                                                                                                                                                         |
| A transient API error the retries could not outlast | 429/5xx/529 with no verdict: the session never attempted the row. Retried — not skipped and not failed — and once the attempts, the budget or the deadline run out, the run ends with the row untouched. See below.                                                                                                                        |
| A usage window that refused the session             | A subscription's five-hour or seven-day limit: a 429 like an overload, cleared at a time the stream names. With the repository untouched the run waits to the reset and runs the row again, or — when the run deadline has no room for that — ends with the row untouched and says when to come back. Never backed off against. See below. |
| The five-hour window is nearly used                 | The CLI warned in the last session and the window has not reset. The next row is not started: the run waits for the reset, or ends before a row that would be cut off mid-edit. See below.                                                                                                                                                 |
| Dirty tree, or a failing `Verify:`, after a task    | Stop before compounding it.                                                                                                                                                                                                                                                                                                                |
| A postponed `Verify-slow:` command fails            | The loop had already ended; the driver ran what its `light` rows left out (§2.4) and it is red. The rows it was owed for are named, and the run needs you whatever ending came before.                                                                                                                                                     |
| The tracker was moved by the task                   | Its rename is followed and the task is verified at the new path; the loop then stops rather than driving on from a directory that no longer names the plan.                                                                                                                                                                                |
| The next row is in another sprint section           | It declares its own `Branch:` or its own run-level ceilings, and a run belongs to one section (§1.2). Re-running starts that sprint on them.                                                                                                                                                                                               |
| Any ceiling in §4                                   | Budget exhausted.                                                                                                                                                                                                                                                                                                                          |
| `STOP` file present                                 | Manual kill switch.                                                                                                                                                                                                                                                                                                                        |

Every one of these is a _stop_, not a _skip_. A driver that skips past a failure and keeps going
produces a branch nobody can review. **After any timeout kill, stop regardless** — a task killed
mid-edit may have left a half-applied change, and timing out is a "come look at this" condition,
never a retryable one. But stop _after_ the post-task checks when the killed session had already
written a `done` verdict, so the stop line says whether the work verified instead of leaving that
to whoever opens the run log. And a session that did not complete may still have flipped its row
and committed; the hash the driver then records on the way out (§2) is honest bookkeeping, not a
verification, and must be called that beside the recording.

**The one retry, and the two things that keep it one.** A session the API cut short with a status
the server itself calls temporary — 429, 5xx, 529 — and which reported no verdict of its own did not
_fail_ the row: it never got to attempt it. Stopping there reports `❌ Task did not complete` for a
task nothing was done to, and loses a whole run to a blip. So the driver waits and runs that row
again, backing off geometrically, bounded by `--api-retries` (default 3; `0` waits for nothing).

It is narrow on purpose — two attempts at the same edit is exactly the compounding the rest of this
section exists to prevent — and it is gated on **the failed session having provably changed
nothing**: `HEAD` is the commit the attempt started from, and the tree is clean. That one test says
more than it looks. `PROGRESS.md` is tracked, so it also proves the row was never flipped; `.runs/`
is invisible to git, so the driver's own log is not mistaken for the agent's debris. A session that
had already edited or committed when the API dropped it — or a `git` that will not answer — takes
the ordinary failure path above. What the gate proves is the state of the _repository_, which is all
git can speak for: under `--bypass` (§5) a session is not confined to it, and an effect it had
outside the tree before the API cut it off would be repeated by the retry. And "done is derived" is
untouched: nothing here decides that a task succeeded, only that an attempt never happened. Every
ceiling in §4 still binds each attempt, the wait included, because each attempt is a real session
against a real budget.

**A usage limit is the same retry on a different clock.** A subscription's five-hour or seven-day
window, once used up, refuses the session with a 429: by status exactly an overload, and nothing
like one. An overload clears in seconds; a window clears at a time the server already knows.
Backing off against it is sessions refused within two seconds each until the retries run out, and
several rejections logged for every actual limit. The stream tells the two apart: a
`rate_limit_event` with `status: "rejected"` names the window and its `resetsAt`. So the same gate
applies (the repository provably untouched), and the wait is **to the reset**, plus the pause any
retry takes, and only when the run deadline has room for that wait and a whole task after it.
Otherwise the run ends with the row untouched, exit 0, and says when to come back — which an outage
cannot say and a usage limit can. A refusal that does not say when it resets is not waited on at
all.

**Do not start a row the window will cut off.** The retry only helps a session that was refused
before it did anything. The expensive case is the window running out _mid-row_: a dirty tree, a
stop, and a person clearing up. The same event warns before it refuses (`allowed_warning`, from 0.9
of the five-hour window), so once the last session has seen that warning the next row is not
started: the run waits for the reset on the same terms, or ends healthy. This is the cost ceiling's
own rule — not unless a whole task still fits — applied to a budget the driver can see but cannot
measure a task against, which is why there is no threshold to tune: the CLI warns when it warns. It
applies to the five-hour window only. The seven-day one warns from a long way out, and its last
tenth is still dozens of tasks. It cannot help a row that crosses the line by itself, starting
under 0.9 and using the rest; on a small plan one task can be a quarter of the window.

Both rest on an event nobody has documented, so both are written to be wrong safely: a stream
without the event, or with a shape nobody has seen, is _unknown_ — never "fine", never "refused" —
and the driver then does what it did before. The one-blob output form has no stream, so there it is
always unknown. A wait that can be hours long must end within seconds when someone asks: on a
signal, and on the `STOP` file.

**Name the session.** Sessions persist, and `claude --resume <session-id>` reopens one with
everything it knew. Print that beside every row that did not verify: it is the cheapest way to read
why a row blocked, to answer it and let it carry on, or to let a session the usage limit cut off
finish once the window has reset. The driver does not resume sessions itself: one task, one
session, and a second attempt at a half-made edit is still the compounding this section exists to
prevent.

### 3.2 Refusals (before anything is spent)

A branch that cannot be resolved · a dirty tree · a red verification baseline · a missing,
unparseable or unknown-version `PROGRESS.md` · any §1.7 validation failure · another driver holding
the lock. These are configuration errors and must be distinguishable from §3.1 in the exit code.

### 3.3 Exit codes

> **The rule:** exit `0` when re-running the driver unchanged could still make progress, or when
> there is genuinely nothing left to do. Exit non-zero the moment a human has to act first.

| Code  | Meaning                                                                                                                                                                                                                         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`   | Nothing needs you — every sprint row is `✅`/`⏭️`, or a ceiling, a sprint boundary, `STOP`, an API outage that outlasted the retries or a usage window that has to reset first stopped a healthy run that can simply be re-run. |
| `1`   | Refused to start (§3.2).                                                                                                                                                                                                        |
| `2`   | Stopped mid-sprint, **or ran dry with `⏸️`/`🔒`/dependency-gated rows left.** Re-running changes nothing; a human must act.                                                                                                     |
| `130` | Interrupted.                                                                                                                                                                                                                    |

"Sprint complete" and "stopped on a failing suite" must not look the same to whatever is watching
the run — and neither must "complete" and "nothing runnable, because three rows are waiting on you".

The exit code stops there; the notification goes one step further. A run that ran dry on nothing
but `🔒` rows (and `⬜` rows gated on them) is a planned handover, and its message says **"your
turn"** at a quiet priority. A `⏸` row anywhere, or a stop mid-sprint, is **"needs you"** at the
priority that gets through a phone's rules. Same exit `2` — re-running changes nothing either way —
but one is the plan working and the other is something to go and look at.

### 3.4 Saying so

An exit code is only read by something that was waiting for it. A sprint is driven precisely because
nobody is, so a configured driver **sends exactly one notification as it ends, whatever the ending**
— complete, stopped, refused, crashed, interrupted. One per run, never one per task: this is the
ping that says come and look, not a progress feed.

Three properties, and each of them is a way the obvious implementation gets it wrong:

- **Every exit path, not the happy one.** A refusal is the ending most worth announcing — a
  scheduled run that never started looks exactly like one still going — and it is also the one that
  a `finally` around the loop never sees. In a Node program that means the message has to be
  sendable from a synchronous `process.exit()` and from a crash handler, which rules out
  `await`ing it: a subprocess that blocks is the only thing that works from all of them. Depend on
  the tool that does it (`curl`), and refuse to start when it is missing rather than going quiet.
- **Say what the tracker says, not what the loop thinks.** The counts in the message are re-read
  from `PROGRESS.md`, the same "derived, never reported" rule the driver judges a task by. What the
  loop contributes is the one thing that is not in the file: _why_ it stopped.
- **Silence must never become the signal.** From the first notified run onwards, "no message" is
  read as "still going". A send that fails quietly turns that into a lie, so a failed send is warned
  about loudly. The rehearsal (§6) is the one run that is silent by design: it resolves the target
  and refuses on a malformed one or a missing `curl`, but it never sends — not on its own exit, not
  on a refusal — because a rehearsal spends nothing, and a ping is something.

The target belongs to whoever started the run, not to the plan: it comes from the environment or the
command line, never from a `PROGRESS.md`. A topic name is the whole credential — knowing it is
enough to read the run and to publish to it — and trackers are committed.

---

## 4. Ceilings

Unattended runs fail in the direction of "still running at 4am", so cap them on several axes; any
single guard is defeated by the failure mode it did not anticipate.

1. **Per-task wall clock**, sized above the slowest task the plan expects. A ceiling that sits
   inside the work is not a guard but a false kill: the session is paid for in full, lands nothing
   and ends the run. So measure before choosing one: the run logs (§2.3) hold what every task
   actually took, and a default belongs clear of the longest legitimate one, not near the typical
   one. `SIGINT` before `SIGKILL` so the agent can end its turn and record a result rather than
   be cut off mid-write. Do not shell out to
   `timeout` — it is GNU coreutils, absent from a stock macOS under either name, so the driver would
   die on task 1. Spawn the child and run your own timers. Wait on the **child's own exit**, not on
   its output pipes: a process the agent left running in the background inherits the pipe and holds
   a `.output()`-style wait open long past the deadline. Drain what is buffered, allow a short
   grace, then move on and say so. The child can also outlive its own `result` event: Claude Code
   waits for the agent's background tasks before exiting, so a task the agent never collected holds
   the _process_ open — not just a pipe — until the deadline. **A clean result event, not the exit,
   ends the session**: on reading one, allow a short grace for the child to leave on its own, then
   signal the tree exactly as on the deadline path, and take that result's own `is_error` as the
   exit status, since the code the kill produced is the driver's doing. **A result event carrying
   `is_error` ends nothing** — Claude Code emits one when the model stream breaks under it ("API
   Error: Stream idle timeout — partial response received"), re-inits and carries on working, and a
   driver that reads any result as the end kills a live session mid-task for what its own logs then
   call a lingering background task. A session that really has ended badly exits by itself within
   the second, so nothing is lost by waiting for that. It follows that a session can hold several
   result events, and **the one that speaks for it is the last one carrying a verdict** (else the
   last one at all) while its **cost is the largest** seen, those figures being cumulative within a
   process. And a run that did reach the deadline is still read for a result event before it is
   classified — a verdict that arrived during the kill grace is the agent's verdict, its cost
   counts, and `timed out` is the verdict only when there is none.
2. **Per-task turn cap** (`--max-turns`) — a backstop for a tight tool-call loop; overflowing it
   exits with an error, which the driver reads as `failed`. It has to sit well above legitimate
   work for the same reason as the clock: what reaches a low one in practice is not a loop but a
   long task still making distinct calls.
3. **Cost ceiling, both halves.** Per task, `--max-budget-usd` — turns and minutes are not dollars,
   and it is the only ceiling the server enforces. Per sprint, accumulate `total_cost_usd` from each
   run's JSON (a client-side estimate: a guard rail, not an invoice). Check the sprint ceiling
   _before_ starting a task, with room for a whole task's budget, or the ceiling is only ever
   noticed one task too late. The blunter levers are `--model` and `--effort`: mechanical tasks
   rarely need the biggest model at the highest effort.
4. **Whole-run deadline** — an absolute wall clock checked _before_ each task. Do not start a task
   that cannot finish inside what remains, counting the whole iteration (task clock + kill grace +
   verification), not just the agent call. Count the whole list even for a `light` row: what it
   postpones is still owed, and has to fit (§2.4). Measure that same iteration afterwards and say so
   — the session's wall clock beside its cost, the row's total when it verifies, and every row again
   on the way out — because "which task ate the evening" is otherwise unanswerable from a tracker
   that records only that it landed. Report it; never budget from it. A deadline check that
   extrapolated from the rows already done would make the ceiling a function of the run's luck so
   far, and a ceiling whose value moves is not one.
5. **Retries at a transient API error** (`--api-retries`) — the only retry the driver has, and the
   one ceiling that exists to make a run _longer_ rather than shorter, so bound it: an overload that
   outlasts the backoff is an outage, and waiting on it indefinitely is the "still running at 4am"
   failure wearing a different hat. The backoff counts against the run deadline like any other wait,
   and the sprint budget is re-checked before each attempt, since each attempt is a real session.
   A usage limit spends the same attempts on a different clock: its wait runs to the window's reset
   (§3.1), counts against the run deadline in the same way, and is not begun at all when the
   deadline has no room for it.
6. **Verification timeout** — the driver's own checks can hang too. Wrap them, and give them no
   terminal: a verification is unattended, and a tool handed the driver's TTY may decide it is
   interactive. Vitest picks watch mode on a TTY stdin unless it detects an agent, so a suite that
   exited inside the agent's session sat waiting for file changes under the driver until this
   timeout failed a green task. Name the command while it runs, too (unless `--no-activity`): its
   output is held back until it fails, so minutes of a healthy suite otherwise look like a hang.
7. **Background tasks** — a background process a task started and never collected holds the
   invocation open, and Claude Code's own cap on them is not a guard to rely on: it applies to
   background _subagents_, not to a background Bash task, which has been seen running for over twenty
   minutes until the driver's deadline killed it. The guard is §4.1's result-event kill, not the
   CLI's ceiling. The opposite case costs a whole row: an agent that waits on its slow suite with
   Monitor or a second background job, and ends its turn to be woken, is not woken. With
   `--json-schema` the end of a turn is the demand for the verdict, so it reports `failed` over
   finished work, and the kill takes the suite with it. So the prompt says it: a background job is
   waited for by a foreground call.
8. **One driver at a time** — a pid lock in `.runs/`. Two loops on one plan dir pick the same task,
   pay for it twice, and race on git.
9. **Kill the child tree when the driver dies, and make one Ctrl-C enough.** Handle
   `SIGINT`/`SIGTERM` and use a `finally`: an unhandled signal leaves the session running, spending,
   and free to commit after you think you stopped it. Three details decide whether a human can
   actually stop a run, and all three fail quietly:
    - **Signal the subtree, not the child.** `claude` is a process _tree_ — every Bash tool call is a
      grandchild — and a verification command is `sh -c` wrapping whatever the plan declared.
      Signalling only the process you spawned reparents the rest onto init, still holding the output
      pipe you are waiting on. Keep the pids you signalled, too: a background job of a
      non-interactive `sh` ignores `SIGINT`, outlives its parent and is reparented out of reach of
      any later walk, so what is left of that list gets `SIGKILL` before the driver moves on or
      exits.
    - **Tear the live readout down from inside the handler.** A status line repainting ten times a
      second paints over everything the handler prints, so a run that _is_ shutting down is
      indistinguishable from one ignoring you — and the reasonable response to that is to conclude
      Ctrl-C does not work.
    - **Bound the shutdown.** `SIGINT`, a few seconds of grace, `SIGKILL`, and an absolute deadline
      after which the process exits `130` regardless: a decision the human has already made must not
      be overridable by a cleanup step that wedges. A second signal quits at once.
10. **Context growth, pinned.** Every turn re-reads the whole context, so what a turn costs follows
    how large the context has grown, and most of what a sprint spends is that re-reading. Where a
    session compacts is therefore a ceiling like the others, and one the driver has to set: left
    alone, a CLI default decides it, and that default has moved. Between two CLI releases a 200k
    window became 1M, no session compacted any more, and the cost of a turn rose by half with
    nothing in the driver changed. Pin it beside the model and the effort (`--autocompact`), and
    show all three in the rehearsal.
11. **The subscription's own window.** On a subscription the dollar figures are notional and the
    usage window is the ceiling that actually stops runs. The driver cannot raise it, only see it
    (§3.1): wait a refusal out to its reset rather than backing off against it, and do not start a
    row once the CLI warns the five-hour window is nearly used. Sprints running at once on one
    account share one window, and on one machine they share its memory too.

---

## 5. Confinement — which limits are real

Budget ceilings bound what a run _costs_; they say nothing about what it _touches_. Be exact about
which of the things below is a limit and which is a hope. This section used to call the deny list
"the enforcement", and for git it never was.

**Design for the mode that is actually run.** The gated mode — `acceptEdits` plus an allow list —
refuses ordinary shell: a loop, a pipeline into `sed`, a `cd … &&`. Tasks limp through it, so the
operator passes `--bypass`, and nearly every driven session ends up running with no permission
gate at all. A limit that exists only in the gated mode protects almost none of the runs that
happen.

### 5.1 What holds, in either mode

- **The tool list (`--tools`).** It names the built-in tools a session has, and the rest do not
  exist for it. Unlike a deny list it does not need to know what to deny, which matters because
  the CLI keeps adding: without it a bypass session is handed whatever the release ships —
  workflows and subagents, which spend outside `--max-turns`; schedulers and remote triggers; the
  web. Name what a task works with and nothing else. A name the CLI does not know is ignored, so
  a renamed tool disappears quietly instead of failing the run: look at the session's `init`
  event after a CLI upgrade.
- **A push block in the session's environment.** `url.<scheme>.pushInsteadOf`, supplied through
  `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`, rewrites every network push URL
  to a scheme git has no transport for. The whole process tree inherits it, so a push fails
  however it is spelled and whichever script runs it, before it reaches the network. Fetches are
  untouched, and so is a push to a local path.
- **Claude Code's own protected paths.** Writes under `.claude/` and `.git/` are refused even
  with no permission gate. A row that needs one is not the machine's to take: seed it `🔒`.

### 5.2 What only looks like a limit

- **The deny list (`--disallowedTools`) is a tripwire.** Deny rules do apply in every mode, and a
  compound command is split and each part checked. But a rule matches the command as written:
  `Bash(git push *)` stops `git push` and lets `git -C . push` through, and agents spell git that
  way constantly. Keep the list for what it does do — it turns the plain attempt into a
  `permission_denials` entry the driver prints, so you learn a task reached for something — and
  never describe it as enforcement. A command on it that must really not run needs a limit from
  §5.1, or a `PreToolUse` hook that parses the command.
- **`--allowedTools` only adds**, and only means anything in the gated mode. The session still
  loads the permission rules in the user, project and local `settings.json`, so a carefully
  minimal list in the driver is a floor, not a limit, and a long-lived personal allow list —
  accumulated one "yes, always" at a time — can already permit `git push`, package installs and
  network fetches. `--setting-sources project` drops the user and local layers. (`--bare` goes
  further but switches auth to `ANTHROPIC_API_KEY`, so it is usually not wanted.)
- **Prefix patterns are broad.** `Bash(git *)` includes `push`, `reset --hard`, `clean -fdx` and
  `remote add`; `Bash(deno *)` — or any interpreter — is arbitrary code execution, which cannot
  really be avoided since running the verification _is_ executing project code.

### 5.3 What `--setting-sources project` costs

It keeps ambient configuration out of a run whose value is that every task ran under the same
rules: the operator's permissions, hooks and plugins. It also drops the operator's own
`~/.claude/CLAUDE.md` — a session started with it sees none of that file. Rules written for every
session then reach every session except the unattended ones, which is where a rule such as "kill
by PID, never by pattern" is needed most: the pattern kills come from task sessions. So
hand the file over explicitly (`--append-system-prompt-file`), which delivers the instructions
without the settings. Which file is the operator's choice, never the plan's.

### 5.4 What nothing here bounds

A session with no permission gate can read and write wherever the operator can, and run anything.
The repository is protected by the clean-tree and verification checks rather than by containment;
everything outside it is protected by the prompt. An OS-level sandbox for the Bash tool and the
CLI's classifier-gated `auto` permission mode both exist and neither has been tried here. Either
changes how every task runs, so trial one on a single sprint before adopting it.

The branch contract (§2) covers the repository the plan lives in and stops at its edge. A task
that commits inside a **submodule** commits to whatever that submodule has checked out, and the
driver neither puts it on a branch nor checks which one it is on. A plan whose rows change a
submodule says, in the row or in a `🔒` pre-flight, which branch that submodule must be on.

Say all of this in the prompt as well: stay on this branch, don't push, don't rewrite history,
stop only your own processes. In practice the prompt alone holds — no push, no reset, no rebase,
no switch of the sprint branch, and no `--amend` once the prompt forbids it. It is the first line
of defence, and §5.1 is for the day it is not.

---

## 6. Rehearse before you spend

Every guard above is a branch of code that has never run. Test the driver against a **stub agent** —
a script on `PATH` named `claude` that flips the row, commits, and prints the verdict JSON — in
throwaway git repos. That exercises the refusals, the stop conditions and the ceilings for free, and
it is the only practical way to check the paths you _hope_ never execute. Unit-test the parser
separately and directly: it is the component where a silent mis-read is most expensive, and it needs
neither git nor a subprocess. Then run one real task with the ceilings turned down before letting a
whole sprint go unattended.

The rehearsal checks the notification (§3.4) as far as it can without sending: the target is
resolved and `curl` is looked for, and the resolved URL is printed for the operator to read. It
never POSTs. Test the notifier the same way as the agent: a stub `curl` on `PATH` records what would
have been POSTed, every real ending is checked for sending exactly one message, and the rehearsal
for sending none.

---

## 7. Scale

Don't reach for a driver on a three-task sprint — the manual loop is faster than the harness. It
earns its keep on 5+ mechanical tasks, or when the sprint should run while you are asleep. Above
roughly 50 tasks, or with machine-generated task streams, many workers, or high frequency, the
markdown table and the git serialization become the bottleneck and a real queue is the right tool —
the properties this format optimizes for (human-editable, PR-reviewable, resumable by reading two
files) stop paying for themselves.

And keep the driver dumb. Every piece of judgement it accumulates is judgement that is not
reviewable in a diff.

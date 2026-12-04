# Planning a sprint — the PLAN-phase convention

A reusable convention for turning a complex, multi-step task into a **code-verified analysis + a
prioritized plan + a living progress tracker**, laid out on the filesystem so any future session (or
the human) can pick it up with full context. It is written for the agent that does the planning:
hand it this file and a topic.

> **Invoke it like:** "Please do a proper analysis of `<complex topic>` and prepare the multistep
> plan according to `PLANNING.md`." With the `sprint-plan` skill installed
> (`sprint --install-skill user`), asking for a multistep plan is enough.
>
> **Where this file comes from:** it ships with the driver, so it always matches the version that
> will run the plan. `sprint --guide` prints it, `sprint --spec` prints the contract below, and
> `sprint --install-skill` writes both beside a Claude Code skill that points at them. `sprint`
> here is the driver's command: `npx @marianmeres/sprint`, or `sprint` once it is installed.
>
> **Automating EXECUTE:** the tracker format and the driver contract are specified in
> [`SPEC.md`](./SPEC.md) and implemented by the `sprint` command. §8 below is the summary; read
> the spec's §1 before you write a tracker, and the rest when one will actually be run by a script.

---

## 0. Core idea (read this first)

Every document is **human-optimized at the top, agent-optimized below.** A busy human reads only the
intro blockquote and the ranked tables; an AI agent (or future-you) reads the detailed findings to
act with no re-discovery. Three properties make it work:

1. **Verified, not vibes.** Every technical claim cites real `file:line` and is checked against the
   actual code/system before it ships. Hallucinated or already-existing suggestions waste the
   reader's time — they must not survive.
2. **Ruthlessly prioritized.** Findings carry **Value / Effort / Risk** and are ranked. Low-value
   items are dropped, not hedged. Optimize for "what should I do first," not coverage.
3. **Resumable.** A `PROGRESS.md` tracker with status icons + a decisions log means any new
   conversation reads two files and is fully oriented.

**Scale to the task.** Don't force six documents onto a small problem. The _minimum_ viable layout
is `00-overview-and-roadmap.md` + `PROGRESS.md`. Add dimension docs only when the task genuinely has
separable areas of depth.

---

## 1. The two lifecycle phases

| Phase       | Trigger                                                                             | Produces                                                 |
| ----------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **PLAN**    | "analyze X and prepare the plan according to this file"                             | the doc set below (read-only; **no code changes**)       |
| **EXECUTE** | "do the tasks / first sprint from `<dir>/PROGRESS.md`" (often a fresh conversation) | code changes, one commit per task, `PROGRESS.md` updated |

The invocation form above triggers **PLAN only**. Never write code during PLAN unless the human
explicitly approves. EXECUTE is a separate, later step.

---

## 2. Filesystem layout

Pick a root directory `docs/<slug>/` where `<slug>` describes the task (`analysis`, `auth-refactor`,
`pg16-migration`, …). Kebab-case. In a public repository the root is `tmp/<slug>/` instead (see
"In a public repository" below). Then:

```
docs/<slug>/
├── README.md                    # index / landing page (table of the docs below)
├── 00-overview-and-roadmap.md   # synthesis: ranked master plan + the sprint + sequencing
├── 01-<dimension>.md            # deep dive per dimension/phase/subsystem (as many as needed)
├── 02-<dimension>.md
├── …
└── PROGRESS.md                  # living execution tracker (the source of truth for "where are we")
```

Decompose by **whatever axis fits the task**: dimensions (design / SQL / docs / tooling), phases
(discover → migrate → verify), subsystems, or risk areas. Number the docs `01..NN` in _recommended
reading/leverage order_. Keep each doc single-topic.

**Where a set lives, and where it goes.** A live set sits where the repository already keeps its
plans: `docs/plans/<slug>/` when there is such a directory, else `docs/<slug>/`. A finished set is
archived rather than deleted, to `docs/_archive/plans/<slug>/`: the decisions log is the record of
why the code is the way it is. Make the archiving the **last row of the sprint**, so it happens
when the work has landed and is verified like any other row: `git mv` the directory, repair the
relative links the move breaks, and update whatever the repository keeps as an index of its plans.
A driver follows the tracker across that move and then stops (`SPEC.md` §2), so nothing may come
after it.

**In a public repository the set lives under gitignored `tmp/`**, as `tmp/<slug>/` with the same
files inside, and nothing of it is ever committed. Read `tmp/<slug>/` wherever these instructions
say `docs/<slug>/`. A plan set is working material (candid findings, local absolute paths, names of
private packages). Under `docs/` it would sit in public git history for good, and in the published
tarball as well wherever the package ships its `docs/`.

- **Check the ignore before writing the first file**: `git check-ignore -q tmp/<slug>` exits 0.
  Where it doesn't, add `tmp/` to `.gitignore` first, as its own commit: a sprint starts from a
  clean tree.
- **No archiving row.** The set stays in `tmp/` when the work is done. It is never moved into
  `docs/` and never force-added (`git add -f`). A decision worth keeping is rewritten for the
  public, in the repository's own docs or in the commit message of the task that made it.
- **The driver runs a gitignored set as it is.** It writes the `Commit` cells and makes no
  bookkeeping commit (`SPEC.md` §2).
- **Public means the remote is public** (`gh repo view --json visibility`), whether or not the
  package is published. Treat a repository you cannot classify as public.

The cost is that the set exists only in that one checkout: a fresh clone or a second worktree does
not have it, and `git clean -x` deletes it.

---

## 3. Conventions (apply everywhere)

### Status icons (used in `PROGRESS.md`)

`⬜ ready` · `🚧 in progress` · `⏸️ blocked / awaiting decision` · `🔒 human-only` · `✅ done` ·
`⏭️ deferred`

**Status is the first column** of every `PROGRESS.md` table. The icons line up into one scannable
strip down the left edge, which is the question a human opens the tracker to answer.

`⏸️` and `🔒` both mean "not for the machine", and differ in whose fault that is. `⏸️` is a decision
that escaped the sweep (§4.5b) — a defect in the plan. `🔒` is a step that was never the machine's
to take: publishing, a production migration, a sign-off. Seed those `🔒` from the start rather than
discovering them at 3am.

Two kinds of row are `🔒` for a reason that is easy to miss:

- **A row that writes under `.claude/` or `.git/`** — an agent definition, a settings file, a
  submodule's `info/exclude`. Claude Code refuses those writes in an unattended session whatever
  permission mode it runs in, so the row cannot be done by a driver however simple it is.
- **A row that needs something only you can supply**: a registry token, a secret, a login. An agent
  that cannot obtain it returns `blocked`, which is the right behaviour and still ends the run.

### Task IDs

Every row in `PROGRESS.md` gets a stable `T01`, `T02`, … id in its own `ID` column. IDs are assigned
once and **never renumbered** — a task that gets deferred or dropped keeps its id and the number is
retired. Ranking lives in the row order and the backlog's `Rank` column, not in the id.

This costs nothing by hand and is what makes the tracker addressable: "do `T07`" is unambiguous in a
fresh conversation, and a driver script (§8) can key on it instead of on a title or row position.

Stable ids are also what let a row **declare its dependencies** — a `Deps` cell listing the ids a
task requires (§5.4). That is the sequencing graph of §5.2 written where a machine can read it, and
without it a `⏸️` row does not stop the rows that need it: the sprint carries on building on a
foundation nobody laid.

### Ratings

- **Value:** `high | med | low` — impact for the stated goal (e.g. "high-traffic prod").
- **Effort:** `S | M | L`.
- **Risk:** `low | med | high` — likelihood/blast-radius of getting it wrong (note
  migration/back-compat concerns).

Order tables by `(value desc, effort asc)`. **Drop `low`-value items** unless trivially cheap.

### Provenance header

Every generated doc starts with an HTML comment so its trust basis is explicit:

```
<!--
GENERATED ANALYSIS — <project / scope>
Produced <YYYY-MM-DD> by <method, e.g. multi-agent research → adversarial verify → synthesize>.
Claims verified against the codebase at commit <hash>. Planning artifact; no code was changed.
-->
```

(Get the date from the session context; get the commit with `git rev-parse --short HEAD`.)

### Editorial honesty

When a draft claim is cut or downgraded during verification, leave a one-line trace in place:
`> **Cut from the draft:** …` or
`(Downgraded from the draft's "med risk" — the assumed X does not exist.)` This shows the reader
what was deliberately removed and why.

---

## 4. PLAN phase — step by step

### 4.1 Scout (always, briefly)

Inline-explore the target enough to (a) confirm the real structure and (b) choose the decomposition
axis and doc count. Don't boil the ocean — gather just enough to write precise agent prompts / your
own outline.

### 4.2 Research each dimension

For each dimension produce a draft doc body (§5 template). Read the actual files; cite `file:line`;
quote the relevant code/SQL. Seed leads are _leads_ — verify, don't trust.

> **Production method (scale to criticality):**
>
> - **High-stakes / large:** fan it out, where your harness has subagents or multi-agent workflows
>   and the human has asked for that scale — one researcher per dimension, then an **adversarial
>   verifier** per dimension that re-checks every `file:line` and **deletes hallucinated,
>   already-existing, or low-value items**, then a synthesizer for the overview.
> - **Routine:** do it inline yourself, but still apply the verify pass (re-open cited files;
>   confirm nothing you propose already exists).

### 4.3 Adversarial verification (the trust step — do not skip on critical work)

Re-check the draft against the real system: fix/delete wrong `file:line`; delete recommendations
that **duplicate existing functionality** (say where you cut them); downgrade/delete over-engineered
or low-value items; fix any sketch SQL/code that wouldn't run; tighten the ratings to be honest.
Bias toward **fewer, higher-confidence** items.

Once the sprint table exists (§4.5), verify **the order** the same way, by walking the rows from the
top: with only the rows above it and its own `Deps` landed, can this row meet its **Done when**, and
does every `Verify:` command pass when it is finished? A plan is usually checked as a whole and
executed one row at a time, and the gap between the two is where a run stops (§4.5a).

### 4.4 Synthesize the overview (`00-overview-and-roadmap.md`)

After the dimension docs exist, write the map (§5 template): one ranked master table merging the
strongest items from every doc, **the sprint** (every runnable task in run order, shaped per §4.5a,
with the 3–5 that lead it called out), cross-cutting themes, a mermaid sequencing graph, and a
completeness check ("did any dimension miss something an adjacent doc revealed?").

### 4.5 Write `README.md` and seed `PROGRESS.md`

`README.md` is the landing page (a table of the docs). `PROGRESS.md` is seeded with all tasks at
`⬜` (each with its permanent `T##` id), a sprint table, a ranked backlog, an empty decisions log,
and the resume instructions.

### 4.5a Shape the sprint for one uninterrupted run

**Default to a single sprint holding every runnable task**, so `sprint <plan-dir>` is started once
and left to finish, overnight if need be. Every extra run needs a person: someone has to notice the
stop, re-run, and first return to a default branch if the next sprint names another `Branch:`. A
plan cut into three sprints for tidiness costs three sittings, not one. The backlog then holds only
what is deliberately _not_ scheduled; a runnable row sitting there is a row the night will not
reach.

This is a preference, not a rule. Split only when the task gives a reason worth a restart:

- **Separate review or merge units.** One sprint is one branch, and one branch is one PR. Work that
  must ship on its own, or must not wait on riskier work to merge, needs its own branch, and so its
  own run.
- **Not for a human checkpoint.** "Look at the new API before fifteen rows build on it" is a `🔒`
  review row in those rows' `Deps`, not a section boundary. The run does everything that does not
  need the review, ends waiting on it, and a re-run after you tick it `✅` does the rest.
- **Not for a cheaper model on mechanical rows.** A run ends where the next row changes `Branch:` or
  a run-level ceiling (`--max-tasks`, `--budget`, `--run-deadline`), not at every heading. Per-task
  flags (`--model`, `--effort`, …) follow the row, so a second heading that changes only those, and
  repeats the first section's run-level flags verbatim on its `Options:` line, is crossed without
  stopping.

One sprint makes the happy path unattended; it does not make the failures so. Three things decide
whether the run actually reaches the end:

1. **Size the run-level ceilings to the sprint.** The run-level defaults cover a sprint of ordinary
   size, and a sprint bigger than they cover stops at one and waits for you: exactly the
   interruption this section exists to avoid. They also bite early, because a task only starts if a
   whole task still fits: the sprint budget less one task budget, and the run deadline less one
   whole iteration (task clock + kill grace + every `Verify:` command). **`sprint -h` prints the
   current figures and what they leave.** Read them there, not from memory or from an older plan:
   they move between releases, and a number copied into a document is stale the day that happens.
   When the row count exceeds `--max-tasks`, or the rows plausibly outgrow that money or time,
   raise them on `Options:`. That is a value the defaults get wrong (§5.4).
2. **Order so an early stop still lands the most value.** A `blocked`, a `failed` or a red `Verify:`
   still ends the run. Within what `Deps` allows, run high-value, low-risk rows first and the
   riskiest last, so a stop at row 9 leaves rows 1–8 as the ones you would have picked anyway.
3. **Link rows that touch the same files.** Rows late in a long sprint were verified against the
   plan's base commit, and the rows before them move that code. Two rows editing the same files with
   no `Deps` between them are how a late row's premise goes stale, and an agent that notices returns
   `blocked`, ending the run.
4. **Make every row leave the suite green by itself.** The `Verify:` list runs after each row, not
   at the end of the sprint, so a row that necessarily breaks a command until a later row repairs
   it stops the run at that row — however correct the pair is together. The same goes for a row
   whose **Done when** needs something a later row builds. Merge the two rows, reorder them, or
   move the assertion that cannot hold yet into the row that makes it true. The walk in §4.3 is
   how you find them before the driver does.
5. **Say which branch a submodule is on.** The sprint's `Branch:` is the branch of the repository
   the plan lives in, and that is as far as a driver's branch handling reaches. A row that commits
   inside a submodule commits to whatever that submodule has checked out, which nothing switches
   and nothing checks. If rows change a submodule, name it and the branch it must be on, in the
   row or in a `🔒` pre-flight that puts it there.

### 4.5b Decision sweep (required before any automated EXECUTE)

Every task carries the "Open questions / decisions needed" from its source doc, and §6 says those
get resolved **before** code is written. Done conversation-by-conversation that's fine; run
unattended it stalls constantly. So close the loop up front:

1. Collect every open question across the dimension docs into one list for the human.
2. Get the calls in a single sitting; write each into the Decisions log with date + rationale.
3. Then set each task's seed status honestly:
    - `⬜` — no open questions, or all of them now answered in the Decisions log. **Runnable.**
    - `⏸️` — still needs a call. Not runnable; a driver skips it, a human picks it up.

A sprint where half the tasks come out `⏸️` is the plan telling you it isn't ready to be automated
yet. That's useful information, not a failure — do those by hand.

Skip this step if you'll be running EXECUTE interactively. Do not skip it and then automate.

### 4.6 Report & stop

Summarize the headline findings + the sprint's shape (and any split, with its reason), point the
human at `00-overview-and-roadmap.md`, and **wait for go/no-go**. Do not start EXECUTE.

Say how to rehearse it as well: `sprint <plan-dir> --dry-run` runs every pre-flight check, prints
the first task and the exact prompt it would get, and spends nothing (`SPEC.md` §6). It wants a
clean tree, so in a repository where the set is tracked it comes after the set is committed.

---

## 5. Document templates (copy these)

### 5.1 Dimension doc — `NN-<dimension>.md`

```
<!-- provenance header (see §3) -->

# <Dimension Title>

> 2–4 SHORT human-optimized intro paragraphs: what this area is, the single most important
> takeaway, and the headline recommendation. A busy reader reads only this.

## Summary of recommendations
| # | Recommendation | Value | Effort | Risk |
|---|----------------|-------|--------|------|
| 1 | …              | high  | S      | low  |
(ordered by value desc, effort asc; high/med value only)

## Findings & recommendations (detailed)
### 1. <name>
- **Problem / observation** — what's suboptimal and why it matters (at scale, in prod…).
- **Evidence** — concrete `file:line`; quote the code/SQL.
- **Proposed change** — precise + implementable; sketch SQL / TS signatures / API shape.
- **Done when** — the observable condition that settles it: a named test passing, a command
  exiting 0, a call site that no longer exists. One line, checkable by someone who did not write
  the finding.
- **Affected files** — exact paths.
- **Effort / Value / Risk** — + any back-compat / migration concern.
- **Implementation notes** — enough that an agent can start immediately on approval.

### 2. <name>
…

## Open questions / decisions needed
- Bullet list of anything that needs the human's call before implementation.
```

**"Done when" is not optional.** Without it the only available verification is a global one — the
suite is green, the tree is clean — which a change that is merely _adjacent_ to the intent passes
just as easily as the right one. It is also the line an executing agent is pointed at, and the line
a reviewer checks the diff against.

### 5.2 Overview / roadmap — `00-overview-and-roadmap.md`

````
<!-- provenance header -->

# <Project> — Analysis Overview & Roadmap

> 3–5 human-optimized intro paragraphs: overall health/verdict, the 2–3 things that matter
> most, and how to read the rest of docs/<slug>/.

## Top recommendations across all dimensions (ranked)
| Rank | Recommendation | Dimension (doc) | Value | Effort | Risk | Why now |
|------|----------------|-----------------|-------|--------|------|---------|
(≈12–18 rows max; merge the strongest items from every dimension doc)

(Optionally) a short note of items deliberately **omitted/deferred** as low-value, with why.

## The sprint (run order)
One sprint unless §4.5a gives a reason to split; if you split, say why here. List every runnable
row in run order. Give the 3–5 that lead it one paragraph each: why first, what it unblocks, rough
scope, which doc has the detail. Favor high-value/low-effort and anything that de-risks the goal.

## Cross-cutting themes
Patterns that showed up in multiple docs.

## Dependency / sequencing notes
```mermaid
flowchart TD
  A["T01 …"] --> B["T02 … (needs T01)"]
```
(Use the `T##` ids, and mirror every edge into the `Deps` column of `PROGRESS.md` — this graph is
for the reader, that column is what actually holds the order.)

## Completeness check
Did any dimension miss something an adjacent doc revealed? Note gaps to revisit.

Source documents: `docs/<slug>/01-….md`, `02-….md`, …
````

### 5.3 Index — `README.md`

```
# <Title> — <Project>

<1 short para: what this dir holds, when it was produced, and that it's a planning artifact
(no code changed), claims code-verified.>

**Start here:** [`00-overview-and-roadmap.md`](./00-overview-and-roadmap.md).

## Documents
| # | Doc | Scope | Headline finding |
|---|-----|-------|------------------|
| 00 | [overview-and-roadmap](./00-overview-and-roadmap.md) | synthesis + roadmap | … |
| 01 | [<dimension>](./01-<dimension>.md) | … | … |

## How it was produced
<1–2 lines on the method (e.g. research → adversarial verify → synthesize).>

> Nothing here is decided. Each doc's "Open questions / decisions needed" lists what needs your call.
```

### 5.4 Tracker — `PROGRESS.md`

This one is **normative and machine-read**: [`SPEC.md`](./SPEC.md) §1 defines it exactly, and a
driver refuses to run rather than guess at any part of it. Follow it even for a tracker you only
ever work by hand — it costs nothing and keeps the option open.

````
# Implementation Progress — <task>
<!-- tracker: v1 -->

Living tracker for acting on [`00-overview-and-roadmap.md`](./00-overview-and-roadmap.md).
A fresh conversation should read this file first, then the relevant `NN-*.md` section.

**Status legend:** ⬜ ready · 🚧 in progress · ⏸️ blocked/awaiting decision · 🔒 human-only · ✅ done · ⏭️ deferred

> Convention: one branch per sprint, one commit per task. Each task resolves its source doc's
> "Open questions" first (record in the Decisions log), then implement → verify → tick here.

## Sprint (<goal>)

```sprint
Branch: `<branch>`
Verify: <the repo's own check — `npm test`, `pnpm run ci`, …>
```

| Status | ID | Deps | Task | Source | Commit |
|--------|----|------|------|--------|--------|
| ⬜ | T01 | —   | …   | [01](./01-….md) #2 | — |
| ⬜ | T02 | T01 | …   | [01](./01-….md) #3 | — |

## Backlog (ranked, not scheduled)
| Status | ID | Rank | Task | Source |
|--------|----|------|------|--------|
| ⬜ | T06 | 6 | …   | [02](./02-….md) #2 |

## Decisions log
- **<YYYY-MM-DD>** — <decision> — <rationale>.

## How to resume (for a fresh conversation)
1. Read this file + `00-overview-and-roadmap.md`.
2. Pick the first ⬜ task whose `Deps` are all ✅ (or the `T##` you were given); open its source
   doc section for the detail and its **Done when** criterion.
3. Resolve that task's "Open questions" with the owner; record in the Decisions log.
4. Branch → implement → run the `Verify:` commands → update this file → commit when the owner asks.
````

What a machine binds to — all of it, so nothing here is a surprise later:

- **Header names, not column order.** Keep `Status`, `ID`, `Task`, `Source` (plus `Deps`, and
  `Rank`, which is what tells the backlog table apart); reorder or add columns freely.
- **Bare cells.** `ID` is exactly `T##` — no bold, no backticks. `Status` is the icon alone; put
  nuance in prose under the table, since `⏭️ deferred → see T09` is a broken row, not an annotated
  one. Escape any `|` inside a cell as `\|`: an unescaped one gives the row more cells than the
  header has, which is how that mistake gets caught.
- **`Branch:` is data, not a note for the reader.** A driver reads it and puts you on that branch
  before it spends anything. Leave the `<branch>` placeholder and you keep the manual
  `git switch -c`, and with it the risk of a sprint landing on whatever was checked out.
- **The directive block is fenced, and that fence is load-bearing.** Not for the parser — it is
  line-based and reads the lines either way — but for your editor. `deno fmt` and `prettier` with
  `proseWrap: always` join a run of bare `Key: value` lines into one paragraph, and wrap an
  over-width value onto a continuation line; both make `Options:` and `Verify:` vanish _silently_,
  and the sprint then runs on default ceilings with its verification gone. Nothing reflows inside
  a fence — tag it `sprint`, never `markdown` (`deno fmt` formats the inside of that one). A driver
  refuses to start on a block that has been reflowed, so the accident is loud rather than expensive.
- **`Verify:` is the sprint's own verification, and a driver refuses to run without it.** Which
  commands prove a task landed is a property of the plan and of the repository, not of whoever
  invokes it, and there is no built-in command to fall back on: a guess that happens to exit 0
  verifies nothing. It may repeat: each line is one command, run in declared order, all must pass.
  The list runs once **before the first task** as well as after every one, and a red baseline
  refuses the run. So the commands have to be green on the commit the sprint starts from. For a
  plan that begins from nothing (a new package, no suite yet), either seed a `🔒` pre-flight row
  that creates the suite and is done by hand, or declare `--no-baseline` on `Options:`.
- **`Verify-slow:` and a `light` row, for a suite too slow to run after a docs edit.** Every row is
  verified by the same list, and the agent runs it too, so a ten-minute e2e suite costs a docs row
  twenty. Where that matters, declare the slow command as `Verify-slow:` instead of `Verify:`, add a
  `Verify` column to the sprint table, and write `light` in the rows that change nothing that
  command covers: docs, a tracker-only step, files generated outside the repository. Every other
  cell stays `—`. A light row is verified without the slow commands and the driver runs them later
  instead, after the next row that is not light or once before the run ends, so nothing is skipped:
  several light rows share one run of the slow command. Mark a row `light` only when its **Affected
  files** make that plain. A row that edits code, config, fixtures or anything the app loads is not
  light, however small it is. And leave all of this out when the whole list runs in a minute or two
  (`SPEC.md` §2.4).
- **`Options:` is for what the defaults get wrong — otherwise omit the line entirely.** The driver
  already ships workable ceilings and a pinned model and effort. `sprint -h` prints them, and that
  is the only place to read them. The per-task ones sit well above an ordinary task, so an
  ordinary row needs no headroom declared, and a line that merely restates a default adds
  nothing while quietly going stale the day it moves. So declare `Options:` only for a value
  this plan genuinely needs to be different: a section of mechanical rows that should run cheaper
  (`--model sonnet --effort medium`), a task known to be far outside the ordinary (a migration over
  hundreds of files, a suite that takes an hour) that needs `--max-turns` or `--task-timeout`
  headroom, a sprint deliberately capped below its own row count, or a sprint that would outgrow the
  run-level defaults, whose `--max-tasks`, `--budget` and `--run-deadline` go up to fit it (§4.5a).
  A `--max-tasks` cut down to a section's own row count is _not_ such a reason: running out of rows
  already ends the run. When in doubt leave it out: a repeated `Options:` takes the last
  declaration, and the command line overrides the plan either way, so a cheap rehearsal —
  `--max-tasks 1 --budget 2` — needs no edit to the file.
- **Every directive is scoped to the row about to run**, which is what lets one tracker hold a
  second and third sprint section, each with its own branch, verification and whatever options it
  actually needs. A run stops where the next row declares a different `Branch:` or different
  run-level ceilings, rather than carrying one section's branch and ceilings into the next. That is
  also why a section never needs a `--max-tasks` to fence itself off. A heading that changes only
  per-task flags is crossed without stopping. Re-run to start the next sprint, from a default branch
  if it names a different `Branch:`, so the driver can switch you. Every such restart needs a person
  at the keyboard, which is why §4.5a defaults to one sprint.
- **`Deps` carries the sequencing graph.** See §3.
- **The Decisions log is cited, not read through.** Give each entry an id (`D01`, `D02`, …) and
  have a row cite the ones it depends on. On a long plan the log is most of the file, and no
  session reads all of that "first". An
  agent reads the header, the table and the entries its row names, so an entry no row cites is an
  entry no task will see. Once the log outgrows a few screens, move it to `DECISIONS.md` beside the
  tracker and leave a one-line pointer under the `## Decisions log` heading. The tracker stays
  something a person can scan, and a driver's prompt already sends the agent to the file the
  tracker points to.

---

## 6. EXECUTE phase (later — when the human says "do the tasks")

**One task per conversation.** Each task gets a fresh session that reads `PROGRESS.md` + one source
doc section and touches nothing else. The tracker is the memory; the context window is not. Don't
chain tasks in one long session to "save re-reading" — that's how a late task inherits the debris of
an early one.

Per-task loop (each task = one focused, reviewable commit):

1. Open `PROGRESS.md` + the task's source doc section. **Check the finding still holds** — a plan is
   a hypothesis about a codebase at a past commit, and if the code has moved on and the premise is
   false, say so and stop. Building something plausible in its place is the failure mode this step
   exists to prevent.
2. **Resolve that task's "Open questions" with the owner before writing code.** Record the call in
   the Decisions log (with date + rationale, incl. anything deferred and why).
3. Branch off the default branch if needed (one branch per sprint, or per task if the owner prefers
   separate PRs) — and record it on the `Branch:` line, which is what the §8 driver reads to do this
   step for you.
4. Implement → add/adjust tests → run the sprint's `Verify:` commands (state results honestly). The
   bar is the task's **Done when**, not just a green suite.
5. Flip the task to `✅` in `PROGRESS.md` (Commit column = branch or short hash) **immediately, as
   this task completes — never batch all status changes at the end.** A stale tracker defeats the
   resumability the whole layout exists for.
6. **Commit only when the owner asks** (or when they pre-authorized the sprint). Match the repo's
   existing code style; don't impose a formatter the repo doesn't enforce.

7. End with a one-line verdict: `done` / `blocked` (+ the unresolved question) / `failed` (+ what
   broke). When driven by a script (§8) this is returned as structured JSON instead of prose.

Keep commits atomic and well-described; keep the working tree clean between tasks.

---

## 7. Quality bar / anti-patterns

**Must:**

- Cite real `file:line`; verify each before shipping.
- Rank by value; drop low-value items; respect any constraint the human stated (team size, no
  speculative features).
- Keep the human-optimized intro genuinely short and the agent-optimized detail genuinely
  actionable.
- Give every finding a **Done when** — an observable condition, checkable by someone who did not
  write it.
- Keep `PROGRESS.md` the single source of truth for status; update it as part of each task's commit
  — update it immediately after each task completes, never batch all status changes at the end.

**Don't:**

- Over-structure a small task (no six empty docs).
- Let verifier/agent reasoning leak into the final docs (strip anything before the first `#`
  heading).
- Recommend something that already exists (the verify pass exists to catch this).
- Start coding during PLAN, or commit during EXECUTE without owner sign-off.
- Manufacture findings to seem thorough — if an area is genuinely fine, say so in one line.
- Automate EXECUTE without doing the decision sweep (§4.5b) first.
- Spell out ceilings in a plan's `Options:` line that only restate the driver's defaults — write
  that line for what this sprint genuinely needs different, or not at all (§5.4).
- Let a driver decide "we're done" from the agent's own say-so — status comes from the tracker and
  the git tree, never from the summary text.
- Let "I parsed nothing" look like "there is nothing left to do".
- Run unattended without a hard time ceiling, or mistake `--allowedTools` or a deny list for a
  sandbox. The first adds to your settings and does not cap them; the second matches a command as
  it is written, and `git -C dir push` is written differently from `git push`. (Both: `SPEC.md`
  §4–§5.)
- Order rows so that one breaks the `Verify:` list until a later one repairs it (§4.5a).
- Seed as `⬜` a row that writes under `.claude/` or `.git/`, or that needs a credential (§3).

---

## 8. Automating EXECUTE (optional)

Once the sprint's decisions are resolved (§4.5b), the per-task loop of §6 is mechanical enough to
drive from a script: one runnable task → one non-interactive agent session → verify → next. The
agent cannot open its own next conversation and must not decide when to stop, so **the loop lives
outside it**, in a driver that re-reads `PROGRESS.md` between runs.

Three properties make that safe, and they are the whole idea:

1. **Status is derived, never reported.** Done comes from the tracker row plus the git tree plus the
   sprint's `Verify:` commands, all re-checked by the driver. The agent's own verdict is an input to
   that check, never a substitute for it.
2. **Everything ambiguous is a refusal.** A row that does not parse, a duplicate id, an unresolved
   branch, a dirty tree, a red baseline — all stop _before_ anything is spent. A parse that yields
   nothing is an error, not "sprint complete".
3. **Ceilings on several axes.** Per-task clock, turns and dollars; a whole-run deadline; a sprint
   budget; a lock; and the subscription's own usage window, which a driver can see and wait for but
   not raise. Any single guard is defeated by the failure mode it did not anticipate.

**What a driven agent is told.** The driver's prompt, the repository, and the operator's own
standing instructions (`~/.claude/CLAUDE.md`, or the file `SPRINT_RULES` names) — not this
document, which a task session never sees. So the rules of §6 that a task must follow are in that
prompt (the premise check, the **Done when** bar, one row only, no pushing), and everything else a
task needs to know has to be where the prompt sends it: the tracker, the row's source section, and
the decisions the row cites.

**The full contract — tracker format, stop conditions, exit codes, ceilings, confinement — is
[`SPEC.md`](./SPEC.md)**, implemented by the `sprint` command. Read it when you are about to run a
sprint unattended, or when changing the driver.

Two things worth knowing before you decide to automate at all:

- **Do the decision sweep first (§4.5b).** A sprint where half the tasks come out `⏸️` is the plan
  telling you it is not ready to be automated. That is information, not a failure.
- **Don't build this for a three-task sprint.** The manual loop is faster than the harness. It earns
  its keep on 5+ mechanical tasks, or when the sprint should run while you are asleep.

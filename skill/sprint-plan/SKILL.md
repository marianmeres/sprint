---
name: sprint-plan
description: Plan work that is too big for one conversation as a verified plan-document set with a PROGRESS.md tracker that the sprint driver (@marianmeres/sprint) executes unattended, one task per fresh session. Use when asked for a multistep plan, a sprint plan, or to plan something for sprint, and propose it when a task has roughly five or more separable steps. This skill only plans. It writes documents, never code.
---

# sprint-plan

Produce a plan set for the `sprint` driver: a code-verified analysis, a ranked plan and a
`PROGRESS.md` tracker, written so that each row can be done by a fresh, unattended session and
checked by the driver afterwards.

Two documents sit beside this file. They are the authority; this file only says how to use them.

| File                         | What it is                                        | Read                                                                         |
| ---------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------- |
| [PLANNING.md](./PLANNING.md) | The planning procedure and the document templates | All of it, before you start                                                  |
| [SPEC.md](./SPEC.md)         | The tracker format and the driver's contract      | §1 before you write `PROGRESS.md`; the rest when asked how a run will behave |

Read them with your file tool, not through a shell command: both are longer than a shell tool
prints.

`sprint` below is the driver's command. Where it is not on `PATH`, it is
`npx @marianmeres/sprint`.

## Steps

1. **Check the size first.** Under about five tasks the manual loop is faster than a plan set. Say
   so and do the work directly, unless the user asked for the plan anyway.
2. **Follow `PLANNING.md`**: scout, research each dimension, verify every claim against the code,
   write the overview, then the tracker (its §4).
3. **Put the set where its §2 says**: the repository's plans directory or `docs/<slug>/`, and
   gitignored `tmp/<slug>/` when the repository is public. Nothing of a set in a public repository
   is ever committed.
4. **Write `PROGRESS.md` to `SPEC.md` §1 exactly.** The driver refuses a tracker it would have to
   guess at. Declare `Branch:` and `Verify:` in a fenced `sprint` block. Leave `Options:` out
   unless the plan needs a value the defaults get wrong; `sprint -h` prints the defaults, so read
   them there and never from memory.
5. **Do the decision sweep with the user** (PLANNING.md §4.5b) before you call the plan runnable.
   A row with an open question is `⏸️`, and a step only a person can take is `🔒`.
6. **Report and stop** (PLANNING.md §4.6). Name the rehearsal, `sprint <plan-dir> --dry-run`, which
   checks everything and spends nothing. Planning is read-only: no code changes, no commits unless
   asked, and the user starts the run, not you.

## If the documents may be stale

The line at the bottom of this file names the driver version these files came from. If
`sprint --version` prints a different one, tell the user and suggest the command on that line.
Carry on with the files here: the tracker format is versioned, and the driver refuses what it
cannot read.

# @marianmeres/sprint — Agent Guide

## Quick Reference

- **What**: a CLI that drives a plan's `PROGRESS.md` with Claude Code, one row per fresh
  `claude -p` session, and verifies each row itself.
- **Stack**: TypeScript (erasable-only), Node LTS (`.node-version`), pnpm, `node:test`, Biome.
- **Install**: `pnpm install` | **Test**: `pnpm test` | **Check all**: `pnpm run ci` |
  **Build**: `pnpm run build` | **Run from source**: `node src/cli.ts <plan-dir>`

## Project Structure

```
SPEC.md            the contract: tracker format, driver obligations, stop conditions, ceilings. Normative.
PLANNING.md        the planning convention an agent follows to write a plan set. Shipped, printed by --guide.
skill/sprint-plan/ the Claude Code skill --install-skill writes (with the two documents beside it)
src/cli.ts         the bin: arg parsing, config assembly, the loop
src/mod.ts         the library export: the tracker parser, nothing else
src/tracker.ts     the parser. Pure functions of the file's text: no fs, no git, no exit
src/git.ts         repo state, the branch policy, the push block a task session inherits
src/agent.ts       the task prompt, the session, the structured verdict
src/usage.ts       the subscription's usage window, read off the session's stream
src/config.ts      defaults and ceilings; anything not exposed as a flag is edited here
src/proc.ts        child processes, timeouts, signal handling
src/activity.ts    the live status line: a session's stream, or the verification command running
src/runs.ts        .runs/ artifacts, the lock, the STOP switch
src/notify.ts      the one ntfy message a run sends when it ends
src/docs.ts        the shipped documents: --guide, --spec, --version, --install-skill
tests/*.test.ts    node:test suites, import from ../src/*.ts, never from dist
tests/e2e.sh       the driver against throwaway git repos, a stub `claude` and a stub `curl`
scripts/smoke-npm.ts  packs, installs the tarball, runs tests/e2e.sh against the installed build
dist/              build output; gitignored; with the documents and skill/, all that is published
tmp/               scratch and plan sets, gitignored
```

## Critical Conventions

1. **SPEC.md is normative.** Change the spec and the code together. Where they disagree, the code
   is the bug.
2. **Done is derived, never reported.** A row counts as done from the tracker row, a clean tree and
   the `Verify:` commands, all re-checked by the driver. The agent's verdict is an input to that
   check, never a substitute.
3. **Anything ambiguous is a refusal**, before anything is spent. Never interpret a malformed row,
   and never let a parse that yields nothing read as "sprint complete".
4. **Keep the driver dumb.** No judgement that is not reviewable in a diff: no path globs, no
   guessing a test command, no predicting how long a task should take.
5. **The parser stays pure.** `src/tracker.ts` takes text and returns values. No fs, no git, no
   `process.exit`.
6. **Every exit path is tested** in `tests/e2e.sh` against the stub agent. A new refusal, stop
   condition or flag gets a case there. No test makes an API call or sends a notification.
   In a container the suite needs an init process (`docker run --init`): one case checks that an
   orphaned job is gone, and without init a killed orphan stays behind as a zombie.
7. **Entry points live in `src/`**, one level below the package root, so `src/docs.ts` finds
   `PLANNING.md`, `SPEC.md` and `skill/` at `../` from source and from `dist/` alike.
8. **Runtime policy** — Node only. No `Deno.*`, `Bun.*`, `jsr:` or `npm:` specifiers. Erasable
   TypeScript: no `enum`, `namespace` or constructor parameter properties; `import type` for types;
   explicit `.ts` import extensions (rewritten to `.js` on emit). Node never type-checks:
   `pnpm run typecheck` is the only type gate.
9. **Public repository.** No names of private packages or projects, no local absolute paths, no
   real notification topics, in code, comments, tests or docs. A plan set for work on this
   repository lives under gitignored `tmp/<slug>/` and is never committed.
10. **Formatting** — tabs, 4 wide, 100 columns, double quotes (`biome.json`). `pnpm run format`
    before committing.
11. **Publishing is a human action**: `pnpm run rp` / `rpm` (patch / minor). `ci` runs once per
    release, before anything is written (`--before-bump`). The publish step, `publish:npm`, runs
    between the tag and the push: it builds, then publishes with `--ignore-scripts`, which skips
    `prepublishOnly`. It has no gate of its own, so only a release calls it, or a human finishing
    one whose publish failed. A bare `pnpm publish` still runs `ci` then `build` through
    `prepublishOnly`.

## Before Making Changes

- [ ] Read the SPEC.md section the change touches
- [ ] Add or extend a case in `tests/e2e.sh` (driver behaviour) or `tests/*.test.ts` (pure logic)
- [ ] Run `pnpm run ci`
- [ ] Changed a flag or a default? `sprint -h` (`USAGE` in `src/cli.ts`) is the reference; update it
- [ ] Changed the tracker format or planning rules? Update `SPEC.md` and `PLANNING.md` together
- [ ] Changed an export of `src/mod.ts`? Update `API.md`

## Documentation Index

- [README.md](./README.md) — human-facing overview and usage
- [SPEC.md](./SPEC.md) — tracker format and driver contract
- [PLANNING.md](./PLANNING.md) — the planning convention
- [API.md](./API.md) — the parser as a library
- [skill/sprint-plan/SKILL.md](./skill/sprint-plan/SKILL.md) — the skill the CLI installs

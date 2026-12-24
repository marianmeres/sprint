#!/usr/bin/env bash
# Exercises the sprint driver end to end against throwaway git repos and a stub `claude`.
# No API calls, no credits, nothing touched outside a temp dir.
#
#   ./tests/e2e.sh          (or: pnpm run test:e2e)
#
# SPRINT_E2E_DRIVER=<path> runs the same suite against another build of the driver — the packed
# and installed one, which is what scripts/smoke-npm.ts does.
#
# Exit codes under test: 0 = nothing needs you · 1 = refused to start · 2 = stopped mid-sprint.

DRIVER="${SPRINT_E2E_DRIVER:-$(cd "$(dirname "$0")/.." && pwd)/src/cli.ts}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
export PATH="$TMP/bin:$PATH"
# The suite decides what a run's notification target is, test by test. Inheriting the operator's
# own `SPRINT_NTFY` silently turns every "no target configured" case into a configured one — which
# is exactly how the two cases asserting silence came to fail on the machine that ships this.
unset SPRINT_NTFY SPRINT_NTFY_TOKEN
# Same reason, other setting: the driver hands every task session the operator's own
# ~/.claude/CLAUDE.md unless told otherwise, and whether this machine has one is not the suite's
# business. Empty means "none"; the tests that are about the rules file name their own.
export SPRINT_RULES=
PASS=0
FAIL=0
export ARGS_LOG="$TMP/last-claude-args"
# How many times the stub has been invoked — a file, because every attempt is a fresh process.
export TMP_CALLS="$TMP/claude-calls"

ok() { printf '  ✓ %s\n' "$1"; PASS=$((PASS + 1)); }
no() { printf '  ✗ %s\n' "$1"; FAIL=$((FAIL + 1)); }

# onbranch <expected> <label> — where the driver left HEAD is part of its contract
onbranch() {
	local at
	at="$(git rev-parse --abbrev-ref HEAD)"
	[ "$at" = "$1" ] && ok "$2" || no "$2 (on '$at', wanted '$1')"
}

# A stub that behaves like a well-driven agent: flips its row, leaves the Commit cell for the
# driver to fill in, commits, returns a verdict.
# STUB_MODE=noflip|archive|delete · STUB_OUTCOME=blocked|failed · STUB_COST=n · STUB_SLEEP=n
# (sleep before doing anything) · STUB_LINGER=n (result, then stay alive n more seconds) ·
# STUB_LATE=n (work for n seconds; the result only on SIGINT) ·
# STUB_API_ERROR=<status> (a result event carrying that api_error_status and no verdict, as the
# real CLI emits when the API cuts a session off) · STUB_API_ERROR_TIMES=n (only the first n
# invocations do that, the rest behave normally — how a transient outage actually looks) ·
# STUB_API_ERROR_DIRTY=1 (leave an uncommitted file first, so the session did change the repo) ·
# STUB_STREAM_ERROR=n (an error result event mid-session, then n more seconds of work and the real
# result — the CLI recovering from a broken model stream) · STUB_PIDFILE=path (write the stub's own pid there) ·
# STUB_PUSH=path (try a `git -C . push` first, the way a task ignoring its instructions would, and
# record what git said there) · STUB_ORPHAN=path (leave a SIGINT-ignoring background job running,
# its pid written there) · STUB_TOUCH=path (append a line there before committing: the work a real
# task commits, for a tracker git ignores, which the commit cannot carry).
cat > "$TMP/bin/claude" <<'STUB'
#!/bin/sh
printf '%s\n' "$@" > "$ARGS_LOG"
# The remote does not exist, and the point is that git never gets as far as asking for it.
if [ -n "$STUB_PUSH" ]; then
	git remote add origin https://example.invalid/x.git 2>/dev/null
	git -C . push origin HEAD > "$STUB_PUSH" 2>&1
	echo "exit $?" >> "$STUB_PUSH"
	git remote remove origin 2>/dev/null
fi
# Who to kill: a test that SIGKILLs the driver kills this orphan by the pid it wrote, not by pattern.
[ -n "$STUB_PIDFILE" ] && echo $$ > "$STUB_PIDFILE"
prompt=""
fmt=json
while [ $# -gt 0 ]; do
	case "$1" in
		-p) prompt="$2"; shift 2;;
		--output-format) fmt="$2"; shift 2;;
		*) shift;;
	esac
done
id=$(printf '%s' "$prompt" | grep -oE 'T[0-9]+ —' | head -1 | cut -d' ' -f1)
# Every attempt is a fresh process, so the invocation count lives on disk. It is also what the
# tests assert on to prove a *non*-retryable error was not retried.
calls=$(cat "$TMP_CALLS" 2>/dev/null || echo 0)
calls=$((calls + 1))
echo "$calls" > "$TMP_CALLS"
# Every session has an id, and the driver hands it back beside a row that did not complete.
sid=$(printf '5e55105e-0000-4000-8000-%012d' "$calls")
[ -n "$STUB_SLEEP" ] && sleep "$STUB_SLEEP"
# A usage window that refuses the session. The stream says which window and when it resets; the
# result is the 429 the real CLI reports for it, indistinguishable from an overload by status.
# STUB_LIMIT=<seconds until the reset> · STUB_LIMIT_TIMES=n (only the first n invocations) ·
# STUB_LIMIT_DIRTY=1 (the session had already changed something) · STUB_LIMIT_TYPE (five_hour).
if [ -n "$STUB_LIMIT" ] && [ "$calls" -le "${STUB_LIMIT_TIMES:-99}" ]; then
	[ -n "$STUB_LIMIT_DIRTY" ] && echo half-done > half-done.txt
	if [ "$fmt" = "stream-json" ]; then
		printf '{"type":"system","subtype":"init","model":"stub-model","session_id":"%s"}\n' "$sid"
		printf '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":%s,"rateLimitType":"%s"}}\n' \
			"$(($(date +%s) + STUB_LIMIT))" "${STUB_LIMIT_TYPE:-five_hour}"
	fi
	printf '{"type":"result","subtype":"success","is_error":true,"api_error_status":429,'
	printf '"result":"You have hit your 5-hour limit","total_cost_usd":0,"session_id":"%s"}\n' "$sid"
	exit 1
fi
# A session the API dropped: no structured_output, an api_error_status, nothing touched.
if [ -n "$STUB_API_ERROR" ] && [ "$calls" -le "${STUB_API_ERROR_TIMES:-99}" ]; then
	[ -n "$STUB_API_ERROR_DIRTY" ] && echo half-done > half-done.txt
	printf '{"type":"result","subtype":"error_during_execution","is_error":true,'
	printf '"api_error_status":%s,"result":"API Error: %s Overloaded",' \
		"$STUB_API_ERROR" "$STUB_API_ERROR"
	printf '"total_cost_usd":0}\n'
	exit 1
fi
# The model stream idling out mid-task. Claude Code reports that as a *result* event, re-inits and
# carries on working — so the driver must not read it as the end of the session.
if [ -n "$STUB_STREAM_ERROR" ]; then
	printf '{"type":"result","subtype":"success","is_error":true,"api_error_status":null,'
	printf '"result":"API Error: Stream idle timeout - partial response received",'
	printf '"total_cost_usd":0.25}\n'
	sleep "$STUB_STREAM_ERROR"
fi
if [ "$STUB_MODE" != "noflip" ]; then
	perl -i -pe "s/^\\| ⬜ (\\| \\Q$id\\E \\|)/| ✅ \$1/" "$PLAN/PROGRESS.md"
	# The last row of a real plan set is routinely "archive this plan set", which moves the
	# tracker out from under the driver mid-run.
	if [ "$STUB_MODE" = archive ]; then
		mkdir -p docs/_archive
		git mv "$PLAN" docs/_archive/plan >/dev/null 2>&1
	fi
	[ "$STUB_MODE" = delete ] && git rm -rqf "$PLAN" >/dev/null 2>&1
	[ -n "$STUB_TOUCH" ] && echo work >> "$STUB_TOUCH"
	git add -A >/dev/null 2>&1
	git -c user.email=t@t -c user.name=t commit -qm "$id: stub" >/dev/null 2>&1
fi
verdict=$(printf '"total_cost_usd":%s,"session_id":"%s","structured_output":{"task_id":"%s","outcome":"%s","summary":"stub"}' \
	"${STUB_COST:-0.5}" "$sid" "$id" "${STUB_OUTCOME:-done}")
# The one event the driver parses — the same object in both formats, as the real CLI emits it.
emit_result() {
	printf '{"type":"result","subtype":"success",%s}\n' "$verdict"
}
if [ "$fmt" = "stream-json" ]; then
	# The narration the driver renders.
	printf '{"type":"system","subtype":"init","model":"stub-model","session_id":"%s"}\n' "$sid"
	printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"hm"}]}}'
	printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"echo hi"}}]}}'
	printf '%s\n' 'not json at all — must be survived, not parsed'
	# The CLI warning that a usage window is nearly used, in a session that still finishes.
	# STUB_WARN=<seconds until the reset> · STUB_WARN_TIMES=n · STUB_WARN_TYPE (five_hour).
	if [ -n "$STUB_WARN" ] && [ "$calls" -le "${STUB_WARN_TIMES:-99}" ]; then
		printf '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":%s,"rateLimitType":"%s","utilization":0.93,"surpassedThreshold":0.9}}\n' \
			"$(($(date +%s) + STUB_WARN))" "${STUB_WARN_TYPE:-five_hour}"
	fi
fi
# A background job the agent never collected. A non-interactive sh starts it with SIGINT ignored,
# made explicit here; it writes its own pid, so the test checks on it and cleans it up by pid.
if [ -n "$STUB_ORPHAN" ]; then
	sh -c 'trap "" INT; echo $$ > "$1"; exec sleep 30' sh "$STUB_ORPHAN" &
fi
if [ -n "$STUB_LATE" ]; then
	# Still working when the deadline lands: the result is written on the driver's SIGINT, which
	# is what the grace between SIGINT and SIGKILL exists for.
	trap 'emit_result; exit 0' INT
	sleep "$STUB_LATE"
	exit 1
fi
emit_result
# A background task the agent never collected keeps the real CLI alive past its own result.
[ -n "$STUB_LINGER" ] && sleep "$STUB_LINGER"
exit 0
STUB
chmod +x "$TMP/bin/claude"

# A stub `curl`, so the notification path is exercised without a network or a real topic. Records
# one line per POST; `--version` is the driver's own "can I notify at all" probe and is not a POST.
export NTFY_LOG="$TMP/ntfy-log"
cat > "$TMP/bin/curl" <<'CURL'
#!/bin/sh
case "$1" in --version) echo "curl stub"; exit 0;; esac
{ printf '=== POST '; printf '%s|' "$@"; printf '\n'; } >> "$NTFY_LOG"
exit 0
CURL
chmod +x "$TMP/bin/curl"

# posts — how many messages this run sent
posts() { [ -f "$NTFY_LOG" ] && grep -c '^=== POST' "$NTFY_LOG" || echo 0; }
# notified <count> <label> [pattern...] — the log holds exactly <count> POSTs, matching everything
notified() {
	local want="$1" label="$2" p
	shift 2
	if [ "$(posts)" != "$want" ]; then
		no "$label ($(posts) messages, wanted $want)"
		return
	fi
	for p in "$@"; do
		if ! grep -q "$p" "$NTFY_LOG"; then
			no "$label (no message matching /$p/)"
			sed 's/^/      /' "$NTFY_LOG"
			return
		fi
	done
	ok "$label"
}

HDR='| Status | ID | Task | Source | Commit |
|----|------|--------|--------|--------|'
HDRD='| Status | ID | Deps | Task | Source | Commit |
|----|------|------|--------|--------|--------|'

# mkrepo <progress-body> — a fresh repo on a sprint branch with the given PROGRESS.md
#
# The driver has no verification command of its own, so a tracker has to declare one. A body that
# declares none gets `Verify: sh test.sh` put on top — two lines, which is why the line numbers
# asserted further down are what they are — and that runs TESTCMD. RAW=1 writes the body as given,
# for the tests about a tracker that declares nothing.
mkrepo() {
	local body="$1"
	case "$body" in
		*Verify:*) ;;
		*) [ -n "$RAW" ] || body="Verify: sh test.sh

$body" ;;
	esac
	rm -rf "$TMP/repo"
	mkdir -p "$TMP/repo/docs/plan"
	cd "$TMP/repo" || exit 1
	git init -q .
	git config user.email t@t
	git config user.name t
	printf '%s\n' "${TESTCMD:-echo tests-ok}" > test.sh
	printf '%s\n' "$body" > docs/plan/PROGRESS.md
	git add -A
	git -c user.email=t@t -c user.name=t commit -qm init
	git switch -qc sprint
	rm -f "$TMP_CALLS"
}

# check <name> <expected-exit> [grep-pattern...] — all patterns must match; args via $ARGS
check() {
	local name="$1" want="$2" out got p
	shift 2
	# shellcheck disable=SC2086
	out="$(PLAN=docs/plan node "$DRIVER" docs/plan ${ARGS:-} 2>&1)"
	got=$?
	if [ "$got" != "$want" ]; then
		printf '  ✗ %-34s exit %s, wanted %s\n' "$name" "$got" "$want"
		printf '%s\n' "$out" | sed 's/^/      /'
		FAIL=$((FAIL + 1))
		return
	fi
	for p in "$@"; do
		[ -n "$p" ] || continue
		if ! printf '%s' "$out" | grep -q "$p"; then
			printf '  ✗ %-34s exit ok but missing /%s/\n' "$name" "$p"
			printf '%s\n' "$out" | sed 's/^/      /'
			FAIL=$((FAIL + 1))
			return
		fi
	done
	printf '  ✓ %-34s exit %s\n' "$name" "$got"
	PASS=$((PASS + 1))
}

# refuse <name> <pattern> <driver args...> — bad usage must exit 1 before doing anything
refuse() {
	local name="$1" pattern="$2" out got
	shift 2
	out="$(node "$DRIVER" "$@" 2>&1)"
	got=$?
	if [ "$got" = 1 ] && printf '%s' "$out" | grep -q "$pattern"; then
		ok "$(printf '%-34s exit 1' "$name")"
	else
		no "$(printf '%-34s exit %s, wanted 1 with /%s/' "$name" "$got" "$pattern")"
		printf '%s\n' "$out" | sed 's/^/      /'
	fi
}

echo "Refusals (must cost nothing):"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
git switch -q master
check "default branch" 1 "Refusing to run on"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
echo dirt > junk.txt
check "dirty tree" 1 "not clean before starting"

mkrepo "$HDR
| ⬜ | **T01** | bold id | s | — |
| ⬜ | T02 | pipe in \`a | b\` | s | — |
| ⏭️ deferred → x | T03 | annotated | s | — |"
check "malformed rows" 1 "do not parse"

mkrepo '| Status | # | Task | Source | Commit |
|---|------|--------|--------|--------|
| ⬜ | 1 | untagged id | s | — |'
check "zero rows parsed" 1 "No task rows parsed"

mkrepo "$HDR
| ✅ | T01 | first copy | s | x |
| ⬜ | T01 | second copy | s | — |"
check "duplicate ids" 1 "Duplicate task ids"

# §1.7 — a Deps graph that cannot resolve is a refusal, caught before anything is spent.
mkrepo "$HDRD
| ⬜ | T01 | T99 | a | s | — |"
check "a dep naming no row" 1 "not a task id in this file"

mkrepo "$HDRD
| ⬜ | T01 | T01 | a | s | — |"
check "a self-dependency" 1 "depends on itself"

mkrepo "$HDRD
| ⬜ | T01 | T02 | a | s | — |
| ⬜ | T02 | T01 | b | s | — |"
check "a dependency cycle" 1 "T01 → T02 → T01"

mkrepo "$HDRD
| ⬜ | T01 | T02 (renamed) | a | s | — |
| ⬜ | T02 | — | b | s | — |"
check "an annotated Deps cell" 1 "Deps cell must be ids alone"

# §1.2 — a directive block a formatter reflowed. Both shapes below are what `deno fmt` and
# `prettier --prose-wrap always` actually emit, and both would otherwise run on silent defaults.
mkrepo "Branch: \`sprint\` Options: --max-tasks 6 Verify: echo one

$HDR
| ⬜ | T01 | a | s | — |"
check "directives joined by a formatter" 1 "formatter has reflowed" "joined the block"

mkrepo "Verify:
  \`echo one && echo two\`

$HDR
| ⬜ | T01 | a | s | — |"
check "a directive value wrapped away" 1 "formatter has reflowed" "wrapped it onto the next"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
mkdir -p docs/plan/.runs && echo $$ > docs/plan/.runs/lock
check "concurrent run" 1 "already driving"

echo
echo "Stops (mid-sprint, needs a human):"

mkrepo "$HDR
| 🚧 | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
check "stale in-progress row" 2 "left at 🚧"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_MODE=noflip check "row not flipped to ✅" 2 "claims done but"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_MODE=noflip STUB_OUTCOME=blocked check "blocked verdict" 2 "Needs a decision"

# Green before T01 and red once it has landed — a suite that was red all along is a refusal now
# (the baseline), which is a different test.
AFTER_T01="Verify: ! grep -q '^| ✅ | T01' docs/plan/PROGRESS.md"
mkrepo "$AFTER_T01

$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
check "failing suite halts sprint" 2 "Verification fails (exit 1) after the task"
[ "$(git log --oneline | grep -c stub)" = 1 ] &&
	{ echo "  ✓ ...and T02 never ran"; PASS=$((PASS + 1)); } ||
	{ echo "  ✗ T02 ran anyway"; FAIL=$((FAIL + 1)); }

echo
echo "Clean exits:"

mkrepo "$HDR
| ⬜ | T01 | first | s | — |
| ⬜ | T02 | second | s | — |

## Backlog
| Status | ID | Rank | Task | Source |
|----|------|------|--------|--------|
| ⬜ | T06 | 6 | later | s |"
check "sprint runs to completion" 0 "No ⬜ sprint tasks left" \
	"✅ T01 verified · " "✅ T02 verified · " "⏱️  T01 .* · T02 .*" "across this run"
[ -z "$(git status --porcelain)" ] &&
	{ echo "  ✓ ...leaving a clean tree (.runs ignored)"; PASS=$((PASS + 1)); } ||
	{ echo "  ✗ tree dirty: $(git status --porcelain)"; FAIL=$((FAIL + 1)); }
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	{ echo "  ✓ ...one commit per task, backlog untouched"; PASS=$((PASS + 1)); } ||
	{ echo "  ✗ wrong commit count"; FAIL=$((FAIL + 1)); }

# SPEC §3.3: running dry with rows only a human can move is exit 2, not "sprint complete" — no
# re-run of the driver changes anything about them.
mkrepo "$HDR
| ⏸️ | T01 | a | s | — |"
check "all tasks awaiting a decision" 2 "still ⏸"

mkrepo "$HDR
| ✅ | T01 | a | s | abc1234 |
| 🔒 | T02 | publish | s | — |"
check "human-only rows are left for you" 2 "1 🔒 — yours to do"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⏸️ | T02 | b | s | — |
| 🔒 | T03 | publish | s | — |"
check "a 🔒 row is stepped over, not run" 2 "still ⏸" "1 🔒 — yours to do"
[ "$(git log --oneline | grep -c stub)" = 1 ] &&
	{ echo "  ✓ ...and only the ⬜ row was run"; PASS=$((PASS + 1)); } ||
	{ echo "  ✗ wrong commit count"; FAIL=$((FAIL + 1)); }

mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| 🔒 | T02 | publish | s | — |"
ARGS="--dry-run" check "the rehearsal counts 🔒" 0 "1 ⬜ · 0 🚧 · 0 ⏸ · 1 🔒"

mkrepo "$HDR
| ✅ | T01 | a | s | abc1234 |
| 🔒 | T02 | publish | s | — |"
ARGS="--dry-run" check "...and predicts the run's exit 2" 2 "Nothing the driver can run"

# §1.6: document order among the rows whose deps are all ✅ — not document order alone.
mkrepo "$HDRD
| ⬜ | T01 | T02 | needs the blocked one | s | — |
| ⏸️ | T02 | —   | b | s | — |
| ⬜ | T03 | —   | free to go | s | — |"
check "a gated row is passed over" 2 "still ⏸" "1 ⬜ waiting on T02"
[ "$(git log --oneline | grep -c "T03: stub")" = 1 ] &&
	[ "$(git log --oneline | grep -c "T01: stub")" = 0 ] &&
	{ echo "  ✓ ...and the ungated row ran instead"; PASS=$((PASS + 1)); } ||
	{ echo "  ✗ wrong task ran: $(git log --oneline)"; FAIL=$((FAIL + 1)); }

# A dep opens as the run itself lands the row it names.
mkrepo "$HDRD
| ⬜ | T01 | —   | first | s | — |
| ⬜ | T02 | T01 | second, once T01 lands | s | — |"
check "a dep opens as the sprint lands it" 0 "No ⬜ sprint tasks left"
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	{ echo "  ✓ ...both rows ran, in dependency order"; PASS=$((PASS + 1)); } ||
	{ echo "  ✗ wrong commit count"; FAIL=$((FAIL + 1)); }

mkrepo "$HDRD
| ✅ | T01 | —   | a | s | abc1234 |
| ⬜ | T02 | T03 | gated for good | s | — |
| 🔒 | T03 | —   | publish | s | — |"
ARGS="--dry-run" check "the rehearsal names what gates a row" 2 "1 ⬜ waiting on T03" \
	"Nothing the driver can run"

# "would run T02" with T01 sitting right above it needs a reason, or it reads as a driver bug.
mkrepo "$HDRD
| ⬜ | T01 | T03 | passed over | s | — |
| ⬜ | T02 | —   | free to go | s | — |
| ⏸️ | T03 | —   | c | s | — |"
ARGS="--dry-run" check "...and why it passed one over" 0 "T01 waits on T03 — passed over" \
	"would run T02"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
mkdir -p docs/plan/.runs && touch docs/plan/.runs/STOP
check "STOP kill switch" 0 "STOP file present"
[ ! -e docs/plan/.runs/STOP ] &&
	{ echo "  ✓ ...and STOP was consumed"; PASS=$((PASS + 1)); } ||
	{ echo "  ✗ STOP survived, next run would be muted"; FAIL=$((FAIL + 1)); }

mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |
| ⬜ | T03 | c | s | — |"
# Pinned, not left to the defaults: $16 a task under a $20 task budget fires a $50 ceiling before
# the third row, and will keep doing so whatever the defaults become. Reading a ceiling off a
# default is how this came to pass silently once the sprint budget was raised to $100 — three tasks
# and $48 never reach it — and to fail once the task budget was raised to $50.
STUB_COST=16 ARGS="--budget 50 --task-budget 20" check "sprint budget ceiling" 0 "Budget reached"
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	ok "...with T03 left ⬜, not started" || no "the ceiling did not stop a waiting task"

# The default task budget yields to a smaller sprint budget without comment. Only a value a plan
# declared is worth a warning, and `--budget 2` is the documented cheap rehearsal: with the task
# default above it, every task of one used to be told about a declaration nobody had made.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
out="$(PLAN=docs/plan node "$DRIVER" docs/plan --budget 2 2>&1)"
got=$?
[ "$got" = 0 ] && ! printf '%s' "$out" | grep -q "exceeds the run's --budget" &&
	ok "a sprint budget under the default task budget just caps it" ||
	{ no "exit $got, or the default was reported as declared"; printf '%s\n' "$out" | sed 's/^/      /'; }

echo
echo "Branch handling (the plan names the branch; the driver moves you to it):"

# `sprint` is taken by mkrepo, and refs/heads/sprint blocks refs/heads/sprint/* — so: plan/one.
BR='Branch: `plan/one`'

mkrepo "$BR

$HDR
| ⬜ | T01 | a | s | — |"
git switch -q master
ARGS="--dry-run" check "dry run only says what it would do" 0 "would create 'plan/one'"
git show-ref -q --verify refs/heads/plan/one &&
	no "...dry run created the branch anyway" || ok "...creating nothing"
onbranch master "...and switching nothing"

mkrepo "$BR

$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
git switch -q master
check "creates the branch the plan names" 0 "created off master" "3 commits from this run"
onbranch plan/one "...leaving us on it"
[ "$(git log --oneline master..HEAD | grep -c stub)" = 2 ] &&
	ok "...with both commits on it, not on master" || no "commits did not land on the branch"
check "re-running is idempotent" 0 "(declared in" "This run added no commits"
onbranch plan/one "...still on the same branch"

mkrepo "$BR

$HDR
| ⬜ | T01 | a | s | — |"
check "a third branch is ambiguous" 1 "declares the sprint branch 'plan/one'"
ARGS="--no-branch --dry-run" check "...unless --no-branch says so" 0 "branch: sprint (--no-branch)"
git switch -q master
ARGS="--no-branch" check "--no-branch still refuses a default" 1 "Refusing to run on"

mkrepo "$BR

$HDR
| ⬜ | T01 | a | s | — |"
git switch -q master
echo dirt > junk.txt
check "dirty tree blocks the switch" 1 "will not switch to 'plan/one'"

mkrepo 'Branch: `<branch>`

'"$HDR"'
| ⬜ | T01 | a | s | — |'
git switch -q master
check "unfilled Branch: placeholder" 1 "placeholder" "Refusing to run on"

mkrepo 'Branch: `plan one`

'"$HDR"'
| ⬜ | T01 | a | s | — |'
git switch -q master
check "a name git would reject" 1 "which git rejects"

mkrepo "$BR

$HDR
| ⬜ | T01 | a | s | — |"
git switch -qc plan/one master
git rm -rq docs
git commit -qm "no plan on this branch"
git switch -q master
check "declared branch has no plan" 1 "does not exist on 'plan/one'"
onbranch master "...and we are put back where we started"

mkrepo "$BR

$HDR
| ✅ | T01 | a | s | x |

## Second sprint
Branch: \`plan/two\`

$HDR
| ⬜ | T02 | b | s | — |"
git switch -q master
ARGS="--dry-run" check "later sprint, later Branch: line" 0 "would create 'plan/two'"

mkrepo "$BR

$HDR
| ⬜ | T01 | a | s | — |"
git switch -qc plan/one master
git switch -q master
git clone -q "$TMP/repo" "$TMP/clone"
cd "$TMP/clone" || exit 1
git config user.email t@t
git config user.name t
check "a branch that only exists on a remote" 0 "tracking the remote"
[ "$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)" = origin/plan/one ] &&
	ok "...is tracked, not shadowed by a new one" || no "no upstream — the remote branch was shadowed"

echo
echo "Sprint sections (a run belongs to one; crossing out of it ends the run):"

# The bug: `Branch:` and `Verify:` were scoped to the row about to run and `Options:` was not, so a
# two-section tracker branched to the section it started in and ran under the *last* section's
# ceilings. Sprint one declares 10 and holds 6 rows; the run must complete all 6.
SIX='| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |
| ⬜ | T03 | c | s | — |
| ⬜ | T04 | d | s | — |
| ⬜ | T05 | e | s | — |
| ⬜ | T06 | f | s | — |'

mkrepo "## Sprint one

Options: --max-tasks 10

$HDR
$SIX

## Sprint two

Options: --max-tasks 4

$HDR
| ⬜ | T07 | g | s | — |"
check "a later section's ceiling does not cap this run" 0 "sprint boundary" "max-tasks: 10 → 4"
[ "$(git log --oneline | grep -c stub)" = 6 ] &&
	ok "...all six of sprint one's rows ran" || no "the run stopped inside sprint one"

# Identical declarations are not a boundary: an author who repeated a value harmlessly must not
# have the run chopped in half over it.
mkrepo "## Sprint one

Options: --max-tasks 10

$HDR
| ⬜ | T01 | a | s | — |

## Sprint two

Options: --max-tasks 10

$HDR
| ⬜ | T02 | b | s | — |"
check "sections agreeing is not a boundary" 0 "No ⬜ sprint tasks left"
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	ok "...so the run walks straight into sprint two" || no "stopped at a boundary that is not one"

# `Branch:` was always row-scoped, but only ever read once — so a run that crossed a heading kept
# committing sprint two's work to sprint one's branch, silently.
mkrepo "## Sprint one

Branch: \`sprint\`

$HDR
| ⬜ | T01 | a | s | — |

## Sprint two

Branch: \`plan/two\`

$HDR
| ⬜ | T02 | b | s | — |"
check "a later Branch: ends the run, not the branch" 0 "sprint boundary" "branch: sprint → plan/two"
onbranch sprint "...leaving us on sprint one's branch"
[ "$(git log --oneline | grep -c stub)" = 1 ] &&
	ok "...with sprint two's row untouched" || no "sprint two committed to sprint one's branch"

# The per-task half of `Options:` is the half that *does* follow the row: it is read fresh when a
# session is spawned, so "sprint one at haiku, sprint two at sonnet" is a thing a plan may say.
mkrepo "## Sprint one

Options: --model haiku

$HDR
| ⬜ | T01 | a | s | — |

## Sprint two

Options: --model sonnet

$HDR
| ⬜ | T02 | b | s | — |"
check "per-task flags follow the row" 0 "No ⬜ sprint tasks left"
grep -qx sonnet "$ARGS_LOG" && ! grep -qx haiku "$ARGS_LOG" &&
	ok "...the second task ran on sprint two's model" || no "model not re-resolved per task"

# A later section's flags are applied when the run reaches it — so its typo is a refusal now, not
# an exit code six tasks in.
mkrepo "## Sprint one

Options: --max-tasks 2

$HDR
| ⬜ | T01 | a | s | — |

## Sprint two

Options: --wat 1

$HDR
| ⬜ | T02 | b | s | — |"
check "a typo in a section not yet reached" 1 "PROGRESS.md:13 — Unknown option --wat"

mkrepo "## Sprint one

Options: --max-tasks 2

$HDR
| ⬜ | T01 | a | s | — |

## Sprint two

Options: --max-tasks nope

$HDR
| ⬜ | T02 | b | s | — |"
check "a bad value in a section not yet reached" 1 "PROGRESS.md:13 — --max-tasks must be a positive"

echo
echo "Options:"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
refuse "unknown option" "Unknown option --wat" docs/plan --wat
refuse "bad effort" "must be one of" docs/plan --effort turbo
refuse "missing value" "needs a value" docs/plan --model
refuse "two plan dirs" "Expected one plan directory" docs/plan docs/other
refuse "non-numeric ceiling" "must be a positive number" docs/plan --max-tasks abc
refuse "negative ceiling" "must be a positive number" docs/plan --budget -5
refuse "task budget over sprint" "no task could ever start" docs/plan --budget 2 --task-budget 5
refuse "no plan dir" "sprint <plan-dir>" --model haiku

mkrepo "Options: --max-tasks 3

$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--dry-run" check "the rehearsal names the ceiling's source" 0 \
	"limits: 3 tasks" "source: docs/plan/PROGRESS.md:3" "in force for T01"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
rm -f "$ARGS_LOG"
ARGS="--dry-run --model haiku --effort xhigh" check "dry run" 0 "would run T01"
[ ! -e "$ARGS_LOG" ] && ok "...spawned no agent" || no "dry run called claude"
[ -z "$(git status --porcelain)" ] && [ ! -d docs/plan/.runs ] &&
	ok "...and left no artifacts" || no "dry run wrote something"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--model haiku --effort low" check "model + effort forwarded" 0 "No ⬜ sprint tasks left"
grep -qx -- "--model" "$ARGS_LOG" && grep -qx haiku "$ARGS_LOG" &&
	grep -qx -- "--effort" "$ARGS_LOG" && grep -qx low "$ARGS_LOG" &&
	ok "...as --model haiku --effort low" || no "flags missing from the claude invocation"
# The third thing the driver pins, and the one a CLI upgrade moved by itself: left to the CLI's
# default, the window went from 200k to 1M and no session compacted any more.
grep -qx -- "--autocompact" "$ARGS_LOG" && grep -qxE '[0-9]+k' "$ARGS_LOG" &&
	ok "...and the context window is pinned beside them" || no "--autocompact not passed"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
ARGS="" check "activity drives a stream-json session" 0 "⋯ 0:00 verifying sh test.sh" \
	"No ⬜ sprint tasks left"
grep -qx -- "stream-json" "$ARGS_LOG" && grep -qx -- "--verbose" "$ARGS_LOG" &&
	ok "...as --output-format stream-json --verbose" || no "stream-json not requested"
ls docs/plan/.runs/T01-*.jsonl >/dev/null 2>&1 &&
	grep -q '"type":"result"' docs/plan/.runs/T01-*.jsonl &&
	ok "...leaving the whole stream in .runs/*.jsonl" || no "no .jsonl run log"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--no-activity" check "--no-activity asks for one json blob" 0 "No ⬜ sprint tasks left"
grep -qx -- "json" "$ARGS_LOG" && ! grep -qx -- "stream-json" "$ARGS_LOG" &&
	ok "...as --output-format json" || no "stream-json requested anyway"
ls docs/plan/.runs/T01-*.json >/dev/null 2>&1 &&
	! ls docs/plan/.runs/T01-*.jsonl >/dev/null 2>&1 &&
	ok "...leaving the verdict in .runs/*.json" || no "no .json run log"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
out="$(PLAN=docs/plan node "$DRIVER" docs/plan --no-activity 2>&1)"
printf '%s' "$out" | grep -q "T01 verified" && ! printf '%s' "$out" | grep -q "verifying" &&
	ok "...and no line for the verification either" || no "--no-activity printed a verifying line"

# A driver that dies outright runs none of its exits, so what it leaves is what was on disk at the
# kill. The run log has to be there already, written as the session streamed, and the `current`
# marker has to name the row (SPEC §2.3). A machine out of swap takes a driver down mid-row
# exactly this way.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
rm -f "$TMP/stub.pid"
PLAN=docs/plan STUB_LATE=20 STUB_PIDFILE="$TMP/stub.pid" node "$DRIVER" docs/plan \
	>/dev/null 2>&1 &
drv=$!
for _ in $(seq 1 150); do
	grep -qs '"subtype":"init"' docs/plan/.runs/T01-*.jsonl && break
	sleep 0.2
done
kill -9 "$drv" 2>/dev/null
wait "$drv" 2>/dev/null
# The stub outlives a SIGKILLed driver, as a real session would. It is this test's own process,
# so it is killed by the pid it wrote, not by pattern. Its `sleep` child ends by itself.
[ -s "$TMP/stub.pid" ] && kill -9 "$(cat "$TMP/stub.pid")" 2>/dev/null
grep -qs '"subtype":"init"' docs/plan/.runs/T01-*.jsonl &&
	ok "a SIGKILLed driver leaves the run log it had streamed" ||
	no "no run log on disk after the driver was killed mid-session"
grep -qs '^T01 · started' docs/plan/.runs/current &&
	ok "...and the current marker naming the row" || no "no current marker naming T01"
ARGS="--dry-run" check "the rehearsal after reports the dead row" 0 "died mid-row" "T01 · started"
[ -e docs/plan/.runs/current ] && ok "...and leaves the marker for the real run" ||
	no "the rehearsal cleared the marker"
check "the real run after reports it too" 0 "died mid-row" "Stale lock"
[ ! -e docs/plan/.runs/current ] && ok "...then clears it" || no "the marker outlived a real run"

# Ctrl-C mid-row ends what the session left in the background as well. That job ignores SIGINT,
# outlives the session and is reparented to init, where no walk of the tree finds it any more:
# the signal handler's own walk is the only record of it.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
rm -f "$TMP/orphan.pid"
PLAN=docs/plan STUB_LATE=20 STUB_ORPHAN="$TMP/orphan.pid" node "$DRIVER" docs/plan \
	> "$TMP/abort.out" 2>&1 &
drv=$!
for _ in $(seq 1 150); do
	[ -s "$TMP/orphan.pid" ] && grep -qs '"subtype":"init"' docs/plan/.runs/T01-*.jsonl && break
	sleep 0.2
done
start=$SECONDS
kill -INT "$drv"
wait "$drv"
got=$?
orphan="$(cat "$TMP/orphan.pid" 2>/dev/null)"
# init reaps it, but not necessarily before this line runs.
for _ in $(seq 1 10); do
	[ -n "$orphan" ] && kill -0 "$orphan" 2>/dev/null || break
	sleep 0.2
done
if [ -z "$orphan" ]; then
	no "Ctrl-C: the stub never started its background job"
elif kill -0 "$orphan" 2>/dev/null; then
	no "Ctrl-C left the session's background job running (pid $orphan)"
	kill -9 "$orphan" 2>/dev/null
else
	ok "Ctrl-C ends the session's background job too"
fi
[ "$got" = 130 ] && [ $((SECONDS - start)) -lt 10 ] &&
	ok "...exits 130, inside the abort deadline" ||
	{ no "exit $got after $((SECONDS - start))s"; sed 's/^/      /' "$TMP/abort.out"; }
[ ! -e docs/plan/.runs/lock ] && [ ! -e docs/plan/.runs/current ] &&
	ok "...and leaves no lock and no current marker" || no "an aborted run left its lock or marker"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
check "a run that ends leaves no marker" 0 "No ⬜ sprint tasks left"
[ ! -e docs/plan/.runs/current ] && ok "...the row's marker is cleared" ||
	no "a run that ended left .runs/current behind"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_MODE=noflip check "a stop leaves no marker" 2 "claims done but"
[ ! -e docs/plan/.runs/current ] && ok "...the stop's exit clears it too" ||
	no "a stopped run left .runs/current behind"

# A live driver's marker is that driver's, not a leftover: this shell stands in for it.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
mkdir -p docs/plan/.runs && echo $$ > docs/plan/.runs/lock &&
	echo "T01 · started now · driver pid $$" > docs/plan/.runs/current
out="$(PLAN=docs/plan node "$DRIVER" docs/plan --dry-run 2>&1)"
! printf '%s' "$out" | grep -q "died mid-row" &&
	ok "a live driver's marker is not reported as dead" ||
	no "a rehearsal beside a live run called its row dead"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
ARGS="--max-tasks 1" check "--max-tasks caps the loop" 0 ""
[ "$(git log --oneline | grep -c stub)" = 1 ] &&
	ok "...one task ran, not two" || no "--max-tasks ignored"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
# (a multi-word command, `Verify: sh test.sh`, is exercised by every other scenario)
ARGS="--test-cmd false --no-baseline" check "--test-cmd is used to verify" 2 \
	"Verification fails (exit 1) after the task"

echo
echo "Confinement (what holds however a command is spelled — SPEC §5):"

# `Bash(git push*)` on the deny list stops `git push` and lets `git -C . push` through, and agents
# spell git that way constantly. What stops a push is git's own configuration, inherited by the
# whole session tree — so the stub pushes exactly the way the deny rule cannot see.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_PUSH="$TMP/push.out" check "a task that tries to push anyway" 0 "No ⬜ sprint tasks left"
grep -q "push-blocked-by-sprint" "$TMP/push.out" && grep -q "^exit 128" "$TMP/push.out" &&
	ok "...is stopped by git itself, spelled as git -C . push" ||
	no "the push was not blocked: $(tr '\n' ' ' < "$TMP/push.out")"

# A deny list has to know what to deny, and the CLI keeps adding tools. Naming the ones a session
# has is the limit that does not go stale.
tools="$(awk 'p { print; exit } $0 == "--tools" { p = 1 }' "$ARGS_LOG")"
case ",$tools," in
	*,Agent,* | *,Workflow,* | *,WebFetch,* | *,WebSearch,* | *,CronCreate,*)
		no "the session was handed a tool it must not have: $tools" ;;
	*,Bash,*) ok "...and the session is given its tools by name: $tools" ;;
	*) no "--tools not passed (got '$tools')" ;;
esac
grep -q 'Bash(pkill' "$ARGS_LOG" && grep -q 'Bash(killall' "$ARGS_LOG" &&
	ok "...with a pattern kill on the deny list" || no "pkill/killall not denied"
! grep -qx -- "--append-system-prompt-file" "$ARGS_LOG" &&
	ok "...and no rules file when SPRINT_RULES is empty" || no "a rules file was passed anyway"

# `--setting-sources project` keeps the operator's permissions out of a task session and their
# CLAUDE.md with them, so the rules written for every session reached every session but these.
printf 'Kill by PID, never by pattern.\n' > "$TMP/rules.md"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
SPRINT_RULES="$TMP/rules.md" check "standing instructions are handed over" 0 "No ⬜ sprint tasks left"
grep -qx -- "--append-system-prompt-file" "$ARGS_LOG" && grep -q '/rules\.md$' "$ARGS_LOG" &&
	ok "...as a file appended to the system prompt" || no "the rules file did not reach the session"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
SPRINT_RULES="$TMP/rules.md" ARGS="--dry-run" check "...and the rehearsal names the file" 0 \
	"rules: .*rules\.md" "tools: .*Bash.*git push blocked"
SPRINT_RULES="$TMP/no-such-rules.md" check "a rules file that is not there" 1 "not a readable file"
[ ! -e "$TMP_CALLS" ] && ok "...refuses before anything is spawned" || no "a session ran without its rules"

# The prompt is the only convention text a driven agent sees, so the rules live in it or nowhere.
ARGS="--dry-run" check "the prompt carries the convention's own rules" 0 \
	"The premise" "Done when" "by the PID you captured" "the web is not available"

echo
echo "Verification (the plan says how, and every command has to pass):"

mkrepo "Verify: echo one
Verify: echo two

$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--dry-run" check "Verify: is read as a list" 0 "verify: echo one" "echo two"

# §1.2 — the fence is what stops format-on-save eating the block; the reader is blind to it.
mkrepo "## Sprint

\`\`\`sprint
Branch: \`sprint\`
Verify: echo one
Verify: echo two
\`\`\`

$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--dry-run" check "a fenced block reads the same" 0 "verify: echo one" "echo two"

mkrepo "Verify: true
Verify: exit 3

$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
ARGS="--no-baseline" check "a later Verify: still halts the sprint" 2 \
	"Verification 2 of 2 fails (exit 3)"
[ "$(git log --oneline | grep -c stub)" = 1 ] &&
	ok "...on the first failure, before T02" || no "T02 ran anyway"

# A kill from outside the run is not a failing suite, and "fails (exit 143)" read as one: a
# `pkill -f "node --test"` in another session took out a green verification mid-run.
mkrepo "Verify: kill -TERM \$\$

$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--no-baseline" check "a killed verification says so" 2 \
	"Verification was killed by SIGTERM (exit 143)" "driver did not send that SIGTERM"

mkrepo "Verify: exit 3

$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--test-cmd true" check "--test-cmd replaces the whole list" 0 "No ⬜ sprint tasks left"

mkrepo "Options: --test-cmd true
Verify: exit 3

$HDR
| ⬜ | T01 | a | s | — |"
check "a plan declaring both is told so" 0 "declares both --test-cmd and Verify:"

echo
echo "The baseline (the same commands, once, before the first task — SPEC §2):"

# A sprint started on a red suite blames its first task for a failure that predates it, and the
# task finds that out a long session in.
rm -f "$NTFY_LOG"
TESTCMD='exit 7' mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--notify sprint-e2e" check "a red baseline refuses the run" 1 \
	"Verification fails (exit 7) before any task ran" "baseline is red, so nothing was started"
[ ! -e "$TMP_CALLS" ] && ok "...before any session is spawned" || no "a task ran on a red baseline"
notified 1 "...and says so as a refusal, not as a task that failed" \
	"Title: sprint docs/plan: refused to start" "baseline is red"

# Once per run, not once per task: one line for the baseline, one for each task after it.
rm -f "$TMP/vcount"
mkrepo "Verify: echo x >> $TMP/vcount

$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
check "a green baseline lets the run start" 0 "Baseline — echo x" "green · " "No ⬜ sprint tasks left"
[ "$(wc -l < "$TMP/vcount" | tr -d ' ')" = 3 ] &&
	ok "...and runs once, ahead of the two tasks" ||
	no "the verify command ran $(wc -l < "$TMP/vcount" | tr -d ' ') times, wanted 3"

rm -f "$TMP/vcount"
mkrepo "Verify: echo x >> $TMP/vcount

$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--dry-run" check "a rehearsal names the baseline" 0 "baseline: .*not run in a rehearsal"
[ ! -e "$TMP/vcount" ] && ok "...and does not run it — it executes project code" ||
	no "the rehearsal ran the verification"
mkdir -p docs/plan/.runs && touch docs/plan/.runs/STOP
check "nothing to start, nothing to verify" 0 "STOP file present"
[ ! -e "$TMP/vcount" ] && ok "...a run that starts no task runs no baseline" ||
	no "the baseline ran for a run that was already stopped"
ARGS="--no-baseline" check "--no-baseline skips it" 0 "No ⬜ sprint tasks left"
[ "$(wc -l < "$TMP/vcount" | tr -d ' ')" = 1 ] &&
	ok "...leaving only the check after the task" || no "the baseline ran anyway"

# For a plan whose first row is what makes the commands pass at all, the plan says so itself.
TESTCMD='exit 7' mkrepo "Options: --no-baseline
Verify: sh test.sh

$HDR
| ⬜ | T01 | a | s | — |"
check "a plan may declare --no-baseline" 2 "Verification fails (exit 7) after the task"
[ "$(cat "$TMP_CALLS")" = 1 ] && ok "...so the task ran, and was then judged" || no "no task ran"

echo
echo "Light rows (a slow command is postponed for them, never dropped — SPEC §2.4):"

HDRV='| Status | ID | Task | Source | Verify | Commit |
|----|------|--------|--------|--------|--------|'
# lines <file> — how many times a counting command has run
lines() { [ -f "$1" ] && wc -l < "$1" | tr -d ' ' || echo 0; }
COUNTED="Verify: echo q >> $TMP/quick
Verify-slow: echo s >> $TMP/slow"

# Three docs rows at the end of a plan cost three runs of the slow suite. Now they cost one.
rm -f "$TMP/quick" "$TMP/slow"
mkrepo "$COUNTED

$HDRV
| ⬜ | T01 | code | s | — | — |
| ⬜ | T02 | docs | s | light | — |
| ⬜ | T03 | more docs | s | light | — |"
check "a light row leaves the slow command out" 0 \
	"light · verified without .echo s" "Postponed — echo s .*left out for T02, T03" \
	"⋯ 0:00 verifying 2/2 echo s" "⋯ 0:00 verifying echo s" "green · " \
	"No ⬜ sprint tasks left"
[ "$(lines "$TMP/quick")" = 4 ] && ok "...the quick one ran for the baseline and for every row" ||
	no "the quick command ran $(lines "$TMP/quick") times, wanted 4"
[ "$(lines "$TMP/slow")" = 3 ] &&
	ok "...the slow one for the baseline, for T01, and once for both light rows" ||
	no "the slow command ran $(lines "$TMP/slow") times, wanted 3"

# The next row that is not light pays for the ones before it, so nothing is left for the end.
rm -f "$TMP/quick" "$TMP/slow"
mkrepo "$COUNTED

$HDRV
| ⬜ | T01 | docs | s | light | — |
| ⬜ | T02 | code | s | — | — |"
check "the next full row pays for a light one" 0 "No ⬜ sprint tasks left"
[ "$(lines "$TMP/slow")" = 2 ] && ok "...so the slow command ran for the baseline and T02 only" ||
	no "the slow command ran $(lines "$TMP/slow") times, wanted 2"

# Every way out of the loop pays, not only "complete": here a ceiling ends the run after T01.
rm -f "$TMP/quick" "$TMP/slow"
mkrepo "$COUNTED

$HDRV
| ⬜ | T01 | docs | s | light | — |
| ⬜ | T02 | code | s | — | — |"
ARGS="--max-tasks 1" check "a run that stops early still pays" 0 \
	"Postponed — echo s .*left out for T01" "green · "
[ "$(lines "$TMP/slow")" = 2 ] && ok "...once, over the one row it landed" ||
	no "the slow command ran $(lines "$TMP/slow") times, wanted 2"

# A first row that happens to be light must not leave the slow command unproven for the rest.
mkrepo "Verify: true
Verify-slow: exit 7

$HDRV
| ⬜ | T01 | docs | s | light | — |"
check "the baseline is the whole list regardless" 1 \
	"Verification 2 of 2 fails (exit 7) before any task ran"
[ ! -e "$TMP_CALLS" ] && ok "...so a red slow command still refuses the run" ||
	no "a task ran on a red baseline"

# The point of postponing rather than skipping: \`light\` is the plan's guess about a commit that
# did not exist yet. A light row that breaks the slow command is caught before the run reports.
rm -f "$NTFY_LOG"
mkrepo "Verify: true
Verify-slow: ! grep -q '^| ✅ | T02' docs/plan/PROGRESS.md

$HDRV
| ⬜ | T01 | code | s | — | — |
| ⬜ | T02 | docs | s | light | — |"
ARGS="--notify sprint-e2e" check "a postponed command that fails" 2 \
	"✅ T02 verified" "Verification fails (exit 1) for the .light. row T02" \
	"Every commit since that command last passed belongs to T02"
notified 1 "...is a run that needs you, not a sprint that completed" \
	"Title: sprint docs/plan: needs you" "postponed verification failed"

# Red after a later row, on a command the light row before it never ran: the row that happened to
# be next must not take the blame alone.
mkrepo "Verify: true
Verify-slow: ! grep -q '^| ✅ | T01' docs/plan/PROGRESS.md

$HDRV
| ⬜ | T01 | docs | s | light | — |
| ⬜ | T02 | code | s | — | — |"
check "a failure after a light row names it" 2 \
	"Verification 2 of 2 fails (exit 1) after the task" \
	"T01 was verified without that command" "rather than T02's"

# A debt is only paid on the tree the light row left. T02 commits and then fails its own check, so
# the slow command is not run over that: the row still owed is named instead.
rm -f "$TMP/slow"
mkrepo "Verify: ! grep -q '^| ✅ | T02' docs/plan/PROGRESS.md
Verify-slow: echo s >> $TMP/slow

$HDRV
| ⬜ | T01 | docs | s | light | — |
| ⬜ | T02 | code | s | — | — |"
check "a debt the run cannot pay is said" 2 \
	"Verification 1 of 2 fails (exit 1) after the task" \
	"T01 was verified without .echo s.*run ended before that passed over it"
[ "$(lines "$TMP/slow")" = 1 ] && ok "...and nothing is run over another row's failure" ||
	no "the slow command ran $(lines "$TMP/slow") times, wanted 1 (the baseline)"

mkrepo "Verify: echo one
Verify-slow: echo slow

$HDRV
| ⬜ | T01 | docs | s | light | — |"
ARGS="--dry-run" check "a rehearsal shows what a light row leaves out" 0 \
	"verify: echo one" "later:  echo slow" "T01 is a .light. row" \
	"baseline: all 2 commands run once before T01" \
	"Not on that list for this row: .echo slow."

# Verified by everything, which costs time and not safety — so it is said, not refused.
mkrepo "Verify: true

$HDRV
| ⬜ | T01 | docs | s | light | — |"
check "light with no command declared slow" 0 \
	"T01 is marked .light., but no .Verify-slow:. command is declared" "No ⬜ sprint tasks left"

mkrepo "$HDRV
| ⬜ | T01 | a | s | pnpm test | — |"
check "a Verify cell naming a command" 1 "do not parse" "Verify cell must be"

# Not a directive, so it would be skipped — and the slow command would silently never run.
mkrepo "Verify: true
Verify-heavy: echo e2e

$HDRV
| ⬜ | T01 | a | s | — | — |"
check "a misspelt Verify-slow:" 1 "spelled like a directive" "Verify-heavy:. is not a directive"

RAW=1 mkrepo "Verify-slow: echo e2e

$HDRV
| ⬜ | T01 | a | s | light | — |"
check "a light row with only slow commands" 1 "verified by nothing" "T01 (line"
[ ! -e "$TMP_CALLS" ] && ok "...spawns nothing" || no "a task ran with nothing to verify it"

echo
echo "No verification command (a refusal — the driver does not guess one):"

RAW=1 mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
check "a tracker that declares no Verify:" 1 "declares no .Verify:. command for T01"
[ ! -e "$TMP_CALLS" ] && ok "...spawns nothing" || no "a task ran with nothing to verify it"
ARGS="--dry-run" check "...and the rehearsal predicts the refusal" 1 "declares no .Verify:. command"
ARGS="--test-cmd true" check "...unless --test-cmd supplies one" 0 "No ⬜ sprint tasks left"

echo
echo "Timeouts (the result event ends a session; a killed one is read before it is judged):"

# The real CLI stays up after its result event while a background task the agent never collected
# is still running — 21 minutes, once, until the deadline killed it and the kill got reported as
# the verdict. The result event is the end of the session; the process exit is not.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
start=$SECONDS
STUB_LINGER=60 ARGS="--task-timeout 90" check "a session outliving its own result" 0 \
	"did not exit" "done · .0.50 (total .0.50) · .* · exit 0" "No ⬜ sprint tasks left"
[ $((SECONDS - start)) -lt 30 ] &&
	ok "...was ended on the result event, in seconds, not at the deadline" ||
	no "...took $((SECONDS - start))s — waited for the lingering process"
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	ok "...and the loop carried on to T02" || no "the loop stopped after the ended session"

# The other side of that heuristic: not every result event is the end. The model stream idles out,
# the CLI reports it, re-inits and carries on — and a driver reading that as the end SIGINTs the
# session seconds into that recovery, with its files written and not yet committed.
# The interim result is 8s ahead of the real one, i.e. beyond the 5s grace that would have killed it.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
STUB_STREAM_ERROR=8 ARGS="--task-timeout 90" check "a session that survives a stream error" 0 \
	"interim result" "Stream idle timeout" "done · .0.50 (total .0.50)" "No ⬜ sprint tasks left"
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	ok "...was left alone to finish, and both rows landed" ||
	no "the recovering session was killed — only $(git log --oneline | grep -c stub) row(s) landed"

# The control: a session that never reports is the one case "timed out" is the honest verdict.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
STUB_SLEEP=60 ARGS="--task-timeout 2" check "a session that never reports" 2 \
	"failed · .0.00 (total .0.00)" "timed out after 2s" "did not complete"
[ "$(git log --oneline | grep -c stub)" = 0 ] &&
	ok "...stopped there, with nothing recorded" || no "something ran or was recorded after a timeout"

# The verdict arrives on the deadline's SIGINT, inside the kill grace: the kill is not the verdict,
# the cost counts, the work is checked like any other — and the loop still stops (§3.1).
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
STUB_LATE=60 ARGS="--task-timeout 2" check "a verdict written on the deadline kill" 2 \
	"done · .0.50 (total .0.50) · .* · exit 124" "holds its verdict" "agree it is done" \
	"Recorded 1 commit hash: T01"
[ "$(git log --oneline | grep -c stub)" = 1 ] &&
	ok "...verified, then stopped before T02" || no "T02 ran after a timeout"

echo
echo "A transient API error (the driver's only retry — SPEC §3.1):"

# The whole point: a 529 stopped a multi-task sprint dead and reported "Task did not complete" for
# a row nothing had been done to. One retry and the row lands.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
STUB_API_ERROR=529 STUB_API_ERROR_TIMES=1 ARGS="--api-retry-backoff 1" \
	check "a 529 is waited out, not reported" 0 \
	"Nothing was changed" "Retrying in 1s (attempt 2 of 4)" "attempt 2" "No ⬜ sprint tasks left"
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	ok "...and both rows ran" || no "the retried row or the one after it did not land"

# An outage that outlasts the retries. Nothing was spent on the row and nothing was left behind, so
# re-running is the whole remedy — exit 0, not the ❌ that used to greet this.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_API_ERROR=529 ARGS="--api-retries 1 --api-retry-backoff 1" \
	check "an outage that outlasts the retries" 0 \
	"T01 never ran" "no retries left of 1" "Nothing was committed"
[ "$(git log --oneline | grep -c stub)" = 0 ] && [ -z "$(git status --porcelain)" ] &&
	ok "...leaving no commit and a clean tree" ||
	no "the run left something behind: $(git status --porcelain)"
grep -q '^| ⬜ | T01' docs/plan/PROGRESS.md &&
	ok "...and the tracker untouched" || no "T01 no longer reads ⬜"

# --api-retries 0 is "do not wait", not "call it a failure": the row still never ran.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_API_ERROR=529 ARGS="--api-retries 0" check "--api-retries 0 waits for nothing" 0 \
	"T01 never ran" "so no second attempt"
# The retry budget is part of what a rehearsal has to show, or it is a ceiling nobody saw coming.
ARGS="--dry-run" check "...and a rehearsal names the default" 0 "3 API retries"
ARGS="--dry-run --api-retries 0" check "...and names it being off" 0 "no API retries"
refuse "a negative --api-retries" "must be a number >= 0" docs/plan --api-retries -1

# The other kind of API error: 401 is an account to go and fix, and retrying only spends the clock
# rediscovering that. It stops the run exactly as before.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_API_ERROR=401 ARGS="--api-retry-backoff 1" check "a 401 is not retried" 2 \
	"API error 401" "did not complete"
[ "$(cat "$TMP_CALLS")" = 1 ] &&
	ok "...after exactly one session" || no "the driver retried a 401 ($(cat "$TMP_CALLS") sessions)"

# The gate that makes the retry safe: a session that had already changed the repository is not
# something to run again, whatever the API said on the way out.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_API_ERROR=529 STUB_API_ERROR_DIRTY=1 ARGS="--api-retry-backoff 1" \
	check "a session that had already changed things" 2 \
	"not a clean retry" "did not complete"
[ "$(cat "$TMP_CALLS")" = 1 ] &&
	ok "...after exactly one session" || no "it was retried anyway ($(cat "$TMP_CALLS") sessions)"

# §3.4: the ending has to reach the phone as what it is — nothing broke, so not the ⚠️ buzz.
rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_API_ERROR=529 ARGS="--notify sprint-e2e --api-retries 1 --api-retry-backoff 1" \
	check "the outage reports as stopped early" 0 "T01 never ran"
notified 1 "...quietly, and says the row never ran" \
	"Title: sprint docs/plan: stopped early" "Priority: 3" "T01 never ran"

echo
echo "The usage window (a subscription's own ceiling — SPEC §3.1, §4):"

# The limit arrives as a 429, exactly like an overload, and is nothing like one: it clears at a time
# the stream names. Backing off against it at 30s/90s/270s is three more sessions refused within
# two seconds each.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
start=$SECONDS
STUB_LIMIT=2 STUB_LIMIT_TIMES=1 ARGS="--api-retry-backoff 1" \
	check "a usage limit is waited out to its reset" 0 \
	"5-hour usage limit refused T01" "Waiting until" "attempt 2" "No ⬜ sprint tasks left"
[ "$(cat "$TMP_CALLS")" = 2 ] && [ $((SECONDS - start)) -ge 2 ] &&
	ok "...by one more session, started after the reset and not before" ||
	no "ran $(cat "$TMP_CALLS") session(s) in $((SECONDS - start))s"

# A reset the run has no room to wait for: the row never ran and nothing is broken, so the run ends
# healthy — and says when to come back, which is the one thing an outage cannot say.
rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_LIMIT=99999 ARGS="--notify sprint-e2e --api-retry-backoff 1" \
	check "a reset beyond the run deadline ends the run" 0 \
	"T01 never ran" "5-hour usage limit was reached, and resets at" \
	"leaves no room to wait" "re-run the sprint after"
[ "$(cat "$TMP_CALLS")" = 1 ] &&
	ok "...after one session, not four refused in a row" ||
	no "the limit was retried into ($(cat "$TMP_CALLS") sessions)"
notified 1 "...and reports as stopped early, not as a failure" \
	"Title: sprint docs/plan: stopped early" "usage limit was reached"

# The expensive one: the window runs out with the row half done. Nothing to retry — but the session
# is on disk and can finish once the window has reset, so the stop names it and says when.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_LIMIT=60 STUB_LIMIT_DIRTY=1 ARGS="--api-retry-backoff 1" \
	check "a usage limit that lands mid-row" 2 \
	"not a clean retry" "cut off by the 5-hour usage limit, which resets at" \
	"claude --resume 5e55105e-" "did not complete"
[ "$(cat "$TMP_CALLS")" = 1 ] &&
	ok "...after exactly one session" || no "it was retried anyway ($(cat "$TMP_CALLS") sessions)"

# Better than being cut off is not starting: once the CLI warns that the five-hour window is nearly
# used, the next row waits for the reset.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
STUB_WARN=2 STUB_WARN_TIMES=1 ARGS="--api-retry-backoff 1" \
	check "a nearly used window is waited out before the next row" 0 \
	"5-hour usage window is nearly used (93%)" "before T02" "No ⬜ sprint tasks left"
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	ok "...and both rows land" || no "the run did not carry on after the wait"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
STUB_WARN=99999 check "...or the run ends before a row that would be cut off" 0 \
	"nearly used (93%)" "Stopping before T02" "re-run the sprint after"
[ "$(git log --oneline | grep -c stub)" = 1 ] && grep -q '^| ⬜ | T02' docs/plan/PROGRESS.md &&
	ok "...leaving T02 ⬜, not started" || no "T02 was started into a spent window"

# The seven-day window warns from a long way out, and its last tenth is still dozens of tasks.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
STUB_WARN=99999 STUB_WARN_TYPE=seven_day \
	check "a seven-day warning does not hold a run back" 0 "No ⬜ sprint tasks left"
[ "$(git log --oneline | grep -c stub)" = 2 ] &&
	ok "...both rows ran" || no "a seven-day warning stopped the run"

# A wait that can be hours long has to end when someone asks: the STOP file, within seconds.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
PLAN=docs/plan STUB_WARN=300 node "$DRIVER" docs/plan --api-retry-backoff 1 \
	> "$TMP/wait.out" 2>&1 &
drv=$!
for _ in $(seq 1 150); do
	grep -qs "Waiting until" "$TMP/wait.out" && break
	sleep 0.2
done
start=$SECONDS
touch docs/plan/.runs/STOP
wait "$drv"
got=$?
[ "$got" = 0 ] && grep -q "STOP file present" "$TMP/wait.out" && [ $((SECONDS - start)) -lt 30 ] &&
	ok "the STOP file ends a wait for the window, in seconds" ||
	{ no "exit $got after $((SECONDS - start))s"; sed 's/^/      /' "$TMP/wait.out"; }
[ ! -e docs/plan/.runs/STOP ] && ok "...and is consumed" || no "STOP survived the wait"

# The session is on disk whatever went wrong, and reopening it is the cheapest way to find out why.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_MODE=noflip STUB_OUTCOME=blocked check "a blocked row names its session" 2 \
	"Needs a decision" "claude --resume 5e55105e-"

echo
echo "Commit hashes (a commit cannot hold its own hash, so the driver records them after):"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
check "recorded once, at the end of the run" 0 "Recorded 2 commit hashes: T01, T02"
recorded_ok=1
for id in T01 T02; do
	h="$(awk -F'|' -v id=" $id " '$3 == id { gsub(/ /, "", $(NF - 1)); print $(NF - 1) }' \
		docs/plan/PROGRESS.md)"
	git merge-base --is-ancestor "$h" HEAD 2>/dev/null ||
		{ no "$id records $h, which is not on the branch"; recorded_ok=0; break; }
	[ "$(git log -1 --format=%s "$h" | cut -d: -f1)" = "$id" ] ||
		{ no "$id records $h, which is some other task's commit"; recorded_ok=0; break; }
done
[ "$recorded_ok" = 1 ] && ok "...each naming a commit that exists, on this branch, for that row"
check "a second run has nothing left to record" 0 "This run added no commits"

# A session that did not complete may still have flipped its row and committed. Recording that hash
# is honest bookkeeping — but a 🔖 two lines under a ❌ reads as a contradiction unless the driver
# says which of the two it stands behind.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_OUTCOME=failed check "a ✅ row the driver never checked" 2 "did not complete" \
	"Recorded 1 commit hash: T01" "did NOT verify it"

# A plan set kept in a gitignored directory. Committing the tracker fails on `git add`, which used
# to put the file back and warn on every run, so such a tracker never got a hash. The cells are the
# record; there is nothing to commit for them.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
git rm -rq --cached docs/plan
printf 'docs/plan/\n' > .gitignore
git add .gitignore && git -c user.email=t@t -c user.name=t commit -qm "plan set ignored"
STUB_TOUCH=work.txt check "a gitignored tracker" 0 \
	"Recorded 1 commit hash: T01 — the tracker is gitignored, no commit"
h="$(awk -F'|' '$3 == " T01 " { gsub(/ /, "", $(NF - 1)); print $(NF - 1) }' docs/plan/PROGRESS.md)"
[ "$(git log -1 --format=%s "$h" 2>/dev/null)" = "T01: stub" ] &&
	ok "...the cell naming T01's commit" || no "the cell reads '$h'"
[ "$(git log -1 --format=%s)" = "T01: stub" ] &&
	ok "...with no bookkeeping commit after it" || no "HEAD is '$(git log -1 --format=%s)'"
[ -z "$(git status --porcelain)" ] && ok "...and a clean tree" ||
	no "tree dirty: $(git status --porcelain)"

echo
echo "A task that archives its own plan set:"

mkrepo "$HDR
| ⬜ | T01 | archive the plan set | s | — |"
STUB_MODE=archive check "the tracker is followed, not lost" 0 \
	"followed to docs/_archive/plan/PROGRESS.md" "archived the plan set"
[ ! -e docs/plan ] && ok "...leaving no empty plan directory behind" || no "docs/plan survived"
ls docs/_archive/plan/.runs/T01-*.json* >/dev/null 2>&1 &&
	ok "...with the run log moved along to it" || no "the run log stayed at the old path"
[ -z "$(git status --porcelain)" ] &&
	ok "...and a clean tree, hashes recorded at the new path" ||
	no "tree dirty: $(git status --porcelain)"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
STUB_MODE=archive check "rows left behind are not silently stranded" 2 "1 ⬜ row left behind"

mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
STUB_MODE=delete check "a deleted tracker is not a rename" 2 "records no rename"

echo
echo "Notifications (exactly one message per run, however it ends):"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--notify sprint-e2e" check "a sprint that finishes" 0 "No ⬜ sprint tasks left"
notified 1 "...says complete, once, to the topic it was given" \
	"https://ntfy.sh/sprint-e2e" "Title: sprint docs/plan: complete"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⬜ | T02 | b | s | — |"
ARGS="--notify sprint-e2e" STUB_OUTCOME=failed check "a task that fails" 2 "did not complete"
notified 1 "...says needs you, and why" \
	"Title: sprint docs/plan: needs you" "Priority: 4" "T01 did not complete"

# §3.3: running dry on 🔒 rows alone is the plan working, not a failure — a quiet "your turn", never
# the same ⚠️ buzz as a session that broke.
rm -f "$NTFY_LOG"
mkrepo "$HDRD
| ⬜ | T01 | — | a | s | — |
| 🔒 | T02 | — | publish | s | — |
| ⬜ | T03 | T02 | b | s | — |"
ARGS="--notify sprint-e2e" check "a sprint handed over on 🔒 rows" 2 \
	"1 🔒 — yours to do · 1 ⬜ waiting on T02"
notified 1 "...says your turn, quietly — nothing broke" \
	"Title: sprint docs/plan: your turn" "Priority: 3" "Tags: raised_hand" \
	"1 🔒 — yours to do · 1 ⬜ waiting on T02"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |
| ⏸️ | T02 | b | s | — |
| 🔒 | T03 | publish | s | — |"
ARGS="--notify sprint-e2e" check "a sprint that runs dry on a ⏸ row" 2 "still ⏸"
notified 1 "...is a plan defect, so it does say needs you — even beside a 🔒" \
	"Title: sprint docs/plan: needs you" "Priority: 4" "1 still ⏸"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
echo dirt > junk.txt
ARGS="--notify sprint-e2e" check "a refusal to start" 1 "not clean before starting"
notified 1 "...is announced too — silence would read as 'still running'" \
	"Title: sprint docs/plan: refused to start"

rm -f "$NTFY_LOG"
TESTCMD='exit 1' mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--notify ntfy.sh/sprint-e2e --no-baseline" check "verification that fails" 2 \
	"Verification fails"
notified 1 "...carries the reason, and the host/topic form resolves" \
	"https://ntfy.sh/sprint-e2e" "verification failed after T01"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--notify sprint-e2e --dry-run" check "a rehearsal" 0 \
	"notify: https://ntfy.sh/sprint-e2e — not sent (--dry-run)"
[ "$(posts)" = 0 ] && ok "...names the target and sends nothing" || no "the rehearsal posted"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ✅ | T01 | first copy | s | x |
| ⬜ | T01 | second copy | s | — |"
ARGS="--notify sprint-e2e --dry-run" check "a rehearsal that refuses" 1 "Duplicate task ids"
[ "$(posts)" = 0 ] && ok "...is silent too — nothing was spent" || no "a refused rehearsal posted"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
check "no target configured" 0 "No ⬜ sprint tasks left"
[ "$(posts)" = 0 ] && ok "...sends nothing at all" || no "posted without a target"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
SPRINT_NTFY=sprint-e2e ARGS="--no-notify" check "--no-notify over an environment target" 0 \
	"No ⬜ sprint tasks left"
[ "$(posts)" = 0 ] && ok "...stays quiet for this run" || no "posted under --no-notify"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
ARGS="--notify https://ntfy.sh" check "a target naming no topic" 1 "names a server but no topic"
[ "$(posts)" = 0 ] && ok "...refuses before the run, and says nothing to nobody" ||
	no "posted to an unresolved target"

rm -f "$NTFY_LOG"
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
printf '\nOptions: --notify sprint-hijacked\n' >> docs/plan/PROGRESS.md
git add -A && git -c user.email=t@t -c user.name=t commit -qm "plan declares a target"
check "a plan cannot declare a target" 0 "No ⬜ sprint tasks left"
[ "$(posts)" = 0 ] && ok "...a topic is the operator's, not the tracker's" ||
	no "the tracker redirected the notification"

echo
echo "The driver's own documents (no plan, no repository, nothing spent):"

# Run from a directory that is not a repository: these must not need one. That is the whole of
# how a consumer gets the planning convention, so it has to work from npx in an empty folder.
mkdir -p "$TMP/nowhere" && cd "$TMP/nowhere" || exit 1
PKG_ROOT="$(cd "$(dirname "$DRIVER")/.." && pwd)"

# Through a pipe, compared byte for byte: a document is longer than a pipe's buffer, and an exit
# straight after the write truncates it without an error.
node "$DRIVER" --guide | cmp -s - "$PKG_ROOT/PLANNING.md" &&
	ok "--guide prints PLANNING.md whole, through a pipe" || no "--guide differs from PLANNING.md"
node "$DRIVER" --spec | cmp -s - "$PKG_ROOT/SPEC.md" &&
	ok "--spec prints SPEC.md whole, through a pipe" || no "--spec differs from SPEC.md"
[ "$(node "$DRIVER" --version)" = "$(node -p "require('$PKG_ROOT/package.json').version")" ] &&
	ok "--version is the manifest's" || no "--version does not match package.json"

refuse "a document flag beside a plan dir" "stands alone" docs/plan --guide
refuse "two document flags" "stands alone" --guide --spec
refuse "a document flag beside a run flag" "stands alone" --spec --dry-run
refuse "an unknown skill scope" "takes user or project" --install-skill everywhere

SKILL="$TMP/nowhere/.claude/skills/sprint-plan"
out="$(node "$DRIVER" --install-skill project 2>&1)"
[ $? = 0 ] && [ -f "$SKILL/SKILL.md" ] && cmp -s "$SKILL/PLANNING.md" "$PKG_ROOT/PLANNING.md" &&
	cmp -s "$SKILL/SPEC.md" "$PKG_ROOT/SPEC.md" &&
	ok "--install-skill project writes the skill and both documents" ||
	{ no "the project skill was not installed"; printf '%s\n' "$out" | sed 's/^/      /'; }
grep -q "sprint --install-skill project" "$SKILL/SKILL.md" &&
	ok "...and the skill says how it was installed" || no "the skill does not name its install"

node "$DRIVER" --install-skill project 2>&1 | grep -q "Updated" &&
	ok "...re-running it updates its own files" || no "a second install did not update"

printf 'somebody else wrote this\n' > "$SKILL/SKILL.md"
refuse "a skill it did not write" "was not written by this command" --install-skill project
[ "$(cat "$SKILL/SKILL.md")" = "somebody else wrote this" ] &&
	ok "...is left exactly as it was" || no "a foreign SKILL.md was overwritten"

out="$(HOME="$TMP/home" node "$DRIVER" --install-skill user 2>&1)"
[ $? = 0 ] && [ -f "$TMP/home/.claude/skills/sprint-plan/SKILL.md" ] &&
	ok "--install-skill user writes under \$HOME" ||
	{ no "the user skill was not installed"; printf '%s\n' "$out" | sed 's/^/      /'; }

# A plan cannot carry one: it is not a run option, and ignoring it would hide a mistake.
mkrepo "$HDR
| ⬜ | T01 | a | s | — |"
printf '\nOptions: --guide\n' >> docs/plan/PROGRESS.md
git add -A && git -c user.email=t@t -c user.name=t commit -qm "plan declares a document flag"
check "a plan cannot declare a document flag" 1 "not a run option"
[ ! -f "$TMP_CALLS" ] && ok "...and nothing was spent" || no "a session ran anyway"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]

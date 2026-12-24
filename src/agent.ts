/**
 * One task, one fresh `claude -p` session. The agent is told to do exactly one row and to return a
 * structured verdict rather than prose — that verdict is an *input* to the driver's own
 * verification (SPEC §2), never a substitute for it.
 */

import { writeFileSync } from "node:fs";
import process from "node:process";
import { type Activity, startActivity } from "./activity.ts";
import type { Cfg } from "./config.ts";
import { pushBlockEnv } from "./git.ts";
import { isAborting, onAbort, type RunResult, run } from "./proc.ts";
import type { Paths } from "./runs.ts";
import { ensureRunsDir, openRunLog } from "./runs.ts";
import type { Task } from "./tracker.ts";
import { type UsageWindow, usageEventOf } from "./usage.ts";

export type Verdict = Record<string, string>;

export const VERDICT_SCHEMA = {
	type: "object",
	properties: {
		task_id: { type: "string" },
		outcome: { type: "string", enum: ["done", "blocked", "failed"] },
		summary: { type: "string" },
		commit: { type: "string" },
		blocker: { type: "string" },
	},
	required: ["task_id", "outcome", "summary"],
};

/**
 * The whole of what a driven agent is told.
 *
 * It is the only convention text the session sees: the planning document that defines EXECUTE
 * lives in another repository and is not loaded, so a rule that is only written there does not
 * exist for a task. Two of its load-bearing ones had gone missing from here — check that the
 * premise still holds, and judge the work by the row's "Done when" — and plan authors had started
 * restating them in their own tracker headers to compensate. Anything the agent must do, or must
 * not, is said here or it is not said.
 *
 * `postponed` is what a `light` row leaves out of `verify` (SPEC §2.4). The session is told, for
 * two reasons: an agent that knows the repository will otherwise run the slow suite anyway, which
 * is the cost the row was marked to avoid; and `light` is the plan's prediction about this very
 * commit, so the agent is the first to know when it has stopped being true.
 */
export function prompt(t: Task, p: Paths, verify: string[], postponed: string[] = []): string {
	const cmds = verify.map((c) => `\`${c}\``);
	const light = postponed.length
		? `
   Not on that list for this row: ${postponed.map((c) => `\`${c}\``).join(", ")}. The tracker
   marks the row \`light\`, meaning the plan expects it to change nothing those slower
   checks cover, and the driver runs them later instead. If your change could affect
   them after all, run them too before you commit.`
		: "";
	return `You are executing one row of a multistep plan, unattended. Nobody is watching and
nobody can answer a question: a driver started you, and it checks your work when you finish.

Plan directory: ${p.dir}/

1. Read ${p.progress} first: its header, the sprint table and your row. On a large
   tracker, read the Decisions log entries your row cites rather than the whole log.
   Then read the source doc section for this task, including its "Done when" line.
2. Your task is EXACTLY this row and nothing else:
     ${t.id} — ${t.title}   (source: ${t.source})
   Do not start, finish or "quickly fix" any other task, and do not refactor
   anything the task does not require.
3. Before writing any code, check that the task still stands.
   - The premise. The plan was written against an earlier state of the code. If what the
     source section describes is no longer true (the file has moved, the problem is
     already fixed, the thing it builds on is not there), write NO code. Return outcome
     "blocked" saying what you found. Do not build something plausible in its place.
   - The decisions. If the task's "Open questions / decisions needed" are not already
     answered in the plan's Decisions log (in ${p.progress}, or in the decisions
     file it points to), write NO code. Return outcome "blocked" with the unresolved
     question in \`blocker\`.
   The same applies to anything you need to know but cannot obtain with the tools you
   have — the web is not available: return "blocked" naming what you needed. Never guess
   an API, a signature or a config format.
4. Otherwise: implement → add/adjust tests → run ${cmds.join(" then ")} and report
   the result honestly. Every one of them must pass; if any does not, return outcome
   "failed". The bar is the task's "Done when", not a green suite alone: if the commands
   pass and "Done when" is not met, the task is not done.${light}
   Wait for each command to finish before you go on. One you start in the background is
   waited for in the foreground — a Bash call that loops until it has exited, called
   again if it times out — never with Monitor or a second background job. Ending your
   turn while anything you started still runs ends the session: you are made to return
   your verdict at once, without its result, and the job is killed.
5. Flip ${t.id} to ✅ in ${p.progress} as part of this task, not at the end of some larger
   batch. Leave its Commit column as — and do not fill it in: a commit cannot contain
   its own hash, so the driver writes that cell itself once it has verified your work.
6. Commit atomically: "${t.id}: <short description>" — that subject line is how the
   driver finds your commit, so start it with the task id exactly as written. Leave the
   working tree clean. Stay on the current branch: do not push, do not create or switch
   branches, and do not rewrite history — no \`git commit --amend\`, not even of your own
   commit. The driver runs unattended and the human reviews later.
7. Stop only the processes you started, by the PID you captured when you started them.
   Never kill by pattern (\`pkill\`, \`killall\`, \`kill $(pgrep …)\`, \`lsof … | xargs kill\`):
   other sprints and sessions share this machine, and a pattern reaches theirs.
8. Return the structured verdict.`;
}

/**
 * The API statuses the server itself calls temporary: overloaded, rate limited, a gateway hiccup, a
 * request timeout. A session cut short by one of these did not *fail* the task — it never got to
 * attempt it, which is a different thing from every other way a task can end badly.
 *
 * Everything not in here is the opposite kind of problem — 401, 403, 400, a billing wall — where
 * the answer is to go and fix an account, and where retrying would only spend the run's clock
 * discovering that again.
 */
const TRANSIENT_API_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

/**
 * Is `status` one of those? Written to take whatever the result event holds: `api_error_status` has
 * been seen as a number and as a string, and a shape nobody anticipated must read as "not
 * transient" — the conservative answer, since it stops the run rather than retrying blind.
 */
export function isTransientApiStatus(status: unknown): boolean {
	const n =
		typeof status === "number" ? status : Number(String(status ?? "").match(/\b\d{3}\b/)?.[0]);
	return Number.isFinite(n) && TRANSIENT_API_STATUS.has(n);
}

/** The last few lines of a captured stderr — enough to name the cause, not enough to bury it. */
const tail = (s: string, n = 10) => s.split("\n").slice(-n).join("\n");

/**
 * A `result` event: the fields the driver reads, as the CLI writes them. Declared, not checked —
 * nothing validates the parsed JSON against it, and the CLI's output is not a contract.
 */
export type ResultEvent = {
	type?: string;
	subtype?: string;
	is_error?: boolean;
	result?: string;
	errors?: unknown;
	total_cost_usd?: number;
	/** Seen as a number and as a string. */
	api_error_status?: number | string;
	structured_output?: Verdict;
	permission_denials?: { tool_name?: string; tool_input?: { command?: string } }[];
};

/**
 * One line of the session's stdout parsed as a `result` event, or null if it is not one — the event
 * `-p` emits when a turn is over, in either output format. Cheap enough to run on every line as it
 * arrives, which is what lets the driver end a session on its result rather than on the process
 * exit (§4.1).
 */
export function resultEventOf(line: string): ResultEvent | null {
	const s = line.trim();
	if (!s.startsWith("{")) return null;
	try {
		const o = JSON.parse(s);
		return o && typeof o === "object" && o.type === "result" ? o : null;
	} catch {
		return null; // truncated or interleaved
	}
}

/**
 * Does this line end the session? Only a `result` that is *not* an error does.
 *
 * A result event is normally the last thing a session writes — but not always. Claude Code emits
 * one carrying `is_error: true` and `result: "API Error: Stream idle timeout - partial response
 * received"` when the model stream breaks under it, then re-inits and carries on working. A
 * driver that reads it as the end SIGINTs a session seconds into that recovery, with the row's
 * files written and not yet committed, and then classifies it on the abort's own empty result as
 * "no structured output". An error result is never evidence that a session is over: one
 * that really has ended badly exits by itself within the second, and waiting for that exit is the
 * whole of what this heuristic gives up. What it must never give up is a session still working.
 */
export function endsSession(line: string): boolean {
	const r = resultEventOf(line);
	return !!r && r.is_error !== true;
}

/**
 * Every `result` event in an NDJSON session, in order. Normally exactly one; a session that
 * survived a stream error also has that error's, and one the deadline or the driver killed also has
 * the abort's — which is a half-written line away from the end, so the whole stream is read rather
 * than its tail.
 */
export function resultEvents(stdout: string): ResultEvent[] {
	const out: ResultEvent[] = [];
	for (const line of stdout.split("\n")) {
		const r = resultEventOf(line);
		if (r) out.push(r);
	}
	return out;
}

/**
 * Which of them is the session's account of itself: the last one carrying a verdict, else the last
 * one at all, else null — which the caller reads as the "unparseable output" verdict, the honest
 * reading of a session that never reported one. Taking the last event unconditionally hands the
 * classifier an abort's empty result when an earlier one held the agent's own verdict.
 */
export function pickResult(events: ResultEvent[]): ResultEvent | null {
	return events.findLast((e) => e.structured_output) ?? events.at(-1) ?? null;
}

export type TaskResult = {
	code: number;
	cost: number;
	verdict: Verdict;
	/**
	 * The deadline killed the session. The verdict may still be the agent's own — read from the
	 * stream after the kill — but SPEC §3.1 stops the loop after such a task whatever it says.
	 */
	timedOut: boolean;
	/**
	 * The session was cut short by an API error the server calls temporary (SPEC §3.1) and reported
	 * no verdict of its own — so the task was never attempted, and running it again is the honest
	 * response rather than a "come and look". Null on every other ending, the deadline kill
	 * included: a killed session is never retryable, whatever it says.
	 */
	retryableApiError: string | null;
	/**
	 * The usage window that refused this session, when one did and the session reported no verdict
	 * of its own — a subscription's five-hour or seven-day limit (see usage.ts). It arrives as a
	 * 429 and is nothing like an overload: it clears at a time the event names, not in seconds. Null
	 * when no such event was seen, which includes every `--no-activity` session: unknown, not fine.
	 */
	usageLimit: UsageWindow | null;
	/** The last thing the stream said about each usage window, in the order first seen. */
	usage: UsageWindow[];
	/**
	 * The session's id, when the stream gave one. Sessions persist, so `claude --resume <id>` opens
	 * this one again with everything it knew: to read why it blocked, to answer it, or to let a
	 * session that was cut off finish. Printed beside any row that did not complete.
	 */
	sessionId: string | null;
};

/** The first session id on a line of the stream. A regex, not a parse: it runs until one is found. */
const SESSION_ID = /"session_id"\s*:\s*"([0-9a-fA-F][0-9a-fA-F-]{7,})"/;

export async function runTask(
	t: Task,
	cfg: Cfg,
	p: Paths,
	verify: string[],
	postponed: string[] = [],
): Promise<TaskResult> {
	const args = [
		"-p",
		prompt(t, p, verify, postponed),
		"--permission-mode",
		cfg.permissionMode,
		// The tools that exist for the session at all — the one tool limit that holds in both
		// permission modes and does not need to know what the next CLI release adds (SPEC §5).
		"--tools",
		cfg.tools,
		"--allowedTools",
		cfg.allowedTools,
		"--disallowedTools",
		cfg.disallowedTools,
		"--setting-sources",
		cfg.settingSources,
		// What `--setting-sources project` drops along with the user's permissions: the user's
		// own instructions. Handed back explicitly, so they arrive without the rest.
		...(cfg.rulesFile ? ["--append-system-prompt-file", cfg.rulesFile] : []),
		"--strict-mcp-config",
		// stream-json narrates the session as NDJSON so the driver can show what the agent is doing;
		// its final `result` event carries exactly the fields the single-blob `json` form returns, so
		// nothing below this line has to care which was asked for. `--verbose` is not optional: the
		// CLI refuses `-p --output-format=stream-json` without it.
		"--output-format",
		...(cfg.activity ? ["stream-json", "--verbose"] : ["json"]),
		"--json-schema",
		JSON.stringify(VERDICT_SCHEMA),
		"--max-turns",
		`${cfg.maxTurns}`,
		"--max-budget-usd",
		`${cfg.maxCostUsdPerTask}`,
		...(cfg.model ? ["--model", cfg.model] : []),
		...(cfg.effort ? ["--effort", cfg.effort] : []),
		...(cfg.autoCompact ? ["--autocompact", cfg.autoCompact] : []),
	];

	// Inherited stderr would interleave with a line that rewrites itself in place, so with the
	// activity line on it is captured instead and shown only if the run has nothing better to say.
	const activity: Activity | null = cfg.activity ? startActivity() : null;
	// A Ctrl-C during the session has to tear the line down *from the signal handler*, or the
	// spinner keeps repainting over everything the abort prints and the driver reads as though it
	// ignored you. `stop()` is idempotent, so the ordinary path below still ends it exactly once.
	const unhook = activity ? onAbort(() => activity.stop()) : null;
	// The whole stream is the run log: strictly more forensics than the result blob alone, and the
	// extension tells you which one you are holding. It is written *as the session streams*, not
	// once it ends, because the run that most needs its log is the one whose driver never got to
	// the end: a SIGKILL, a login session torn down, a machine out of swap. Held in memory until
	// then, that log died with the driver — and the row's half-built tree was left with nothing on
	// disk to say what the session had done. The exact stdout still overwrites it below, so a
	// session that does end leaves the same file it always did (see `openRunLog`).
	ensureRunsDir(p);
	const log = `${p.runs}/${t.id}-${Date.now()}.${cfg.activity ? "jsonl" : "json"}`;
	const sink = openRunLog(log);
	// Read off the stream as it passes, like the activity line: what the CLI says about the
	// subscription's usage windows, and which session this is.
	const windows = new Map<string, UsageWindow>();
	let refusedBy: UsageWindow | null = null;
	let sessionId: string | null = null;
	let out: RunResult;
	try {
		out = await run("claude", args, {
			timeoutSec: cfg.taskTimeoutSec,
			killGraceSec: cfg.killGraceSec,
			inheritStderr: !cfg.activity,
			// A warning of `run()`'s own, written under the line, lands on the row of its last frame.
			warn: activity?.warn,
			// Inherited by everything the session spawns, which is the point: see `pushBlockEnv`.
			env: cfg.blockPush ? pushBlockEnv(process.env) : undefined,
			// A clean result event ends the session, not the process exit: Claude Code stays up while
			// a background task the agent started is still running, and that has been seen to hold a
			// finished session open for twenty minutes until the deadline killed it — and then the
			// kill, not the verdict, was what got reported. `run()` ends it seconds after this
			// returns true, so what it answers about must be a session that is genuinely over and
			// not one mid-recovery — see `endsSession`. (Under `--no-activity` the one JSON blob is
			// the same event, so the same check applies; if it ever arrived pretty-printed this would
			// simply not fire, and the session would end on its exit as before.)
			onStdoutLine: (l) => {
				sink.write(l);
				activity?.onLine(l);
				sessionId ??= l.match(SESSION_ID)?.[1] ?? null;
				const w = usageEventOf(l);
				if (w) {
					windows.set(w.type, w);
					if (w.status === "rejected") refusedBy = w;
				}
				return endsSession(l);
			},
		});
	} finally {
		sink.close();
		unhook?.();
		activity?.stop();
	}

	// The authoritative copy, over the streamed one. A task may have moved the plan directory under
	// the open file, so the directory is ensured again; `followTracker` carries it across after.
	ensureRunsDir(p);
	writeFileSync(log, out.stdout);

	// Read the stream before classifying the run. A killed session still has whatever it wrote,
	// and a verdict and a cost found there are real whether or not the process went on to exit
	// cleanly: classifying on the kill first reported `failed · $0.00 · timed out` for a task that
	// had finished, committed and flipped its row — and left its spend out of the --budget tally.
	let events: ResultEvent[];
	if (cfg.activity) {
		events = resultEvents(out.stdout);
	} else {
		try {
			const o = JSON.parse(out.stdout);
			events = o && typeof o === "object" ? [o] : [];
		} catch {
			events = [];
		}
	}
	const json = pickResult(events);
	// Cumulative within one process, so the largest is what the run spent whichever event ends up
	// being the one classified — an interim error's cost is not a separate bill, and a verdict read
	// from an earlier event must not take the tally back down with it.
	const cost = Math.max(0, ...events.map((e) => Number(e.total_cost_usd) || 0));
	const failed = (summary: string): Verdict => ({ outcome: "failed", summary });
	// On every ending, including the ones that are not retried: the loop keeps what was last seen
	// of each window, and the session id is most wanted exactly when the run went badly.
	const seen = { usage: [...windows.values()], sessionId };
	// Assigned inside a callback, which the type checker cannot follow: read it back as declared.
	const refused = refusedBy as UsageWindow | null;

	if (isAborting()) {
		return {
			...seen,
			code: out.code || 124,
			cost,
			timedOut: false,
			retryableApiError: null,
			usageLimit: null,
			verdict: failed("aborted by signal"),
		};
	}
	if (out.timedOut) {
		const v: Verdict | undefined = json?.structured_output;
		return {
			...seen,
			code: out.code || 124,
			cost,
			timedOut: true,
			retryableApiError: null,
			// A session the deadline killed is never run again, whatever refused it.
			usageLimit: null,
			// A verdict that arrived during the kill grace is the agent's verdict: the loop checks
			// it like any other, and then stops anyway (§3.1). Its summary says both things.
			verdict: v
				? {
						...v,
						summary:
							`hit the ${cfg.taskTimeoutSec}s task timeout, but the stream holds its ` +
							`verdict — ${v.summary}`,
					}
				: failed(`timed out after ${cfg.taskTimeoutSec}s`),
		};
	}
	if (json === null) {
		if (out.stderr) console.error(tail(out.stderr));
		return {
			...seen,
			code: out.code,
			cost,
			timedOut: false,
			// Nothing said *why* this one came back empty, so nothing here can call it transient —
			// unless the stream had already said a usage window refused it.
			retryableApiError: null,
			usageLimit: refused,
			verdict: failed(
				refused ? "refused by the usage limit, and reported nothing" : "unparseable output",
			),
		};
	}

	if (out.outlived) {
		console.warn(
			"⚠️  The session reported its result and then did not exit — most likely a background " +
				"task the agent never collected. Ended it.",
		);
	}
	// A session with more than one result event hit something and carried on. That is the whole
	// difference between "the agent failed" and "the model stream broke under it", and nothing else
	// in the run's output says which — the summary line reports the verdict, not the weather.
	for (const e of events) {
		if (e !== json && e.is_error) {
			console.warn(
				`⚠️  interim result (${e.subtype ?? "result"}), the session continued past it: ` +
					`${String(e.result ?? e.errors ?? "(no message)").slice(0, 160)}`,
			);
		}
	}
	// Worth seeing unattended: the agent reaching for something the deny list stopped.
	for (const d of json.permission_denials ?? []) {
		console.warn(
			`⚠️  denied ${d.tool_name}: ${JSON.stringify(d.tool_input?.command ?? d.tool_input)}`,
		);
	}
	// A missing verdict means either the task failed or the session was cut short from outside
	// it — auth, billing, a rate limit. Only `api_error_status` tells those apart, and the
	// difference decides whether you re-run or go fix your account, so say which.
	const apiError = json.api_error_status
		? `API error ${json.api_error_status}: ${json.result || "(no message)"}`
		: null;
	if (apiError && !json.structured_output) console.error(`🚫 ${apiError}`);
	// Captured rather than inherited under the activity line: surface it exactly when it might
	// explain a session that came back without a verdict.
	if (!json.structured_output && out.stderr) console.error(tail(out.stderr));
	return {
		...seen,
		// A session the driver ended after its result event exited on our signal, so its code says
		// nothing about the run; the result event's own `is_error` is the only thing that does.
		code: out.outlived ? (json.is_error ? 1 : 0) : out.code,
		cost,
		timedOut: false,
		// Like the API error below: a refusal beside a verdict means the agent had finished.
		usageLimit: json.structured_output ? null : refused,
		// A verdict beside an API error means the agent finished and the error came afterwards;
		// only a session that reported nothing at all can be said never to have run.
		retryableApiError:
			!json.structured_output && isTransientApiStatus(json.api_error_status)
				? apiError
				: null,
		verdict:
			json.structured_output ??
			failed(apiError ?? `no structured output${json.errors ? `: ${json.errors}` : ""}`),
	};
}

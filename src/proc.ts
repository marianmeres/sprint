/**
 * Child processes.
 *
 * No dependency on GNU `timeout` (absent on a stock macOS), and the child is tracked so that a
 * signalled or crashing driver does not leave a `claude` session running — and spending — behind
 * it. Waits are on the child's own exit rather than on its pipes: see `run()`.
 *
 * "The child" is a simplification the abort path cannot afford: `claude` is a *tree* — every Bash
 * tool call is a grandchild, and a verification command is `sh -c` wrapping whatever the plan
 * declared. Signalling only the process we spawned leaves that tree running, which is why
 * everything here signals the whole subtree instead. See `killTree()`.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";
import process from "node:process";

type Signal = NodeJS.Signals;

export type RunResult = {
	code: number;
	stdout: string;
	stderr: string;
	/** The deadline fired: the tree was signalled at `timeoutSec`, and whatever it wrote was read. */
	timedOut: boolean;
	/**
	 * The child said its session was over (see `onStdoutLine`) and then did not exit, so the tree was
	 * ended for it. Its exit code is then the driver's doing, not its own account of the run.
	 */
	outlived: boolean;
};

/** How long a task session gets to end its turn and write a result event before SIGKILL. */
const ABORT_GRACE_MS = 5_000;
/**
 * How long a child gets to exit on its own once its output has said the session is over, before
 * the tree is signalled — SIGINT, with SIGKILL the same interval behind it. A `claude` that has
 * written its result event normally leaves within a second; one that has not is waiting on a
 * background task the agent never collected, and would otherwise sit there until the deadline.
 */
const RESULT_GRACE_MS = 5_000;
/**
 * How long the whole shutdown gets before the process leaves regardless. A human who pressed
 * Ctrl-C has already made the decision; nothing below that point — a child refusing to die, a git
 * call that never returns, a wedged bookkeeping step — gets to overrule it.
 */
const ABORT_DEADLINE_MS = 10_000;
/**
 * How long the descendants of a tree we signalled get to actually leave, per escalation, before
 * whatever runs next is allowed to start. Two of these is the worst case, and only on a run that
 * was killed — a session that ended by itself signals nothing and waits for nothing.
 */
const REAP_GRACE_MS = 5_000;
/**
 * The same, on the abort path. It has to fit, twice, inside `ABORT_DEADLINE_MS` together with the
 * cleanup that records commit hashes and releases the lock. A process still there a second after
 * its session has gone is ignoring the SIGINT, not finishing up.
 */
const ABORT_REAP_GRACE_MS = 1_000;

let currentChild: ChildProcess | null = null;
let aborting = false;
const abortHooks = new Set<() => void>();

/** True once a SIGINT/SIGTERM has been seen — the loop checks this between steps. */
export const isAborting = () => aborting;

/**
 * Register a teardown to run the instant an abort begins, and get back its unsubscribe.
 *
 * The one caller that matters is the activity line: it owns the terminal and repaints it ten times
 * a second, so anything the signal handler prints is overwritten before it can be read — the
 * handler looks like it did nothing, which is precisely the complaint. `@marianmeres/cli-status-line`
 * registers no signal listener of its own by design and documents that stopping it from the host's
 * handler is the host's job; this is how that job gets done.
 */
export function onAbort(fn: () => void): () => void {
	abortHooks.add(fn);
	return () => abortHooks.delete(fn);
}

/**
 * Wait `sec`, or until an abort begins — whichever comes first.
 *
 * The one caller is the driver's backoff between attempts at a task an overloaded API cut short. A
 * plain `setTimeout` there would hold the loop for minutes after a Ctrl-C, and the abort deadline
 * would then take the process down *through* the cleanup that releases the lock and records the
 * commit hashes — a transient server error costing a wedged plan directory.
 */
export function sleepUnlessAborting(sec: number): Promise<void> {
	if (aborting) return Promise.resolve();
	return new Promise<void>((resolve) => {
		let unhook: () => void = () => {};
		const done = () => {
			clearTimeout(timer);
			unhook();
			resolve();
		};
		const timer = setTimeout(done, sec * 1000);
		unhook = onAbort(done);
	});
}

/**
 * `pid` and every descendant of it, parents first.
 *
 * `pgrep` is spawned *synchronously* on purpose: the caller is usually a signal handler, and an
 * `await` there would hand the event loop back to a run that is supposed to be ending. A machine
 * without `pgrep` (or a process we may not inspect) degrades to signalling the direct child alone,
 * which is what this module did before.
 */
function tree(pid: number, depth = 0): number[] {
	const out = [pid];
	if (depth >= 8) return out; // a runaway walk is worse than an unreached great-grandchild
	const r = spawnSync("pgrep", ["-P", `${pid}`], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	// No pgrep, or no permission to run it: `error` is set rather than thrown.
	if (r.error || typeof r.stdout !== "string") return out;
	const kids = r.stdout;
	for (const line of kids.split("\n")) {
		const kid = Number(line.trim());
		// Never walk into ourselves: a pid table read at the wrong moment must not turn a kill
		// into a suicide.
		if (kid > 0 && kid !== process.pid) out.push(...tree(kid, depth + 1));
	}
	return out;
}

/**
 * Every pid ever signalled on a child's behalf, parents first, whoever did the signalling: the
 * deadline, an outlived session, or the signal handler.
 *
 * A signal is the only moment those pids can be enumerated. A grandchild that outlives its parent
 * is reparented to init, and no walk from our side can find it again. So they are kept with the
 * child: `run()` waits them out and SIGKILLs the rest (see `reap()`), and a later SIGKILL reaches
 * them although the walk no longer does. Kept per child rather than per call because the handler
 * signals from outside `run()`. A non-interactive `sh` starts its background jobs with SIGINT
 * ignored (POSIX), so a Ctrl-C reliably leaves such a grandchild running, and the handler's own
 * walk is the only record of it.
 */
const signalledOf = new WeakMap<ChildProcess, Set<number>>();

/**
 * Signal a child and everything under it. Already-dead pids are not an error — by the time the
 * grace timer fires, the interesting case is usually the one process that did not go.
 *
 * What it signals is recorded in `signalledOf`. A SIGKILL also goes to every pid recorded there
 * before, so that it reaches the survivors that the walk can no longer find.
 */
function killTree(child: ChildProcess | null, sig: Signal): void {
	if (!child) return;
	let seen = signalledOf.get(child);
	if (!seen) {
		seen = new Set();
		signalledOf.set(child, seen);
	}
	// No pid means the spawn itself failed: there is no tree, and child.kill() below is a no-op.
	const walked = child.pid !== undefined ? tree(child.pid) : [];
	for (const pid of walked) seen.add(pid);
	// SIGINT top-down, so `claude` hears it first and can wind its own tools down; SIGKILL
	// bottom-up, so nothing is orphaned onto init by its parent dying first. A Set iterates in
	// insertion order, and every walk adds parents before their children.
	const pids = sig === "SIGKILL" ? [...seen].reverse() : walked;
	for (const pid of pids) {
		try {
			process.kill(pid, sig);
		} catch {
			// gone
		}
	}
	try {
		// Returns false rather than throwing once the child has exited.
		child.kill(sig);
	} catch {
		// already exited
	}
}

/** Signal the child currently running under `run()`, and everything it spawned. */
export function killChild(sig: Signal) {
	killTree(currentChild, sig);
}

/** Call once, early: an unhandled signal leaves the agent session running and free to commit. */
export function installSignalHandlers() {
	for (const sig of ["SIGINT", "SIGTERM"] as const) {
		// A listener replaces the default action (terminate): from here on, ending is our call.
		process.on(sig, () => {
			if (aborting) {
				killChild("SIGKILL");
				process.exit(130);
			}
			aborting = true;
			// Before printing anything: the activity line would paint straight over it.
			for (const fn of abortHooks) {
				try {
					fn();
				} catch {
					// a broken teardown must not swallow the abort
				}
			}
			abortHooks.clear();
			console.error(
				`\n🛑 ${sig} — stopping. Killing the running task; Ctrl-C again to quit now.`,
			);
			// Captured, not re-read: by the time the timers below fire the loop may have moved on
			// to a `git` call in its cleanup, and those are not what the human asked to stop.
			const child = currentChild;
			killTree(child, "SIGINT");
			setTimeout(() => {
				// `currentChild` is cleared the moment a run finishes, so this is also the test for
				// "did it actually go?" — without it a session that stopped on cue still gets
				// accused of ignoring us.
				if (currentChild !== child) return;
				console.error("🔪 Task session did not stop — killing it outright.");
				killTree(child, "SIGKILL");
			}, ABORT_GRACE_MS);
			// The backstop. A run the human has stopped must not be able to outlive the decision,
			// whatever wedges on the way out; the `exit` handlers still run, so the lock is released.
			setTimeout(() => {
				console.error("⏱️  Shutdown took too long — leaving now.");
				process.exit(130);
			}, ABORT_DEADLINE_MS);
		});
	}
}

/**
 * Drain a pipe to a string, optionally handing each completed line to `onLine` as it arrives —
 * which is what makes a live activity readout possible without giving up the accumulated output
 * callers still parse at the end. A throwing `onLine` is swallowed: a renderer must never be able
 * to abort a paid-for session.
 */
async function readAll(
	stream: AsyncIterable<Uint8Array>,
	onLine?: (line: string) => void,
): Promise<string> {
	const dec = new TextDecoder();
	let s = "",
		pending = "";

	const tell = (line: string) => {
		try {
			onLine?.(line);
		} catch {
			// a broken renderer is not a broken run
		}
	};
	const emit = (final: boolean) => {
		for (let i = pending.indexOf("\n"); i >= 0; i = pending.indexOf("\n")) {
			const line = pending.slice(0, i);
			pending = pending.slice(i + 1);
			if (line.trim()) tell(line);
		}
		if (final && pending.trim()) tell(pending);
	};

	for await (const chunk of stream) {
		const text = dec.decode(chunk, { stream: true });
		s += text;
		if (onLine) {
			pending += text;
			emit(false);
		}
	}
	const tail = dec.decode();
	s += tail;
	if (onLine) {
		pending += tail;
		emit(true);
	}
	return s;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Does this pid still exist? Signal 0 delivers nothing and only checks that the pid could be
 * signalled. Anything we cannot signal is treated as gone: the only pids ever asked about here
 * are our own descendants.
 */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** The pids that are still there, after waiting up to `ms` for them to leave. */
async function reap(pids: number[], ms: number): Promise<number[]> {
	const until = Date.now() + ms;
	let left = pids.filter((p) => p !== process.pid && alive(p));
	while (left.length && Date.now() < until) {
		await delay(100);
		left = left.filter(alive);
	}
	return left;
}

export async function run(
	cmd: string,
	args: string[],
	opts: {
		timeoutSec?: number;
		killGraceSec?: number;
		inheritStderr?: boolean;
		/** `"null"` hands the child an empty stdin instead of the driver's terminal. See `runVerify()`. */
		stdin?: "inherit" | "null";
		/** Variables added over the driver's own environment, which the child otherwise inherits. */
		env?: Record<string, string>;
		/**
		 * Called with each complete stdout line as it arrives, for a live progress readout. Returning
		 * `true` declares the session over as far as the caller is concerned: the child gets
		 * `RESULT_GRACE_MS` to exit by itself, then the tree is signalled and the result is marked
		 * `outlived`. The child's own exit is not the end of a session — a `claude` that has written
		 * its result event still waits for the agent's background tasks, and one of those can hold
		 * the process open for as long as the deadline allows.
		 */
		onStdoutLine?: (line: string) => boolean | undefined;
		/**
		 * Where this run's own warnings go: `console.warn`, unless the caller has a status line up.
		 * A warning written under a live line lands on the row of its last frame, glued to it, so
		 * that caller passes the line's own `warn`, which takes the frame down first.
		 */
		warn?: (msg: string) => void;
	} = {},
): Promise<RunResult> {
	const warn = opts.warn ?? ((msg: string) => console.warn(msg));
	const child = spawn(cmd, args, {
		// Node's `env` replaces the environment rather than adding to it, so the additions are
		// merged over the driver's own here. Without that the child gets *only* the additions.
		env: opts.env ? { ...process.env, ...opts.env } : process.env,
		stdio: [
			opts.stdin === "null" ? "ignore" : "inherit",
			"pipe",
			opts.inheritStderr ? "inherit" : "pipe",
		],
	});
	currentChild = child;
	// The child's own exit, as a shell would report it: a death by signal N is 128+N. `exit`, not
	// `close`: `close` waits for the stdio pipes too, and a process the child left running in the
	// background inherits them (see the wait below). A spawn that failed (no such binary) never
	// exits; it emits `error` with no pid, and that becomes this promise's rejection, which is the
	// throw the caller would have seen from a synchronous spawn. Any later `error` (a failed
	// signal) must not end the wait, but it must have a listener: an unheard `error` is a crash.
	const status = new Promise<{ code: number }>((resolve, reject) => {
		child.once("exit", (code, signal) =>
			resolve({ code: code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1) }),
		);
		child.on("error", (e) => {
			if (child.pid === undefined) reject(e);
		});
	});

	let timedOut = false;
	let outlived = false;
	let exited = false;
	const timers: ReturnType<typeof setTimeout>[] = [];
	// This child, not whatever `currentChild` happens to be when the timer fires: a deadline that
	// outlives its own run must not reach across into the next command's process tree.
	const escalate = (sig: Signal) => {
		if (!exited) killTree(child, sig);
	};
	if (opts.timeoutSec) {
		// SIGINT first so Claude Code can end the turn and record a result; SIGKILL behind it.
		timers.push(
			setTimeout(() => {
				timedOut = true;
				escalate("SIGINT");
			}, opts.timeoutSec * 1000),
		);
		timers.push(
			setTimeout(
				() => escalate("SIGKILL"),
				(opts.timeoutSec + (opts.killGraceSec ?? 60)) * 1000,
			),
		);
	}

	// Armed once, by the first line the caller flags; what the child prints after that changes
	// nothing. The same SIGINT-then-SIGKILL order as the deadline, on a much shorter fuse: the
	// result is already in hand, so there is no turn left to let it finish.
	let over = false;
	const endSession = () => {
		if (over || exited) return;
		over = true;
		timers.push(
			setTimeout(() => {
				if (exited) return;
				outlived = true;
				killTree(child, "SIGINT");
			}, RESULT_GRACE_MS),
		);
		timers.push(setTimeout(() => escalate("SIGKILL"), RESULT_GRACE_MS * 2));
	};
	const onLine = opts.onStdoutLine;

	let stdout = "",
		stderr = "";
	// A stream is null exactly when its stdio slot is not "pipe" — stderr under `inheritStderr`.
	const drained = Promise.all([
		child.stdout
			? readAll(child.stdout, onLine && ((l) => onLine(l) === true && endSession()))
					.then((s) => (stdout = s))
					.catch(() => {})
			: Promise.resolve(),
		child.stderr
			? readAll(child.stderr)
					.then((s) => (stderr = s))
					.catch(() => {})
			: Promise.resolve(),
	]);

	try {
		// Wait on the child's own exit, not on its pipes: a process it left running in the
		// background inherits the pipe and would otherwise hold the timeout open indefinitely.
		const { code } = await status;
		exited = true;
		// A tree we signalled is not gone just because the process we spawned is, and the caller's
		// next act is to run the verification commands. `claude` obeys a SIGINT within the second
		// while a `deno test` it started in the background ignores it, gets reparented to init, and
		// goes on writing to the database that verification is about to read — which is how a task
		// that had passed every one of its own checks was then failed by the driver's re-run of the
		// same commands, on interference from its own corpse. The SIGKILL escalation timer
		// cannot do this: it is suppressed the moment `exited` goes true, which is exactly when the
		// survivors appear. So: wait for the pids we signalled, SIGKILL what is left, wait again,
		// and say so if something still will not go. "We" includes the signal handler: after a
		// Ctrl-C the human has already decided, so the grace is shorter.
		const signalled = [...(signalledOf.get(child) ?? [])];
		if (signalled.length) {
			const grace = aborting ? ABORT_REAP_GRACE_MS : REAP_GRACE_MS;
			const stubborn = await reap(signalled, grace);
			for (const pid of stubborn.reverse()) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// gone between the probe and the signal
				}
			}
			const left = await reap(stubborn, grace);
			if (left.length) {
				warn(
					`⚠️  ${left.length} process(es) from ${cmd} survived SIGKILL (${left.join(
						", ",
					)}). Anything that runs next may be racing them.`,
				);
			}
		}
		const graceMs = aborting ? 500 : 5_000;
		const raced = await Promise.race([
			drained.then(() => true),
			delay(graceMs).then(() => false),
		]);
		// Not on the abort path: we have just signalled the whole tree ourselves, so a pipe that
		// outlives the child by a few hundred milliseconds there is the kill landing, not a leak.
		if (!raced && !aborting) {
			warn(
				`⚠️  ${cmd} exited but something still holds its output pipe — a background process` +
					` it spawned is probably still running. Check with \`pgrep -fl ${cmd}\`.`,
			);
		}
		return {
			code,
			stdout: stdout.trim(),
			stderr: stderr.trim(),
			timedOut,
			outlived,
		};
	} finally {
		exited = true;
		timers.forEach(clearTimeout);
		currentChild = null;
	}
}

export const sh = (cmd: string, args: string[]) => run(cmd, args);

/**
 * Everything the driver leaves on disk, under `<plan-dir>/.runs/` (SPEC §2.3): per-run agent
 * output, the start-of-run HEAD stamp, the `current` marker naming the task in flight, the pid
 * lock, and the STOP kill switch.
 */

import {
	closeSync,
	type Dirent,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import process from "node:process";
import { die } from "./util.ts";

export type Paths = {
	dir: string;
	progress: string;
	runs: string;
	stop: string;
	stopLegacy: string;
	lock: string;
	current: string;
};

export function paths(dir: string): Paths {
	const runs = `${dir}/.runs`;
	return {
		dir,
		progress: `${dir}/PROGRESS.md`,
		runs,
		stop: `${runs}/STOP`,
		stopLegacy: `${dir}/STOP`,
		lock: `${runs}/lock`,
		current: `${runs}/current`,
	};
}

export function ensureRunsDir(p: Paths) {
	mkdirSync(p.runs, { recursive: true });
	// `*` ignores the directory's whole content including itself, so run logs, STOP and the lock
	// never dirty the tree — which the post-task cleanliness check would otherwise read as the
	// agent leaving debris behind.
	writeFileSync(`${p.runs}/.gitignore`, "*\n");
}

/** A run log being written while its session streams. @see openRunLog */
export type RunLogSink = { write(line: string): void; close(): void };

/**
 * Open a run log that is written line by line, while the session it records is still running.
 *
 * It is forensics, so it must never cost the run anything. If the file will not open, or a write
 * fails, the sink becomes a no-op rather than an error: the session is already paid for, and the
 * driver's verdict on it does not depend on this file. The line reader passes on completed,
 * non-blank lines only, so the streamed copy is stdout without its blank lines. The caller
 * replaces it with the exact stdout once the session has ended.
 *
 * Unbuffered `writeSync` puts each line in the kernel's page cache as it arrives. A driver killed
 * outright therefore loses nothing it had been handed, though a kernel panic still can.
 */
export function openRunLog(path: string): RunLogSink {
	let file: number | null = null;
	try {
		file = openSync(path, "w");
	} catch {
		// no log is better than no run
	}
	const enc = new TextEncoder();
	const drop = () => {
		try {
			if (file !== null) closeSync(file);
		} catch {
			// already closed
		}
		file = null;
	};
	return {
		write(line) {
			if (file === null) return;
			try {
				const bytes = enc.encode(`${line}\n`);
				for (let off = 0; off < bytes.length; ) {
					off += writeSync(file, bytes, off);
				}
			} catch {
				drop();
			}
		},
		close: drop,
	};
}

/**
 * Name the row in flight (SPEC §2.3), so a driver that dies outright still says which row died.
 *
 * Every way out the driver lives through clears it: a row that verifies, every `break` through
 * the loop's `finally`, and the `exit` handler behind `die()` and the signal handler. What
 * survives is therefore only a death nothing in this process saw, such as a SIGKILL, a login
 * session torn down, or a machine out of swap. The next run reports it (`leftoverCurrent`), since it explains
 * the dirty tree and the stale lock that come with it.
 */
export function markCurrent(p: Paths, id: string): void {
	try {
		writeFileSync(
			p.current,
			`${id} · started ${new Date().toISOString()} · driver pid ${process.pid}\n`,
		);
	} catch {
		// forensics, never a reason to stop a run
	}
}

/** @see markCurrent */
export function clearCurrent(p: Paths): void {
	try {
		unlinkSync(p.current);
	} catch {
		// never written, or already gone
	}
}

/**
 * What the marker an earlier run left behind says, or `null` when there is none. @see markCurrent
 *
 * The marker of a driver that is still alive is not a leftover. A rehearsal run beside a live
 * sprint would otherwise report a row as dead while it is still being worked on. So a lock naming
 * a live pid other than ours means there is nothing to report.
 */
export function leftoverCurrent(p: Paths): string | null {
	let said: string;
	try {
		said = readFileSync(p.current, "utf8").trim() || "(an empty marker)";
	} catch {
		return null;
	}
	try {
		const pid = Number(readFileSync(p.lock, "utf8").trim());
		if (pid && pid !== process.pid && pidAlive(pid)) return null;
	} catch {
		// no lock: nobody is driving this plan, so the marker is a leftover
	}
	return said;
}

/**
 * Is the kill switch there? A look, not a use: for a long wait that should end when someone asks
 * for a stop, and where consuming the file is the caller's decision. @see stopRequested
 */
export function stopPending(p: Paths): boolean {
	for (const path of [p.stop, p.stopLegacy]) {
		try {
			statSync(path);
			return true;
		} catch {
			// absent
		}
	}
	return false;
}

/** One-shot kill switch: consumed on use, so a forgotten file cannot mute every future run. */
export function stopRequested(p: Paths): boolean {
	for (const path of [p.stop, p.stopLegacy]) {
		try {
			statSync(path);
			unlinkSync(path);
			console.log(`🛑 STOP file present (${path}) — stopping. Removed it for the next run.`);
			return true;
		} catch {
			// absent
		}
	}
	return false;
}

// Signal 0 delivers nothing and only asks whether the pid could be signalled. A pid we may not
// signal (EPERM) is treated as gone, as before: the lock only ever names a driver run by this user.
const pidAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

export function acquireLock(p: Paths) {
	try {
		writeFileSync(p.lock, `${process.pid}\n`, { flag: "wx" });
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		const pid = Number(readFileSync(p.lock, "utf8").trim());
		if (pidAlive(pid)) {
			die(
				`🛑 Another sprint run is already driving ${p.dir} (pid ${pid}).`,
				`   Two loops would pick the same task and pay for it twice.`,
			);
		}
		console.warn(`⚠️  Stale lock from pid ${pid} — taking over.`);
		writeFileSync(p.lock, `${process.pid}\n`);
	}
	// `exit` runs on `process.exit()` (every `die()`, the signal handler's deadline), on a loop that
	// drained, and after an uncaught exception; it never runs on a SIGKILL. Synchronous only.
	process.on("exit", () => releaseLock(p));
}

export function releaseLock(p: Paths) {
	try {
		if (readFileSync(p.lock, "utf8").trim() === `${process.pid}`) unlinkSync(p.lock);
	} catch {
		// gone already, or never ours
	}
}

/**
 * Move the run artifacts of a plan directory a task relocated, so a sprint's forensics stay with
 * the plan they belong to rather than being split across the old path and the new one.
 *
 * The lock travels with them: it is moved while we still hold it, and `releaseLock` reads the
 * *current* paths object, so mutating that object in place is what keeps the two in step. A file
 * that will not move is stepped over — a stranded run log is not worth failing a run for.
 */
export function relocateRuns(fromRuns: string, to: Paths): string[] {
	if (fromRuns === to.runs) return [];
	let entries: Dirent[];
	try {
		entries = readdirSync(fromRuns, { withFileTypes: true });
	} catch {
		return []; // nothing was ever written there
	}
	ensureRunsDir(to);

	const moved: string[] = [];
	for (const e of entries) {
		if (!e.isFile() || e.name === ".gitignore") continue;
		try {
			renameSync(`${fromRuns}/${e.name}`, `${to.runs}/${e.name}`);
			moved.push(e.name);
		} catch {
			// leave it where it is
		}
	}
	try {
		unlinkSync(`${fromRuns}/.gitignore`);
		rmdirSync(fromRuns);
	} catch {
		// something is still in there — keep the directory
	}
	return moved;
}

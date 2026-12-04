/** Small helpers shared across the driver. Nothing in here knows what a sprint is. */

import process from "node:process";

/**
 * Registered by the driver so that a refusal can also be announced somewhere other than this
 * terminal — see src/notify.ts. Still nothing about sprints in here: it is handed the lines that
 * were printed and decides for itself what they are worth.
 */
let dying: ((lines: string[]) => void) | null = null;

export function onDie(fn: (lines: string[]) => void): void {
	dying = fn;
}

/** Print and exit 1 — "refused to start", the configuration-error exit. */
export function die(...lines: string[]): never {
	for (const l of lines) console.error(l);
	// Cleared before it is called, so a hook that itself dies exits rather than recursing; and
	// wrapped, because a refusal that cannot be announced is still a refusal.
	const hook = dying;
	dying = null;
	try {
		hook?.(lines);
	} catch {
		// nothing here can improve on the message already printed
	}
	process.exit(1);
}

/**
 * A ceiling silently parsed as NaN is a ceiling that never fires.
 *
 * `where` names the source when the flag did not come from the command line — a tracker that
 * declares flags in more than one sprint section needs to say *which* line the bad value is on.
 *
 * `min` is 1 for every ceiling, because a ceiling of zero would mean "never run anything" and is
 * far likelier to be a typo than an intention. The one count whose zero is a *choice* —
 * `--api-retries 0`, "do not wait out an overloaded API" — passes 0 and says so in its error.
 */
export function num(
	name: string,
	raw: string | boolean | undefined,
	fallback: number,
	where = "",
	min = 1,
): number {
	if (raw === undefined) return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < min) {
		const wanted = min === 1 ? "a positive number" : `a number >= ${min}`;
		die(`🛑 ${where ? `${where} — ` : ""}--${name} must be ${wanted}, got "${raw}"`);
	}
	return n;
}

/**
 * Split a line the way a shell would, honouring "…" and '…' around a value.
 * `what` names the source in the error, e.g. `the "Options:" line of docs/plan/PROGRESS.md`.
 */
export function shellSplit(line: string, what: string): string[] {
	const out: string[] = [];
	let cur = "",
		quote: string | null = null,
		quoted = false;
	for (const ch of line) {
		if (quote) {
			if (ch === quote) quote = null;
			else cur += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			quoted = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (cur || quoted) out.push(cur);
			cur = "";
			quoted = false;
			continue;
		}
		cur += ch;
	}
	if (quote) die(`🛑 Unterminated ${quote} in ${what}.`);
	if (cur || quoted) out.push(cur);
	return out;
}

/**
 * The signal an exit code says the process died of, or `undefined` for an ordinary exit.
 *
 * A shell reports a child killed by signal N as exit 128+N, and every verification runs under
 * `sh -c`, so `143` is often the only trace a kill leaves — and printed bare it reads like a
 * test failure. It is not one: a suite killed mid-run never got far enough to fail. Only the
 * numbers macOS and Linux agree on are named; the rest stay a bare exit code rather than a guess.
 */
export function killedBy(code: number): string | undefined {
	return code > 128 ? SIGNALS[code - 128] : undefined;
}

const SIGNALS: Record<number, string> = {
	1: "SIGHUP",
	2: "SIGINT",
	3: "SIGQUIT",
	6: "SIGABRT",
	9: "SIGKILL",
	11: "SIGSEGV",
	13: "SIGPIPE",
	15: "SIGTERM",
};

/**
 * Seconds as a duration a human reads at a glance: `48s`, `6m14s`, `1h02m`.
 *
 * Wall clock, always — the figure someone sitting in front of the run would have measured, not the
 * API time a session reports for itself. A task that spent four of its six minutes waiting out a
 * rate limit really did take six minutes, and wall clock is what every ceiling above is
 * denominated in.
 */
export function hms(sec: number): string {
	const s = Math.max(0, Math.round(sec));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const pad = (n: number) => `${n}`.padStart(2, "0");
	if (m < 60) return s % 60 ? `${m}m${pad(s % 60)}s` : `${m}m`;
	// Symmetric with the branch above: an exact hour is `2h`, not `2h00m`.
	return m % 60 ? `${Math.floor(m / 60)}h${pad(m % 60)}m` : `${m / 60}h`;
}

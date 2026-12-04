/**
 * The subscription's usage window, as the CLI reports it in a session's stream.
 *
 * A sprint run on a subscription is not bounded by dollars — `total_cost_usd` is a notional figure
 * there — but by the plan's own windows: a five-hour one and a seven-day one. When a window is
 * used up the API refuses the session with a 429, which reads exactly like an overloaded server
 * and is nothing like one: an overload clears in seconds, a window resets at a time the server
 * already knows. Retrying it at 30s, 90s and 270s is three sessions refused within two seconds
 * each, which is what the driver did until this module existed.
 *
 * The stream says which it is. `claude -p --output-format stream-json` emits a `rate_limit_event`
 * whenever the picture changes:
 *
 *     {"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning",
 *      "resetsAt":1793626200,"rateLimitType":"five_hour","utilization":0.93,
 *      "surpassedThreshold":0.9}}
 *
 * `status` is `allowed`, `allowed_warning` or `rejected`; `utilization` appears only once the CLI
 * starts warning, which for the five-hour window is at 0.9.
 *
 * **None of this is documented**, so everything here reads it defensively and the callers treat
 * its absence as "unknown" — never as "fine" and never as "refused". A CLI that stops sending the
 * event, or sends a shape nobody has seen, leaves the driver doing what it did before: the plain
 * transient-error retry. That is also what `--no-activity` gets, since a one-blob session has no
 * stream to carry the event.
 *
 * Pure functions of their input, like the tracker parser, and for the same reason: this is a
 * place where a silent mis-read costs a run.
 */

export type UsageWindow = {
	/** `five_hour`, `seven_day`, … — whatever the CLI calls the window. */
	type: string;
	/** `allowed`, `allowed_warning` or `rejected`. Anything else is kept verbatim. */
	status: string;
	/** When the window resets, in epoch milliseconds — `null` when the event did not say. */
	resetsAtMs: number | null;
	/** 0–1, and only present once the CLI is warning — `null` otherwise. */
	utilization: number | null;
};

/**
 * One line of a session's stdout as a usage event, or `null` if it is not one.
 *
 * `resetsAt` has only ever been seen in epoch seconds, but it is an undocumented field, so a value
 * too large to be seconds is read as milliseconds rather than as a date in the year 58,000.
 */
export function usageEventOf(line: string): UsageWindow | null {
	// Cheap rejection first: this runs on every line of a session that is mostly tool output.
	if (!line.includes('"rate_limit_event"')) return null;
	let o: unknown;
	try {
		o = JSON.parse(line.trim());
	} catch {
		return null; // truncated or interleaved
	}
	if (!o || typeof o !== "object") return null;
	const ev = o as Record<string, unknown>;
	if (ev.type !== "rate_limit_event") return null;
	const info = ev.rate_limit_info as Record<string, unknown> | null | undefined;
	if (!info || typeof info !== "object") return null;
	if (typeof info.status !== "string" || typeof info.rateLimitType !== "string") return null;

	const at = typeof info.resetsAt === "number" ? info.resetsAt : Number.NaN;
	const u = info.utilization;
	return {
		type: info.rateLimitType,
		status: info.status,
		resetsAtMs: Number.isFinite(at) && at > 0 ? (at > 1e11 ? at : at * 1000) : null,
		utilization: typeof u === "number" && Number.isFinite(u) ? u : null,
	};
}

/**
 * The five-hour window, if the last thing the CLI said about it is that it is nearly used and it
 * has not reset since — the one case in which starting another row is starting a row that will be
 * cut off mid-edit.
 *
 * Deliberately only that window. The seven-day one warns from a long way out, and its last tenth
 * is still dozens of tasks: refusing to start on a warning there would idle the run for days over
 * a limit it may never reach. A seven-day window that *refuses* a session is handled where every
 * refusal is, by the caller.
 *
 * There is no threshold to tune here, on purpose: the CLI warns when it warns (at 0.9), and the
 * driver has no way to know what a row will consume, so it does not pretend to.
 */
export function nearlySpent(
	seen: Iterable<UsageWindow>,
	nowMs: number,
): (UsageWindow & { resetsAtMs: number }) | null {
	for (const w of seen) {
		if (w.type !== "five_hour" || w.status === "allowed") continue;
		const { resetsAtMs } = w;
		if (resetsAtMs === null || resetsAtMs <= nowMs) continue;
		return { ...w, resetsAtMs };
	}
	return null;
}

/** What a person calls the window: `5-hour`, `7-day`, or the CLI's own word for one not seen yet. */
export function windowName(type: string): string {
	if (type === "five_hour") return "5-hour";
	if (type === "seven_day") return "7-day";
	return type.replaceAll("_", " ");
}

/**
 * An instant as someone glancing at a terminal or a phone reads it: `14:30` today, or
 * `2026-11-06 14:30` when it is not today. Local time, because it is compared with a wall clock.
 */
export function clock(ms: number, nowMs = Date.now()): string {
	const d = new Date(ms);
	const pad = (n: number) => `${n}`.padStart(2, "0");
	const day = (x: Date) => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
	const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
	return day(d) === day(new Date(nowMs)) ? time : `${day(d)} ${time}`;
}

/**
 * The one thing the driver says to a human who is not watching it: an ntfy message on the way out.
 *
 * A sprint is driven because it takes hours nobody wants to sit through, which leaves "how did it
 * end" to be answered by remembering to go and look. One message per run closes that gap —
 * complete, stopped, refused, crashed or interrupted, always exactly one, never one per task.
 *
 * The sending itself is `@marianmeres/ntfy`: resolving a target, validating it, encoding headers
 * and the blocking `curl` call are all its problem. What is left here is the two shapes the driver
 * needs that a library has no business having an opinion about — a target that comes back as a
 * *value* rather than a throw, because a mistyped one has to reach `die()` alongside every other
 * refusal, and a send whose failure is reported in the driver's own words.
 *
 * ## Why the sender blocks
 *
 * Half of the endings a run can have are a *synchronous* `process.exit()` — every refusal in
 * `die()`, the signal handler's shutdown deadline — and that runs `exit` handlers, which may do
 * nothing asynchronous; a crash gets no further turn of the event loop either, let alone a network
 * round trip. `ntfySendSync` shells out to `curl` under `spawnSync()`, which blocks until the POST
 * is done from inside any of them. The price is a dependency on `curl`, which is why a run configured to
 * notify refuses to start without it: being told at 4am that no message is coming beats inferring
 * it from silence at 8.
 *
 * ## Why silence must never be the signal
 *
 * The moment a run notifies, *no* message starts to mean "still going". A send that fails quietly
 * turns that inference into a lie — so the package's own logging is switched off and the failure
 * comes back as a value the driver warns about loudly, naming the target it could not reach.
 * `--dry-run` is the one run that stays silent on purpose: it resolves the target and checks for
 * `curl`, so a mistyped one is still a refusal there, but it never POSTs — a rehearsal spends
 * nothing, and that includes nobody's attention.
 */

import { NtfyConfigError, type NtfyPriority, resolveTarget, topicUrl } from "@marianmeres/ntfy";
import { ntfySendSync } from "@marianmeres/ntfy/sync";

/** Is `curl` there at all? Asked once, up front, so "no message is coming" is said before the run. */
export { haveCurl } from "@marianmeres/ntfy/sync";

export type Target = { url: string; error?: undefined } | { url?: undefined; error: string };

/**
 * A notification target as typed, resolved to the URL a message is POSTed to.
 *
 * All the spellings a person means by "notify me here" — a bare topic (`your-topic`) on
 * ntfy.sh, a host and topic (`ntfy.sh/your-topic`), or a full URL, which is the only form
 * that can name a self-hosted server — are the package's business. This is that, with the throw
 * turned back into a value: a target that cannot be resolved is one of the driver's refusals, and
 * refusals go through `die()` so that the run announces them like any other ending.
 */
export function parseTarget(raw: string): Target {
	// A trailing slash is a paste artefact. Stripped here rather than left to the resolver, which
	// reads `topic/` as a *server* with no topic — true of a URL, and unhelpful of a bare word.
	const t = raw.trim().replace(/\/+$/, "");
	if (!t) return { error: "no target given" };
	try {
		return { url: topicUrl(resolveTarget({ topic: t })) };
	} catch (e) {
		return { error: e instanceof NtfyConfigError ? e.message : String(e) };
	}
}

export type Notifier = {
	url: string;
	/** `Authorization: Bearer` for a server that wants one. See `send` for what this costs. */
	token: string | null;
	timeoutSec: number;
};

export type Message = {
	title: string;
	body: string;
	/** ntfy 1–5. 4 is the level that gets through a phone's default rules; 2 stays quiet. */
	priority: number;
	/** ntfy tag names — a known emoji shortcode renders as that emoji in front of the title. */
	tags: string;
};

/**
 * POST one message, blocking until it is delivered or has failed. Never throws: a run's outcome is
 * decided by the tracker and the tree, and an unreachable phone must not be able to change it.
 *
 * The token, when there is one, is visible in the process table for the life of the request —
 * `spawnSync()` is not handed a stdin to hide it in. An ntfy token is normally publish-only to one
 * topic; if yours is worth more than that, put it in the URL's `?auth=` instead, which the target
 * carries through.
 */
export function send(to: Notifier, m: Message): { ok: boolean; why: string } {
	const r = ntfySendSync({
		topic: to.url,
		title: m.title,
		message: m.body,
		priority: m.priority as NtfyPriority,
		tags: m.tags,
		token: to.token ?? undefined,
		timeout: to.timeoutSec * 1000,
		// The topic URL, not the server root that JSON publishing posts to. It is the URL the
		// driver prints under `--dry-run` and names when a send fails, and "where did it report
		// to" is exactly the question being asked by then — the two must not be different URLs.
		transport: "body",
		// The driver says this itself, once, with the target in it. Two warnings for one failure
		// is noise in the log of a run nobody was watching.
		logger: false,
	});
	return { ok: r.ok, why: r.error ?? "" };
}

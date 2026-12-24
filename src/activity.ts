/**
 * The "is it still alive?" line.
 *
 * `claude -p --output-format stream-json` narrates a session as NDJSON. This turns that firehose
 * into ONE line that rewrites itself in place — a spinner, the elapsed clock, a tool count and
 * whatever the agent is doing right now. The point is reassurance at a glance, not a transcript:
 * the transcript is already on disk in `.runs/*.jsonl`, and scrolling one past you would bury the
 * driver's own output, which is the part you actually have to read.
 *
 * Redirected output (`sprint … > log`) gets one plain line per tool call instead — `\r` means
 * nothing to a file, and a spinner written to one is 10 frames a second of garbage. That form is
 * bounded by `--max-turns`, so it cannot run away either.
 *
 * The driver's own verification commands get the same line, naming the command: they can take as
 * long as a session does, and their output is only shown when one fails. See `startVerifying`.
 *
 * The renderer and lifecycle live in `@marianmeres/cli-status-line`; this module is now the
 * interpreter that turns stream-json events into label/detail updates and hands them across.
 */

import process from "node:process";
import { type StatusLine, type StatusSnapshot, statusLine } from "@marianmeres/cli-status-line";

export type Activity = {
	/** Feed one NDJSON line from the agent's stdout. Never throws: a renderer must not kill a run. */
	onLine(raw: string): void;
	/**
	 * Print a warning of the driver's own while the line is up. The frame is erased first and
	 * redrawn on the next tick: written straight to the terminal, the warning lands on the frame's
	 * row, glued to its end. On a stopped line this is `console.warn` and nothing else.
	 */
	warn(msg: string): void;
	/** Erase the line (tty) and stop the spinner. Idempotent — the loop's own output follows. */
	stop(): void;
};

type What = { tool: string; detail: string };

/**
 * A stream-json event, as far as the readout looks into it: the shape the CLI writes, declared
 * rather than checked. `describe` still tests what it relies on, and `onLine` catches whatever
 * slips past that, so an event of another shape costs a redraw and nothing more.
 */
type StreamEvent = {
	type?: string;
	subtype?: string;
	model?: string;
	message?: { content?: ContentBlock[] };
};
type ContentBlock = {
	type?: string;
	name?: string;
	input?: Record<string, unknown>;
	text?: string;
};

/** One line, whitespace collapsed — a pasted heredoc must not become 40 lines of "activity". */
const flat = (s: unknown, max = 200) =>
	String(s ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);

/** Paths are long and their tails are the informative half. */
function short(p: string): string {
	const rel = p.startsWith(`${process.cwd()}/`) ? p.slice(process.cwd().length + 1) : p;
	const parts = rel.split("/");
	return parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : rel;
}

function detailOf(name: string, input: Record<string, unknown> = {}): string {
	switch (name) {
		case "Bash":
			return flat(input.command);
		case "Read":
		case "Edit":
		case "Write":
		case "NotebookEdit":
			return input.file_path ? short(String(input.file_path)) : "";
		case "Grep":
		case "Glob":
			return flat(input.pattern);
		case "Agent":
		case "Task":
			return flat(input.description);
		case "StructuredOutput":
			return "verdict";
		default: {
			// Unknown tool (an MCP one, say): show its first stringish argument rather than nothing.
			const first = Object.values(input).find((v) => typeof v === "string");
			return first ? flat(first, 80) : "";
		}
	}
}

/** What a single stream event means for the line. `null` = nothing worth redrawing for. */
function describe(ev: StreamEvent): (What & { isTool?: boolean }) | null {
	if (ev.type === "system" && ev.subtype === "init") {
		return { tool: "session", detail: `${ev.model ?? ""}`.trim() };
	}
	if (ev.type !== "assistant") return null;
	const content = ev.message?.content;
	if (!Array.isArray(content)) return null;
	// Last block wins: a message that thinks and then calls a tool is doing the tool.
	for (let i = content.length - 1; i >= 0; i--) {
		const b = content[i];
		if (b?.type === "tool_use") {
			const name = b.name ?? "tool";
			return { tool: name, detail: detailOf(name, b.input), isTool: true };
		}
		if (b?.type === "text" && flat(b.text)) return { tool: "", detail: flat(b.text) };
		if (b?.type === "thinking") return { tool: "thinking", detail: "" };
	}
	return null;
}

/**
 * One plain line of redirected output: three-space indent, ⋯, then the parts, capped at 160 code
 * units as the reference did. The session's line keeps its exact historical form that way (clock,
 * label, detail). The library's built-in `notable` policy is unindented and truncates by column
 * width — the right general choice, but not the byte-for-byte match sprint's log files were
 * producing before.
 */
const plain = (s: StatusSnapshot, ...parts: string[]): string | null =>
	s.notable ? `   ⋯ ${parts.join(" ")}`.slice(0, 160).trimEnd() : null;

/** What either line hands the code around it. Neither uses `this`: `warn` is passed on bare. */
const around = (line: StatusLine): Pick<Activity, "warn" | "stop"> => ({
	warn(msg) {
		line.pause();
		try {
			console.warn(msg);
		} finally {
			line.resume();
		}
	},
	stop() {
		line.stop();
	},
});

/**
 * The same line for one verification command: spinner, clock, and which command of how many.
 * Redirected output gets one plain line as the command starts, without the clock: every command
 * has a line of its own, so it would always say 0:00, and in a log that reads as a duration.
 */
export function startVerifying(
	cmd: string,
	nth: number,
	of: number,
): Pick<Activity, "warn" | "stop"> {
	const line = statusLine({ fallback: (s) => plain(s, s.label, s.detail) });
	line.set(of > 1 ? `verifying ${nth}/${of}` : "verifying", flat(cmd), { notable: true });
	return around(line);
}

export function startActivity(): Activity {
	const line = statusLine({
		counters: [{ key: "tools", glyph: "⚒" }],
		fallback: (s) => plain(s, s.clock, s.label, s.detail),
	});
	line.set("session", "starting");
	return {
		...around(line),
		onLine(raw: string) {
			let ev: StreamEvent;
			try {
				ev = JSON.parse(raw);
			} catch {
				return; // not our line (a stray log, a half-written chunk)
			}
			try {
				const next = describe(ev);
				if (!next) return;
				if (next.isTool) line.inc("tools");
				line.set(next.tool, next.detail, { notable: !!next.isTool });
			} catch {
				// A malformed-but-parseable event is not worth failing a $5 task over.
			}
		},
	};
}

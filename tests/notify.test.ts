/**
 * The notifier, tested where it matters. The sending is `@marianmeres/ntfy` and has its own tests;
 * what is checked here is the seam — that a target typed at the driver resolves to the URL the
 * driver then prints, and that a message handed to `send` arrives at a server as ntfy expects it,
 * headers included, since that is where the title, the priority and the tags travel.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { type Message, parseTarget, send } from "../src/notify.ts";

test("parseTarget — the spellings a person means by 'notify me here'", () => {
	assert.deepStrictEqual(parseTarget("sprint-mm").url, "https://ntfy.sh/sprint-mm");
	assert.deepStrictEqual(parseTarget("ntfy.sh/sprint-mm").url, "https://ntfy.sh/sprint-mm");
	assert.deepStrictEqual(
		parseTarget("https://ntfy.sh/sprint-mm").url,
		"https://ntfy.sh/sprint-mm",
	);
	assert.deepStrictEqual(
		parseTarget("https://ntfy.example.com/sprint-mm").url,
		"https://ntfy.example.com/sprint-mm",
	);
	// A trailing slash is a paste artefact, and ntfy's own auth/display options live in the query.
	assert.deepStrictEqual(parseTarget("  https://ntfy.sh/mm/  ").url, "https://ntfy.sh/mm");
	assert.deepStrictEqual(
		parseTarget("https://ntfy.sh/mm?auth=abc").url,
		"https://ntfy.sh/mm?auth=abc",
	);
	// http stays http: a self-hosted server on the LAN is a legitimate target.
	assert.deepStrictEqual(parseTarget("http://127.0.0.1:8080/mm").url, "http://127.0.0.1:8080/mm");
	// So is one reverse-proxied under a path — the prefix is the server's, the last segment the topic.
	assert.deepStrictEqual(
		parseTarget("https://example.com/ntfy/mm").url,
		"https://example.com/ntfy/mm",
	);
});

test("parseTarget — anything ambiguous is an error, never a guess", () => {
	for (const bad of ["", "   ", "https://ntfy.sh", "https://ntfy.sh/", "not a topic", "??"]) {
		assert.ok(parseTarget(bad).error, `expected an error for ${JSON.stringify(bad)}`);
		assert.deepStrictEqual(parseTarget(bad).url, undefined);
	}
});

/**
 * A one-request ntfy stand-in, in its **own process**.
 *
 * `send` blocks the event loop until curl returns — that is the whole point of it, and it is why a
 * server hosted in this isolate would never get to accept the connection. In the driver nothing is
 * waiting on that loop by then; in a test it means the stand-in has to be a subprocess.
 */
async function capture(
	m: Message,
	opts: { token?: string; status?: number } = {},
): Promise<{
	ok: boolean;
	why: string;
	got: { headers: Record<string, string>; body: string } | null;
}> {
	const dir = await mkdtemp(join(tmpdir(), "sprint-notify-test-"));
	const dump = join(dir, "request.json");
	// Plain JS, so the child needs nothing but Node. The request is on disk before the response is
	// sent, and `send` does not return before the response arrives. The port goes out as text, not
	// through `console.log`: run from a terminal, the test runner hands its children FORCE_COLOR,
	// and a logged number then arrives wrapped in colour codes and parses as NaN.
	const script = `
		import { writeFileSync } from "node:fs";
		import { createServer } from "node:http";
		const [status, dump] = process.argv.slice(2);
		const server = createServer((req, res) => {
			let body = "";
			req.setEncoding("utf8");
			req.on("data", (c) => (body += c));
			req.on("end", () => {
				writeFileSync(dump, JSON.stringify({ headers: req.headers, body }));
				res.writeHead(Number(status), { "content-type": "application/json" });
				res.end("{}");
			});
		});
		server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\\n"));
	`;
	const file = join(dir, "server.mjs");
	await writeFile(file, script);
	const child = spawn(process.execPath, [file, String(opts.status ?? 200), dump], {
		stdio: ["ignore", "pipe", "ignore"],
	});
	child.stdout.setEncoding("utf8");
	const [first] = await once(child.stdout, "data");
	const port = Number(String(first).trim());
	try {
		const r = send(
			{
				url: `http://127.0.0.1:${port}/sprint-test`,
				token: opts.token ?? null,
				timeoutSec: 5,
			},
			m,
		);
		const raw = await readFile(dump, "utf8").catch(() => "");
		return { ...r, got: raw ? JSON.parse(raw) : null };
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = once(child, "exit");
			child.kill("SIGKILL");
			await exited;
		}
		child.stdout.destroy();
		await rm(dir, { recursive: true, force: true });
	}
}

const MSG: Message = {
	title: "sprint docs/plan: needs you",
	body: "verification failed after T03\n✅ 2 · ⬜ 4 of 6",
	priority: 4,
	tags: "warning",
};

test("send — the message arrives as ntfy expects it", async () => {
	const { ok, why, got } = await capture(MSG);
	assert.deepStrictEqual(ok, true, why);
	assert.ok(got);
	assert.deepStrictEqual(got.headers["x-title"], MSG.title);
	assert.deepStrictEqual(got.headers["x-priority"], "4");
	assert.deepStrictEqual(got.headers["x-tags"], "warning");
	assert.deepStrictEqual(got.headers.authorization, undefined);
	// The body carries the emoji and the newlines — only headers are ASCII-only.
	assert.deepStrictEqual(got.body, MSG.body);
});

test("send — a non-ASCII title is encoded, not mangled or dropped", async () => {
	const { ok, got } = await capture({ ...MSG, title: "sprint docs/plán: hotové ✅" });
	assert.deepStrictEqual(ok, true);
	assert.ok(got);
	// RFC 2047, which is what ntfy decodes.
	assert.match(got.headers["x-title"], /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
	assert.deepStrictEqual(
		new TextDecoder().decode(
			Uint8Array.from(atob(got.headers["x-title"].slice(10, -2)), (c) => c.charCodeAt(0)),
		),
		"sprint docs/plán: hotové ✅",
	);
});

test("send — a token becomes a bearer header", async () => {
	const { got } = await capture(MSG, { token: "tk_secret" });
	assert.deepStrictEqual(got?.headers.authorization, "Bearer tk_secret");
});

test("send — an HTTP error is a failure, not a silent success", async () => {
	const { ok, why } = await capture(MSG, { status: 403 });
	assert.deepStrictEqual(ok, false);
	assert.match(why, /curl exit/);
});

test("send — an unreachable server fails without throwing", () => {
	// Port 9 is discard; nothing accepts there. --retry-connrefused makes this the slow path,
	// which is the point: it must still come back with a verdict rather than an exception.
	const r = send({ url: "http://127.0.0.1:9/sprint-test", token: null, timeoutSec: 2 }, MSG);
	assert.deepStrictEqual(r.ok, false);
	assert.ok(r.why.length > 0);
});

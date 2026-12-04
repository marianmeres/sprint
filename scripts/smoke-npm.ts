/**
 * Smoke-tests the built npm package (`pnpm run smoke`, or `node scripts/smoke-npm.ts` after
 * `pnpm run build`).
 *
 * `pnpm pack`s the repo root — the tarball `pnpm publish` would upload — and in a throw-away
 * project under the OS temp dir installs it with npm, as a consumer gets it. Then:
 *
 *  1. checks the installed package.json (the `.` export and its files, the `sprint` bin, the two
 *     runtime dependencies, `engines.node`), that the tarball carries the documents and the skill
 *     the bin serves, and that it carries no repo-only directory;
 *  2. runs the installed bin through npm's link, as `npx @marianmeres/sprint` does: `--version`;
 *  3. imports the library export and parses a tracker with it;
 *  4. runs the whole end-to-end suite (tests/e2e.sh) against the installed `dist/cli.js`.
 *
 * Step 4 is the point. The suite otherwise runs `src/*.ts`, which Node executes by stripping
 * types, and Node refuses to do that under `node_modules`: only here does the driver run as built
 * JavaScript, from the place a consumer has it, finding its documents relative to `dist/`.
 *
 * Repo tool, Node only (nothing here is shipped).
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PKG = "@marianmeres/sprint";
const BIN = "sprint";

/** Repo directories the published tarball must not carry. */
const REPO_ONLY = ["src", "tests", "scripts", "tmp", "docs", "node_modules", ".claude"];
/** What the bin reads at run time, relative to the package root (see src/docs.ts). */
const SHIPPED = ["PLANNING.md", "SPEC.md", "skill/sprint-plan/SKILL.md", "README.md", "LICENSE"];
const RUNTIME_DEPS = ["@marianmeres/cli-status-line", "@marianmeres/ntfy"];

/** Step 3: a library consumer. */
const LIBRARY = `
import assert from "node:assert/strict";
import { parse, selectNext } from "${PKG}";

const { tasks, malformed } = parse(\`
| Status | ID  | Deps | Task | Source | Commit |
| ------ | --- | ---- | ---- | ------ | ------ |
| ✅     | T01 | —    | a    | s      | —      |
| ⬜     | T02 | T01  | b    | s      | —      |
\`);
assert.deepEqual(malformed, []);
assert.equal(tasks.length, 2);
assert.equal(selectNext(tasks)?.id, "T02");
console.log("smoke: the library export imports and parses a tracker");
`;

type Manifest = {
	name?: string;
	version?: string;
	exports?: Record<string, Record<string, string>>;
	bin?: Record<string, string>;
	dependencies?: Record<string, string>;
	engines?: Record<string, string>;
};

function run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
	console.log(`smoke: $ ${[cmd, ...args].join(" ")}`);
	return execFileSync(cmd, args, {
		cwd,
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
	});
}

function check(condition: unknown, what: string): asserts condition {
	if (!condition) throw new Error(`smoke: ${what}`);
}

function checkInstalledManifest(dir: string): Manifest {
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
	check(pkg.name === PKG, `installed package is "${pkg.name}", expected "${PKG}"`);
	const exportKeys = Object.keys(pkg.exports ?? {});
	check(
		JSON.stringify(exportKeys) === JSON.stringify(["."]),
		`exports keys are ${JSON.stringify(exportKeys)}`,
	);
	for (const kind of ["types", "default"]) {
		const file = pkg.exports?.["."]?.[kind];
		check(file && existsSync(join(dir, file)), `exports["."].${kind} does not exist: ${file}`);
	}
	const bin = pkg.bin?.[BIN];
	check(bin && existsSync(join(dir, bin)), `bin "${BIN}" does not exist: ${bin}`);
	check(
		readFileSync(join(dir, bin), "utf8").startsWith("#!/usr/bin/env node\n"),
		`bin "${bin}" has lost its shebang`,
	);
	for (const dep of RUNTIME_DEPS) {
		check(
			typeof pkg.dependencies?.[dep] === "string",
			`${dep} is not a runtime dependency: ${JSON.stringify(pkg.dependencies)}`,
		);
	}
	check(typeof pkg.engines?.node === "string", "engines.node missing");
	for (const name of SHIPPED) check(existsSync(join(dir, name)), `the tarball lacks "${name}"`);
	for (const name of REPO_ONLY) {
		check(!existsSync(join(dir, name)), `the tarball carries "${name}/"`);
	}
	console.log(
		`smoke: ${pkg.name}@${pkg.version} - bin ${BIN} → ${bin}, engines.node ${pkg.engines?.node}, ` +
			`ships ${SHIPPED.join(", ")}`,
	);
	return pkg;
}

check(
	["mod.js", "mod.d.ts", "cli.js"].every((f) => existsSync(join(ROOT, "dist", f))),
	"dist/ is missing - run `pnpm run build` first",
);

const project = mkdtempSync(join(tmpdir(), "sprint-npm-smoke-"));
try {
	writeFileSync(
		join(project, "package.json"),
		JSON.stringify({ name: "sprint-npm-smoke", private: true, type: "module" }),
	);
	const packDir = join(project, "pack");
	mkdirSync(packDir);
	run("pnpm", ["pack", "--pack-destination", packDir], ROOT);
	const tarballs = readdirSync(packDir).filter((f) => f.endsWith(".tgz"));
	const [tarball] = tarballs;
	check(
		tarballs.length === 1 && tarball,
		`expected one tarball, got ${JSON.stringify(tarballs)}`,
	);

	run(
		"npm",
		["install", "--no-audit", "--no-fund", "--loglevel=error", join(packDir, tarball)],
		project,
	);
	const installed = join(project, "node_modules", PKG);
	const pkg = checkInstalledManifest(installed);

	// The bin, through npm's link: what `npx @marianmeres/sprint` and an installed `sprint` run.
	const version = run(join(project, "node_modules", ".bin", BIN), ["--version"], project).trim();
	check(version === pkg.version, `--version printed "${version}", expected "${pkg.version}"`);
	console.log("smoke: the bin runs from dist/ through npm's link (--version)");

	writeFileSync(join(project, "library.mjs"), LIBRARY);
	process.stdout.write(run(process.execPath, ["library.mjs"], project));

	// The suite, pointed at the installed build. Its output is the suite's own; a failure is its
	// exit code, which `execFileSync` turns into a throw.
	console.log(`smoke: $ SPRINT_E2E_DRIVER=<installed>/dist/cli.js tests/e2e.sh`);
	execFileSync(join(ROOT, "tests", "e2e.sh"), [], {
		cwd: ROOT,
		env: { ...process.env, SPRINT_E2E_DRIVER: join(installed, "dist", "cli.js") },
		stdio: "inherit",
	});
	console.log("smoke: OK");
} finally {
	rmSync(project, { recursive: true, force: true });
}

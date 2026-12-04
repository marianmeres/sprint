/**
 * `@marianmeres/sprint` — the tracker half of the EXECUTE-phase driver, as a library.
 *
 * The parser is exported separately from the driver because it has more than one consumer: the
 * driver itself, the standalone validation a plan is checked with when it is authored, and
 * anything else that wants to read a `PROGRESS.md` without shelling out. Everything here is a pure
 * function of the tracker's text — no filesystem, no git, no process exit.
 *
 * The format it parses is specified in ../SPEC.md; the planning convention that produces such
 * files is ../PLANNING.md.
 *
 * The driver itself is ./cli.ts and is meant to be run, not imported.
 */

export {
	blockingDeps,
	commitCellEmpty,
	declaredBranch,
	duplicateIds,
	headerCols,
	type Kind,
	lightRowsUnverified,
	type Malformed,
	mangledDirectives,
	optionsDeclarations,
	optionsInForce,
	optionsLine,
	parse,
	STATUS,
	selectNext,
	setCommitCell,
	splitCells,
	type Task,
	unknownDirectives,
	type VerifyCommand,
	validateDeps,
	verifyCommands,
	verifyPlan,
} from "./tracker.ts";

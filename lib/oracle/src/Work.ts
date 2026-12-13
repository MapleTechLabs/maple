/**
 * Work bounds for mutation runs. A law with `work: { ratio }` promises that the owned code does no
 * more than `ratio` times the unmodified code's work for the same history, so a change that drops a
 * shortcut, and changes no answer, still fails.
 *
 * Work is a count, never a time: how many mutation sites the code evaluates. StrykerJS (10.x) runs
 * each site as `stryMutAct(id) ? mutant : (stryCov(id), original)`. `stryCov` runs once per site
 * evaluated the original way and reads `__stryker__.currentTestId` three times when a test id is set
 * (the dry run) and once when not (mutant runs); the active mutant's site counts itself in
 * `__stryker__.hitCount`. So work = `stryCov` calls + hits, the same count in both modes, read
 * through a counting accessor on `currentTestId`. (Counting `activeMutant` reads instead is biased:
 * an active mutant short-circuits the checks of the mutants after it at its site.)
 *
 * Under the dry run (no active mutant) each judged test records its work to `MAPLE_ORACLE_WORK_FILE`;
 * under a mutant run it reads the record back and fails past the bound, or fails when the record is
 * missing or malformed. Without that variable, or outside Stryker, nothing is counted or judged.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import {
	Array as Arr,
	Config,
	Effect,
	Number as Num,
	Option,
	pipe,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"

/** What StrykerJS keeps on `globalThis.__stryker__` (its default `globalNamespace`). */
export interface StrykerNamespace {
	activeMutant?: string | undefined
	currentTestId?: string | undefined
	hitCount?: number | undefined
}

declare global {
	var __stryker__: StrykerNamespace | undefined
}

/** `currentTestId` reads per `stryCov` call: with a test id set, and without. */
const READS_WITH_TEST_ID = 3
const READS_WITHOUT_TEST_ID = 1

// The count is module-global: judged tests must run one at a time, never concurrent evaluations.
let reads = 0
const counted = new WeakSet<StrykerNamespace>()

/** Count reads of `currentTestId` from now on, keeping whatever value Stryker sets. */
const install = (ns: StrykerNamespace): void => {
	if (counted.has(ns)) return
	counted.add(ns)
	let current = ns.currentTestId
	Object.defineProperty(ns, "currentTestId", {
		configurable: true,
		enumerable: true,
		get: () => {
			reads = Num.increment(reads)
			return current
		},
		set: (value: string | undefined) => {
			current = value
		},
	})
}

/** The site evaluations so far: `stryCov` calls (from the reads) plus the active mutant's hits. */
const evaluations = (ns: StrykerNamespace, dry: boolean): number =>
	Num.sum(Num.divideUnsafe(reads, dry ? READS_WITH_TEST_ID : READS_WITHOUT_TEST_ID), ns.hitCount ?? 0)

const workFile = Config.option(Config.NonEmptyString("MAPLE_ORACLE_WORK_FILE"))

/** A mutant run cannot judge a test: the dry run's record is missing or malformed. */
export class WorkBaselineError extends Schema.TaggedError<WorkBaselineError>()(
	"@maple/oracle/WorkBaselineError",
	{ message: Schema.String },
) {}

const COUNT = /^\d+(\.\d+)?$/

/** A key as the work file writes it: `%`, tab, CR and newline percent-encoded, so a line stays two fields. */
export const encodeKey = (key: string): string =>
	pipe(
		key,
		Str.replaceAll("%", "%25"),
		Str.replaceAll("\t", "%09"),
		Str.replaceAll("\n", "%0A"),
		Str.replaceAll("\r", "%0D"),
	)

/** The dry run's record: one `key<TAB>work` line per judged test (keys as `encodeKey` writes them), the last line per key winning. */
export const parseBaselines = (
	text: string,
): Effect.Effect<Readonly<Record<string, number>>, WorkBaselineError> =>
	Effect.map(
		Effect.forEach(
			Arr.filter(
				Arr.map(Str.split(text, "\n"), (line, i) => [line, Num.increment(i)] as const),
				([line]) => line !== "",
			),
			([line, n]) => {
				const fields = Str.split(line, "\t")
				const [key, count] = fields
				// 400 nines match COUNT but parse to Infinity, which no work could exceed.
				const work = count !== undefined && COUNT.test(count) ? Number(count) : Number.NaN
				return fields.length === 2 && key !== undefined && key !== "" && Number.isFinite(work)
					? Effect.succeed([key, work] as const)
					: Effect.fail(
							new WorkBaselineError({
								message: `line ${n} of the work file is not "key<TAB>count"`,
							}),
						)
			},
		),
		Rec.fromEntries,
	)

const baselineOf = (path: string, key: string): Effect.Effect<number, WorkBaselineError> =>
	existsSync(path)
		? Effect.flatMap(parseBaselines(readFileSync(path, "utf8")), (all) =>
				Effect.fromOption(Rec.get(all, encodeKey(key))).pipe(
					Effect.mapError(
						() => new WorkBaselineError({ message: `the dry run recorded no work for "${key}"` }),
					),
				),
			)
		: Effect.fail(new WorkBaselineError({ message: "the work file is missing: run the dry run first" }))

/** How a judged test's work compares with the unmodified code's. */
export type Judgement =
	| { readonly _tag: "Off" }
	| { readonly _tag: "Recorded"; readonly work: number }
	| { readonly _tag: "Within"; readonly work: number; readonly baseline: number }
	| { readonly _tag: "Exceeded"; readonly work: number; readonly baseline: number }

/**
 * Run `effect`, counting its site evaluations, and record or judge them under `key`: recorded under
 * the dry run, judged against the recording under a mutant run (failing closed when the recording is
 * missing or malformed), off otherwise.
 */
export const bounded = <A, E, R>(
	key: string,
	ratio: number,
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<readonly [A, Judgement], E | WorkBaselineError, R> =>
	Effect.flatMap(
		Effect.orElseSucceed(workFile, () => Option.none<string>()),
		(path): Effect.Effect<readonly [A, Judgement], E | WorkBaselineError, R> => {
			const ns = globalThis.__stryker__
			if (Option.isNone(path) || ns === undefined)
				return Effect.map(effect, (a) => [a, { _tag: "Off" }] as const)
			install(ns)
			const dry = ns.activeMutant === undefined
			const start = evaluations(ns, dry)
			return Effect.flatMap(effect, (a) => {
				const work = Num.subtract(evaluations(ns, dry), start)
				if (dry) {
					appendFileSync(path.value, `${encodeKey(key)}\t${work}\n`)
					return Effect.succeed([a, { _tag: "Recorded", work }] as const)
				}
				return Effect.map(baselineOf(path.value, key), (baseline): readonly [A, Judgement] => [
					a,
					work > Num.multiply(ratio, baseline)
						? { _tag: "Exceeded", work, baseline }
						: { _tag: "Within", work, baseline },
				])
			})
		},
	)

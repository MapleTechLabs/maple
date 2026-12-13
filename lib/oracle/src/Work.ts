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
 * under a mutant run it reads the record back and fails past the bound. Without that variable, or
 * outside Stryker, nothing is counted or judged.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { Number as Num, Array as Arr, Config, Effect, Option, Record as Rec, String as Str } from "effect"

/** What StrykerJS keeps on `globalThis.__stryker__` (its default `globalNamespace`). */
interface StrykerNamespace {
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

let reads = 0
let counting = false

/** Count reads of `currentTestId` from now on, keeping whatever value Stryker sets. */
const install = (ns: StrykerNamespace): void => {
	if (counting) return
	counting = true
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

const baselines = (path: string): Readonly<Record<string, number>> =>
	existsSync(path)
		? Rec.fromEntries(
				Arr.flatMap(Str.split(readFileSync(path, "utf8"), "\n"), (line) => {
					const [key, count] = Str.split(line, "\t")
					return key === undefined || count === undefined ? [] : [[key, Number(count)] as const]
				}),
			)
		: {}

/** How a judged test's work compares with the unmodified code's. */
export type Judgement =
	| { readonly _tag: "Off" }
	| { readonly _tag: "Recorded"; readonly work: number }
	| { readonly _tag: "Within"; readonly work: number; readonly baseline: number }
	| { readonly _tag: "Exceeded"; readonly work: number; readonly baseline: number }

/**
 * Run `effect`, counting its site evaluations, and record or judge them under `key`: recorded under
 * the dry run, judged against the recording under a mutant run, off otherwise.
 */
export const bounded = <A, E, R>(
	key: string,
	ratio: number,
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<readonly [A, Judgement], E, R> =>
	Effect.flatMap(
		Effect.orElseSucceed(workFile, () => Option.none<string>()),
		(path) => {
			const ns = globalThis.__stryker__
			if (Option.isNone(path) || ns === undefined)
				return Effect.map(effect, (a) => [a, { _tag: "Off" }] as const)
			install(ns)
			const dry = ns.activeMutant === undefined
			const start = evaluations(ns, dry)
			return Effect.map(effect, (a): readonly [A, Judgement] => {
				const work = Num.subtract(evaluations(ns, dry), start)
				if (dry) {
					appendFileSync(path.value, `${key}\t${work}\n`)
					return [a, { _tag: "Recorded", work }]
				}
				return Option.match(Rec.get(baselines(path.value), key), {
					onNone: () => [a, { _tag: "Off" }],
					onSome: (baseline) => [
						a,
						work > Num.multiply(ratio, baseline)
							? { _tag: "Exceeded", work, baseline }
							: { _tag: "Within", work, baseline },
					],
				})
			})
		},
	)

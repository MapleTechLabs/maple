/**
 * Meta-tests: every failure path of the runner really fails, with the seed, shrunk input and the
 * advice its message promises. Cases run directly (`Oracle.cases`), not through Vitest registration.
 */
import { assert, describe, it } from "@effect/vitest"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Array as Arr, ConfigProvider, Effect, Option, String as Str } from "effect"

import * as Gen from "./Gen"
import * as Oracle from "./Oracle"
import * as Work from "./Work"

/** Isolate from any ORACLE_* or work-file variable in the environment. */
const env = (values: Record<string, string> = {}) => ConfigProvider.layer(ConfigProvider.fromUnknown(values))

const scratch = mkdtempSync(join(tmpdir(), "oracle-meta-"))
const NO_CORPUS = { regressions: join(scratch, "none.json") }

const basics = { id: "meta", statement: "For every n, double(n) is 2n.", authority: "meta-test" }
const ints = { arbitrary: Gen.int(0, 100), constructed: [{ name: "zero", history: 0 }], runs: 50 }
const identity = (n: number) => n

const doubling = Oracle.law({
	...basics,
	histories: ints,
	resolve: identity,
	model: (n) => n * 2,
	run: (n) => Effect.sync(() => n * 2),
	check: (_n, observed, expected) => Oracle.differs("double", observed, expected),
	calibrations: [{ name: "off by one", history: "zero", corrupt: (o) => o + 1 }],
})

/** Throws (a defect) past 10. */
const throwing = Oracle.law({
	...doubling,
	run: (n: number) =>
		Effect.sync(() => {
			if (n > 10) throw new Error(`boom at ${n}`)
			return n * 2
		}),
})

const caseNamed = <S>(all: ReadonlyArray<Oracle.Case<S>>, name: string): Oracle.Case<S> =>
	Option.getOrThrowWith(
		Arr.findFirst(all, (c) => c.name === name),
		() => new Error(`no case "${name}"`),
	)

/** The failure message of a case that must fail. */
const failing = <S>(all: ReadonlyArray<Oracle.Case<S>>, name: string, values?: Record<string, string>) =>
	Effect.map(Effect.flip(Effect.provide(caseNamed(all, name).test, env(values))), (e) => e.message)

const passing = <S>(all: ReadonlyArray<Oracle.Case<S>>, name: string, values?: Record<string, string>) =>
	Effect.provide(caseNamed(all, name).test, env(values))

const plain = <H, P, X, O, E>(law: Oracle.Law<H, P, X, O, E>, options: Oracle.TestOptions = NO_CORPUS) =>
	Oracle.cases(law, Oracle.isolated, options)

// The registration path itself, on a law that holds.
Oracle.test(doubling)

it.effect("Oracle runner", ({ task }) =>
	Effect.gen(function* () {
		{
			// a replay token reproduces the shrunk failure
			const message = yield* failing(plain(throwing), "generated: seed 1")
			const token = Option.getOrThrow(Option.fromNullishOr(/Replay: (\S+)/.exec(message)?.[1]))
			const viaOption = yield* failing(
				plain(throwing, { ...NO_CORPUS, replay: token }),
				"generated: seed 1",
			)
			assert.include(viaOption, "replay")
			assert.include(viaOption, "Shrunk input: 11")
			// the printed filter selects only the fixed-seed test `Oracle.test(doubling)` registered above
			const filter = Option.getOrThrow(Option.fromNullishOr(/with -t '([^']+)'/.exec(message)?.[1]))
			const registered = Arr.flatMap(task.file.tasks, (t) => (t.type === "suite" ? t.tasks : [t]))
			const selected = Arr.filter(registered, (t) => new RegExp(filter).test(t.fullTestName ?? ""))
			assert.deepStrictEqual(
				Arr.map(selected, (t) => t.name),
				["generated: seed 1"],
			)
			const viaEnv = yield* failing(plain(throwing), "generated: seed 1", { ORACLE_REPLAY: token })
			assert.include(viaEnv, "Shrunk input: 11")
		}
		{
			// ORACLE_RUNS takes a count or a multiple, and rejects anything else
			assert.deepStrictEqual(Oracle.runsWith(100, Option.some("10x")), Option.some(1000))
			assert.deepStrictEqual(Oracle.runsWith(100, Option.some("7")), Option.some(7))
			assert.deepStrictEqual(Oracle.runsWith(100, Option.some("0")), Option.none())
			assert.deepStrictEqual(Oracle.runsWith(100, Option.some("ten")), Option.none())
			const message = yield* failing(plain(doubling), "generated: seed 1", { ORACLE_RUNS: "ten" })
			assert.include(message, "ORACLE_RUNS")
		}
		{
			// a calibration label names the check that must reject
			const message = yield* failing(
				plain({
					...doubling,
					check: (_n: number, observed: number, expected: number) =>
						Oracle.first(
							Oracle.differs("sign", observed < 0, false),
							Oracle.differs("double", observed, expected),
						),
					calibrations: [{ name: "negated", history: "zero", label: "double", corrupt: () => -1 }],
				}),
				"calibration: negated",
			)
			assert.include(message, 'failed "sign", expected "double"')
		}
	}),
)

describe("Oracle reach", () => {
	const big = (extra: Partial<Oracle.Reaching<number>> = {}) =>
		Oracle.law({
			...doubling,
			histories: {
				...ints,
				constructed: [...ints.constructed, { name: "huge", history: 5000 }],
				states: ["big", "small"],
				...extra,
			},
			reached: (n: number) => (n > 1000 ? ["big"] : ["small"]),
		})

	it.effect("minimum asks for that many passing histories per state", () =>
		Effect.gen(function* () {
			const message = yield* failing(
				plain(big({ constructedOnly: ["big"], minimum: { small: 1000 } })),
				"generated: seed 1",
			)
			assert.include(message, "small: 50 of 1000")
		}),
	)

	// Draws lean to the ends of a range, so 20 runs miss its middle on some seeds and not on others.
	const rare = (extra: Partial<Oracle.Reaching<number>> = {}) =>
		Oracle.law({
			...doubling,
			histories: { ...ints, arbitrary: Gen.int(0, 100), runs: 20, states: ["middle"], ...extra },
			reached: (n: number) => (n >= 45 && n <= 55 ? ["middle"] : []),
		})
	const SEEDS = Arr.range(1, 200)

	it.effect("a random seed draws more histories before it calls a state missing", () =>
		Effect.gen(function* () {
			// The fixed seed gets no extra histories, so running it on each seed shows which ones fall short.
			const short = yield* Effect.filter(SEEDS, (seed) =>
				Effect.isFailure(passing(plain(rare({ seed })), `generated: seed ${seed}`)),
			)
			assert.isAbove(short.length, 10)
			const missed = yield* Effect.filter(short, (seed) =>
				Effect.isFailure(
					passing(plain(rare()), "generated: random seed", { ORACLE_SEED: String(seed) }),
				),
			)
			assert.isBelow(missed.length, short.length / 3)
		}),
	)

	it.effect("a state no history reaches still fails a random seed, with every history counted", () =>
		Effect.gen(function* () {
			const message = yield* failing(plain(big()), "generated: random seed", { ORACLE_SEED: "9" })
			// 50 histories, then 4 rounds of 13.
			assert.include(message, "seed 9: 102 passing generated histories reached too few of big")
			assert.include(message, "big: 0 of 1  <- short")
		}),
	)

	it.effect("a random seed that reaches every state draws no extra histories", () =>
		Effect.gen(function* () {
			let evaluated = 0
			const reached = Oracle.law({
				...big({ states: ["small"] }),
				run: (n: number) => Effect.sync(() => (evaluated++, n * 2)),
			})
			// This case runs generated histories only, and all of them pass, so nothing is shrunk.
			yield* passing(plain(reached), "generated: random seed", { ORACLE_SEED: "9" })
			assert.strictEqual(evaluated, 50)
		}),
	)

	it.effect("the fixed seed gets no extra histories", () =>
		Effect.gen(function* () {
			const message = yield* failing(plain(big()), "generated: seed 1")
			assert.include(message, "seed 1: 50 passing generated histories reached too few of big")
		}),
	)

	it.effect("a failure first found in an extra round replays from its token", () =>
		Effect.gen(function* () {
			const broken = Oracle.law({
				...big(),
				run: (n: number) => Effect.sync(() => (n >= 40 && n < 50 ? n * 2 + 1 : n * 2)),
			})
			// The first round of seed 185 has nothing from 40 to 49; its third extra round draws 46.
			const message = yield* failing(plain(broken), "generated: random seed", { ORACLE_SEED: "185" })
			assert.include(message, "seed 185, extra round 3")
			// The shrunk input and its violation, up to the token.
			const counterexample = (text: string) => /Shrunk input: [^]*(?=\nReplay: )/.exec(text)?.[0] ?? ""
			assert.include(counterexample(message), "Shrunk input: 40\n")
			const token = Option.getOrThrow(Option.fromNullishOr(/Replay: (\S+)/.exec(message)?.[1]))
			const replayed = yield* failing(plain(broken), "generated: seed 1", { ORACLE_REPLAY: token })
			assert.strictEqual(counterexample(replayed), counterexample(message))
		}),
	)
})

describe("Oracle sampled bases", () => {
	it.effect("a built edge failing on a sampled base shrinks and shows the seed", () =>
		Effect.gen(function* () {
			// 3 is the default count of sampled bases.
			const shifted = (bases = 3) =>
				Oracle.law({
					...throwing,
					histories: {
						...ints,
						base: 0,
						bases,
						constructed: [{ name: "shifted", build: (n: number) => n }],
					},
					run: (n: number) =>
						Effect.sync(() => {
							if (n >= 1) throw new Error(`boom at ${n}`)
							return n * 2
						}),
					calibrations: [{ name: "off by one", history: "shifted", corrupt: (o: number) => o + 1 }],
				})
			const law = shifted()
			yield* passing(plain(law), "constructed: shifted")
			const message = yield* failing(plain(law), "constructed: shifted, on sampled bases")
			assert.include(message, "on sampled bases, seed 1")
			assert.include(message, "Shrunk input: 1")
			assert.include(message, "boom at 1")
			// Zero bases asks for no sampled base, where the checker would refuse zero runs.
			yield* passing(plain(shifted(0)), "constructed: shifted, on sampled bases")
		}),
	)
})

describe("Oracle isolation", () => {
	it.effect("a fingerprint changed in place still shows the drift", () =>
		Effect.gen(function* () {
			const rows: Array<number> = []
			const leaky = Oracle.law({
				...doubling,
				run: (n: number) =>
					Effect.sync(() => {
						rows.push(n)
						return n * 2
					}),
			})
			// The same live array before and after: only a copy taken first can see the push.
			const message = yield* failing(
				Oracle.cases(leaky, (d) => Oracle.shared(d, Effect.succeed(rows)), NO_CORPUS),
				"generated: seed 1",
			)
			assert.include(message, "fingerprint drift")
			const opaque = yield* failing(
				Oracle.cases(
					doubling,
					(d) =>
						Oracle.shared(
							d,
							Effect.sync(() => new Map()),
						),
					NO_CORPUS,
				),
				"generated: seed 1",
			)
			assert.include(opaque, "plain data")
		}),
	)
})

/** A history that holds itself, which JSON cannot write. */
interface Cyclic {
	readonly n: number
	self?: Cyclic
}

describe("Oracle regression corpus", () => {
	it.effect("entries replay first as constructed tests", () =>
		Effect.gen(function* () {
			const path = join(scratch, "meta.oracle-regressions.json")
			writeFileSync(
				path,
				JSON.stringify([
					{ name: "eleven", history: 11 },
					{ name: "three", history: 3 },
				]),
			)
			const all = plain(throwing, { regressions: path })
			assert.strictEqual(all[0]?.name, "regression: eleven")
			const message = yield* failing(all, "regression: eleven")
			assert.include(message, "boom at 11")
			yield* passing(all, "regression: three")
		}),
	)

	it("survivesJson accepts exactly what JSON gives back", () => {
		Arr.forEach([0, 1.5, "a", true, null, [1, { a: [null] }], { b: "c" }], (v) =>
			assert.isTrue(Oracle.survivesJson(v), JSON.stringify(v)),
		)
		const shared = { a: 1 }
		assert.isTrue(Oracle.survivesJson([shared, shared]), "a shared, acyclic member")
		const sparse: Array<number> = []
		sparse[1] = 1
		const extra = Object.assign([1], { note: "x" })
		const cyclic: Record<string, unknown> = {}
		cyclic["self"] = cyclic
		const lossy = [
			-0,
			Number.NaN,
			Infinity,
			undefined,
			[undefined],
			{ a: -0 },
			new Map(),
			1n,
			sparse,
			extra,
			cyclic,
			Object.defineProperty({}, "n", { value: 11 }),
		]
		Arr.forEach(lossy, (v, i) => assert.isFalse(Oracle.survivesJson(v), `lossy[${i}]`))
	})

	it.effect("a cyclic failing history keeps its report and replay token, with no corpus entry", () =>
		Effect.gen(function* () {
			{
				const cyclicOf = (n: number): Cyclic => {
					const h: Cyclic = { n }
					h.self = h
					return h
				}
				const law = Oracle.law({
					...doubling,
					histories: {
						...ints,
						arbitrary: Gen.map(Gen.int(0, 100), cyclicOf),
						constructed: [{ name: "zero", history: cyclicOf(0) }],
					},
					resolve: (h: { n: number }) => h.n,
					run: (n: number) =>
						Effect.sync(() => {
							if (n > 10) throw new Error(`boom at ${n}`)
							return n * 2
						}),
				})
				const message = yield* failing(plain(law), "generated: seed 1")
				assert.include(message, "boom at 11")
				assert.include(message, "ORACLE_REPLAY=")
				assert.include(message, "No corpus entry")
			}
			{
				// a malformed corpus fails instead of being skipped
				const path = join(scratch, "bad.oracle-regressions.json")
				writeFileSync(path, "{ not json")
				const message = yield* failing(plain(doubling, { regressions: path }), "regressions")
				assert.include(message, "is not a corpus")
			}
		}),
	)
})

describe("Oracle mutants", () => {
	/** Wrong only past 1000: only the constructed "huge" edge reaches it. */
	const huge = { name: "huge only", run: (n: number) => Effect.sync(() => n * 2 + (n > 1000 ? 1 : 0)) }
	const withHuge = (mutants: ReadonlyArray<Oracle.Mutant<number, number>>) =>
		plain({
			...doubling,
			histories: { ...ints, constructed: [...ints.constructed, { name: "huge", history: 5000 }] },
			mutants,
		})

	it.effect("a surviving mutant fails with its run count and seed", () =>
		Effect.gen(function* () {
			const message = yield* failing(withHuge([huge]), "mutant: huge only")
			assert.include(message, 'mutant "huge only" survived 50 generated histories on seed 1')
			assert.include(message, 'caughtBy: "constructed"')
			const either = yield* failing(
				plain({ ...doubling, mutants: [{ ...huge, caughtBy: "either" }] }),
				"mutant: huge only",
			)
			assert.include(either, "survived 1 constructed histories")
		}),
	)
})

describe("Oracle work bound", () => {
	/** One fake Stryker namespace for the whole file: `Work` counts reads of `currentTestId`. */
	const ns: Work.StrykerNamespace = {}
	let sites = 0
	const working = Oracle.law({
		...doubling,
		id: "meta-work",
		histories: { ...ints, runs: 3 },
		run: (n: number) =>
			Effect.sync(() => {
				Arr.forEach(Arr.range(1, sites), () => globalThis.__stryker__?.currentTestId)
				return n * 2
			}),
		work: { ratio: 1 },
	})
	const withStryker =
		(activeMutant: string | undefined) =>
		<A, E>(effect: Effect.Effect<A, E>) =>
			Effect.acquireUseRelease(
				Effect.sync(() => {
					ns.activeMutant = activeMutant
					globalThis.__stryker__ = ns
				}),
				() => effect,
				() =>
					Effect.sync(() => {
						globalThis.__stryker__ = undefined
					}),
			)
	const underMutant = withStryker("1")

	it.effect(
		"a mutant doing more work than the dry run fails, and a missing or malformed record fails closed",
		() =>
			Effect.gen(function* () {
				const file = join(scratch, "work.tsv")
				const values = { MAPLE_ORACLE_WORK_FILE: file }
				const all = plain(working)
				writeFileSync(file, "meta-work > constructed: zero\t5\n")
				sites = 5
				yield* underMutant(passing(all, "constructed: zero", values))
				sites = 10
				const exceeded = yield* underMutant(failing(all, "constructed: zero", values))
				assert.include(exceeded, "work bound: 10 site evaluations")
				const unrecorded = yield* underMutant(failing(all, "generated: seed 1", values))
				assert.include(unrecorded, "recorded no work")
				writeFileSync(file, "meta-work > constructed: zero\tfive\n")
				const malformed = yield* underMutant(failing(all, "constructed: zero", values))
				assert.include(malformed, "line 1 of the work file")
				writeFileSync(file, `meta-work > constructed: zero\t${Str.repeat("9", 400)}\n`)
				const infinite = yield* underMutant(failing(all, "constructed: zero", values))
				assert.include(infinite, "line 1 of the work file")
				const missing = yield* underMutant(
					failing(all, "constructed: zero", {
						MAPLE_ORACLE_WORK_FILE: join(scratch, "absent.tsv"),
					}),
				)
				assert.include(missing, "work file is missing")
			}),
	)
})

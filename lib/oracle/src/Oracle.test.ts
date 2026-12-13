/**
 * Meta-tests: every failure path of the runner really fails, with the seed, shrunk input and the
 * advice its message promises. Cases run directly (`Oracle.cases`), not through Vitest registration.
 */
import { assert, describe, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	Array as Arr,
	Clock,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	Option,
	Ref,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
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

describe("Oracle runner", () => {
	it.effect("a holding law passes every case", () =>
		Effect.forEach(plain(doubling), (c) => passing([c], c.name), { discard: true }),
	)

	it.effect("a defect in run shrinks, shows the seed, and prints replay and a corpus entry", () =>
		Effect.gen(function* () {
			const message = yield* failing(plain(throwing), "generated: seed 1")
			assert.include(message, "seed 1")
			assert.include(message, "defect")
			assert.include(message, "boom at 11")
			assert.include(message, "Shrunk input: 11")
			assert.include(message, "Replay: ")
			assert.include(message, "ORACLE_REPLAY=")
			assert.include(message, '"history": 11')
		}),
	)

	it.effect("a defect in model or check is caught the same way", () =>
		Effect.gen(function* () {
			const model = yield* failing(
				plain({
					...doubling,
					model: (n: number) => {
						if (n > 20) throw new Error("model broke")
						return n * 2
					},
				}),
				"generated: seed 1",
			)
			assert.include(model, "model broke")
			assert.include(model, "Shrunk input: 21")
			const random = yield* failing(plain(throwing), "generated: random seed", { ORACLE_SEED: "77" })
			assert.include(random, "seed 77")
		}),
	)

	it.effect("a replay token reproduces the shrunk failure", () =>
		Effect.gen(function* () {
			const message = yield* failing(plain(throwing), "generated: seed 1")
			const token = Option.getOrThrow(Option.fromNullishOr(/Replay: (\S+)/.exec(message)?.[1]))
			const viaOption = yield* failing(
				plain(throwing, { ...NO_CORPUS, replay: token }),
				"generated: seed 1",
			)
			assert.include(viaOption, "replay")
			assert.include(viaOption, "Shrunk input: 11")
			const viaEnv = yield* failing(plain(throwing), "generated: seed 1", { ORACLE_REPLAY: token })
			assert.include(viaEnv, "Shrunk input: 11")
		}),
	)

	it.effect("ORACLE_RUNS takes a count or a multiple, and rejects anything else", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(Oracle.runsWith(100, Option.some("10x")), Option.some(1000))
			assert.deepStrictEqual(Oracle.runsWith(100, Option.some("7")), Option.some(7))
			assert.deepStrictEqual(Oracle.runsWith(100, Option.some("0")), Option.none())
			assert.deepStrictEqual(Oracle.runsWith(100, Option.some("ten")), Option.none())
			const message = yield* failing(plain(doubling), "generated: seed 1", { ORACLE_RUNS: "ten" })
			assert.include(message, "ORACLE_RUNS")
		}),
	)

	it.effect("a check that accepts the planted answer fails its calibration", () =>
		Effect.gen(function* () {
			const message = yield* failing(
				plain({ ...doubling, check: () => Oracle.pass }),
				"calibration: off by one",
			)
			assert.include(message, "accepts the planted wrong answer")
		}),
	)

	it.effect("a corruption that changes nothing is an ineffective calibration", () =>
		Effect.gen(function* () {
			const message = yield* failing(
				plain({
					...doubling,
					calibrations: [{ name: "same", history: "zero", corrupt: (o: number) => o }],
				}),
				"calibration: same",
			)
			assert.include(message, "ineffective calibration")
		}),
	)

	it.effect("a corruption made in place still counts", () =>
		passing(
			plain({
				...basics,
				histories: ints,
				resolve: identity,
				run: (n: number) => Effect.sync(() => [n * 2]),
				model: (n: number) => [n * 2],
				check: (_n: number, observed: Array<number>, expected: Array<number>) =>
					Oracle.differs("double", observed, expected),
				calibrations: [
					{
						name: "pushed",
						history: "zero",
						corrupt: (o: Array<number>) => {
							o.push(1)
							return o
						},
					},
				],
			}),
			"calibration: pushed",
		),
	)

	it.effect("a corruption in place of an observation structuredClone refuses is still judged", () =>
		passing(
			plain({
				...basics,
				histories: ints,
				resolve: identity,
				run: (n: number) => Effect.sync(() => ({ value: n * 2, f: () => 0 })),
				model: (n: number) => n * 2,
				check: (_n: number, observed: { value: number }, expected: number) =>
					Oracle.differs("double", observed.value, expected),
				calibrations: [
					{
						name: "bumped",
						history: "zero",
						corrupt: (o: { value: number; f: () => number }) => {
							o.value += 1
							return o
						},
					},
				],
			}),
			"calibration: bumped",
		),
	)

	it("snapshot copies arrays and plain records, and refuses what it cannot copy faithfully", () => {
		const live = { rows: [{ n: 1 }], f: identity }
		const copy = Option.getOrThrow(Oracle.snapshot(live))
		live.rows[0] = { n: 2 }
		assert.deepStrictEqual(copy, { rows: [{ n: 1 }], f: identity })
		const cyclic: Record<string, unknown> = {}
		cyclic["self"] = cyclic
		const unloaded = {
			value: 0,
			get unused(): number {
				throw new Error("not loaded")
			},
		}
		Arr.forEach([cyclic, new Map(), [new Set([1])], unloaded], (v, i) =>
			assert.isTrue(Option.isNone(Oracle.snapshot(v)), `refused[${i}]`),
		)
	})

	it.effect("a calibration label names the check that must reject", () =>
		Effect.gen(function* () {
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
		}),
	)
})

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

	it.effect("a state only a constructed edge reaches does not satisfy the generated claim", () =>
		Effect.gen(function* () {
			const message = yield* failing(plain(big()), "generated: seed 1")
			assert.include(message, "seed 1")
			assert.include(message, "too few of big")
			assert.include(message, "big: 0 of 1")
			assert.include(message, "small: 50 of 1")
			const random = yield* failing(plain(big()), "generated: random seed", { ORACLE_SEED: "5" })
			assert.include(random, "seed 5")
		}),
	)

	it.effect("constructedOnly moves the state to the constructed edges, which must reach it", () =>
		Effect.gen(function* () {
			const opted = plain(big({ constructedOnly: ["big"] }))
			yield* passing(opted, "generated: seed 1")
			yield* passing(opted, "constructed: reaches its constructed-only states")
			const unreached = plain(
				big({ constructedOnly: ["big"], constructed: doubling.histories.constructed }),
			)
			const message = yield* failing(unreached, "constructed: reaches its constructed-only states")
			assert.include(message, "no passing constructed edge reached big")
		}),
	)

	it.effect("minimum asks for that many passing histories per state", () =>
		Effect.gen(function* () {
			const message = yield* failing(
				plain(big({ constructedOnly: ["big"], minimum: { small: 1000 } })),
				"generated: seed 1",
			)
			assert.include(message, "small: 50 of 1000")
		}),
	)

	it("states without reached is a type error and a definition failure", () => {
		const unpaired = {
			...doubling,
			histories: { ...doubling.histories, states: ["big"] },
		}
		// @ts-expect-error states needs reached
		const law: Oracle.Law<number, number, number, number> = unpaired
		assert.include(Arr.join(Oracle.problems(law), "\n"), "histories.states needs reached")
	})

	it.effect("a bad work ratio fails the law definition", () =>
		Effect.gen(function* () {
			const message = yield* failing(plain({ ...doubling, work: { ratio: 0.5 } }), "law definition")
			assert.include(message, "work.ratio must be finite and at least 1")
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
	const hourLater = Oracle.law({
		...doubling,
		model: () => 3_600_000,
		run: () => Effect.andThen(TestClock.adjust("1 hour"), Clock.currentTimeMillis),
		calibrations: [{ name: "a minute more", history: "zero", corrupt: (o: number) => o + 60_000 }],
	})

	it.effect("every evaluation starts on a fresh clock", () =>
		Effect.gen(function* () {
			yield* passing(plain(hourLater), "generated: seed 1")
			yield* passing(
				Oracle.cases(hourLater, (d) => Oracle.layered(d, Layer.empty), NO_CORPUS),
				"generated: seed 1",
			)
			// Control: on the test's own clock, time carries from one history into the next.
			const carried = yield* failing(
				Oracle.cases(hourLater, (d) => (h: number) => Oracle.evaluate(d, h), NO_CORPUS),
				"generated: seed 1",
			)
			assert.match(carried, /double is \d+, the law owes 3600000/)
		}),
	)

	it.effect("testIn's fingerprint fails a history that leaves the shared services changed", () =>
		Effect.gen(function* () {
			const writes = yield* Ref.make(0)
			const leaky = Oracle.law({
				...doubling,
				run: (n: number) =>
					Effect.as(
						Ref.update(writes, (k) => k + 1),
						n * 2,
					),
			})
			const message = yield* failing(
				Oracle.cases(leaky, (d) => Oracle.shared(d, Ref.get(writes)), NO_CORPUS),
				"generated: seed 1",
			)
			assert.include(message, "fingerprint drift")
			yield* passing(
				Oracle.cases(doubling, (d) => Oracle.shared(d, Ref.get(writes)), NO_CORPUS),
				"generated: seed 1",
			)
		}),
	)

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

	it.effect("a history JSON would change gets no corpus entry, and the replay selector is literal", () =>
		Effect.gen(function* () {
			const nan = Oracle.law({
				...doubling,
				id: "meta (it's NaN)",
				histories: { ...ints, arbitrary: Gen.pick([Number.NaN]) },
				run: (n: number) =>
					Effect.sync(() => {
						if (Number.isNaN(n)) throw new Error("NaN in")
						return n * 2
					}),
			})
			const message = yield* failing(plain(nan), "generated: seed 1")
			assert.include(message, "No corpus entry")
			assert.notInclude(message, "Keep it")
			const quoted = Option.getOrThrow(
				Option.fromNullishOr(/-t ('(?:[^']|'\\'')*')/.exec(message)?.[1]),
			)
			const pattern = Str.replaceAll("'\\''", "'")(Str.slice(1, -1)(quoted))
			assert.isTrue(new RegExp(pattern).test("Oracle > meta (it's NaN) generated: seed 1"))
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
		}),
	)

	it.effect("a malformed corpus fails instead of being skipped", () =>
		Effect.gen(function* () {
			const path = join(scratch, "bad.oracle-regressions.json")
			writeFileSync(path, "{ not json")
			const message = yield* failing(plain(doubling, { regressions: path }), "regressions")
			assert.include(message, "is not a corpus")
		}),
	)
})

describe("Oracle mutants", () => {
	/** Wrong only past 50: the generated histories (0 to 100) reach it. */
	const overFifty = { name: "over fifty", run: (n: number) => Effect.sync(() => n * 2 + (n > 50 ? 1 : 0)) }
	/** Wrong only past 1000: only the constructed "huge" edge reaches it. */
	const huge = { name: "huge only", run: (n: number) => Effect.sync(() => n * 2 + (n > 1000 ? 1 : 0)) }
	const withHuge = (mutants: ReadonlyArray<Oracle.Mutant<number, number>>) =>
		plain({
			...doubling,
			histories: { ...ints, constructed: [...ints.constructed, { name: "huge", history: 5000 }] },
			mutants,
		})

	it.effect("a mutant the generated histories reach is caught, including by a defect", () =>
		Effect.gen(function* () {
			yield* passing(plain({ ...doubling, mutants: [overFifty] }), "mutant: over fifty")
			const dies = {
				name: "dies",
				run: (n: number) => (n > 90 ? Effect.die("no") : Effect.succeed(n * 2)),
			}
			yield* passing(plain({ ...doubling, mutants: [dies] }), "mutant: dies")
		}),
	)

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

	it.effect("caughtBy constructed accepts an edge, and must not hide a generated catch", () =>
		Effect.gen(function* () {
			yield* passing(withHuge([{ ...huge, caughtBy: "constructed" }]), "mutant: huge only")
			yield* passing(withHuge([{ ...huge, caughtBy: "either" }]), "mutant: huge only")
			const drop = yield* failing(
				withHuge([{ ...overFifty, caughtBy: "constructed" }]),
				"mutant: over fifty",
			)
			assert.include(drop, 'drop caughtBy "constructed"')
			const missed = yield* failing(
				plain({ ...doubling, mutants: [{ ...huge, caughtBy: "constructed" }] }),
				"mutant: huge only",
			)
			assert.include(missed, 'mutant "huge only" survived 1 constructed histories')
		}),
	)

	it.effect("mutant tests run with a fresh layer per evaluation, and stand down under a mutation run", () =>
		Effect.gen(function* () {
			class Calls extends Context.Service<Calls, Ref.Ref<number>>()("meta/Calls") {}
			const counted = (n: number) =>
				Effect.flatMap(Calls, (calls) =>
					Effect.map(
						Ref.getAndUpdate(calls, (k) => k + 1),
						(prior) => ({ double: n * 2, prior }),
					),
				)
			const law = Oracle.law({
				...basics,
				histories: ints,
				resolve: identity,
				model: (n: number) => ({ double: n * 2, prior: 0 }),
				run: counted,
				check: (
					_n: number,
					observed: { double: number; prior: number },
					expected: { double: number; prior: number },
				) => Oracle.differs("double", observed, expected),
				calibrations: [
					{
						name: "reused",
						history: "zero",
						corrupt: (o: { double: number; prior: number }) => ({ ...o, prior: 1 }),
					},
				],
				// The real code again: on a shared layer `prior` would grow and "catch" it.
				mutants: [{ name: "equivalent", run: counted }],
			})
			const calls = Layer.effect(Calls, Ref.make(0))
			const all = Oracle.cases(law, (d) => Oracle.layered(d, calls), NO_CORPUS)
			const message = yield* failing(all, "mutant: equivalent")
			assert.include(message, "survived 50 generated histories")
			// Control: on one shared layer the count carries, so the same code is "caught".
			const sharedCases = Oracle.cases(law, (d) => Oracle.shared(d), NO_CORPUS)
			yield* Effect.provide(passing(sharedCases, "mutant: equivalent"), calls)
			const survivor = withHuge([huge])
			yield* Effect.acquireUseRelease(
				Effect.sync(() => {
					globalThis.__stryker__ = {}
				}),
				() => passing(survivor, "mutant: huge only"),
				() =>
					Effect.sync(() => {
						globalThis.__stryker__ = undefined
					}),
			)
		}),
	)

	it("two mutants with one name fail the law definition", () => {
		assert.include(
			Arr.join(Oracle.problems({ ...doubling, mutants: [overFifty, overFifty] }), "\n"),
			"two mutants",
		)
	})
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
	const asDryRun = withStryker(undefined)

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

	it.effect("a key with a tab or newline records as one two-field line and reads back", () =>
		Effect.gen(function* () {
			const file = join(scratch, "work-keys.tsv")
			writeFileSync(file, "")
			const values = { MAPLE_ORACLE_WORK_FILE: file }
			const name = "a\tb\nc"
			const all = plain(
				Oracle.law({
					...working,
					histories: { ...ints, runs: 3, constructed: [{ name, history: 0 }] },
					calibrations: [{ name: "off by one", history: name, corrupt: (o: number) => o + 1 }],
				}),
			)
			// The dry run reads `currentTestId` three times per site, a mutant run once.
			sites = 15
			yield* asDryRun(passing(all, `constructed: ${name}`, values))
			assert.strictEqual(readFileSync(file, "utf8"), "meta-work > constructed: a%09b%0Ac\t5\n")
			sites = 5
			yield* underMutant(passing(all, `constructed: ${name}`, values))
		}),
	)
})

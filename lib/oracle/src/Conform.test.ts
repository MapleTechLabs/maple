import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Ref } from "effect"
import { Conform, type Oracle } from "./index"

// A counter that holds at most two; the real system is a Ref driven by the same actions.
const counter: Oracle.Model<number> = {
	initial: 0,
	*next(n) {
		if (n < 2) yield ["take", n + 1]
		if (n > 0) yield ["release", n - 1]
	},
}

const driver = (
	broken: (n: number, action: string) => number = (n, action) => (action === "take" ? n + 1 : n - 1),
) => ({
	setup: Ref.make(0),
	apply: (ref: Ref.Ref<number>, action: string) => Ref.update(ref, (n) => broken(n, action)),
	abstract: (ref: Ref.Ref<number>) => Effect.map(Ref.get(ref), (held) => ({ held })),
})

const abstraction = (held: number) => ({ held })

interface Cyclic {
	self?: unknown
}

const actionsOf = (selected: ReadonlyArray<ReadonlyArray<Conform.Step<number>>>) =>
	Arr.map(selected, (path) =>
		Arr.join(
			Arr.map(path, (step) => step.action),
			" ",
		),
	)

describe("Conform.paths", () => {
	it.effect("enumerates every path of the given depth", () =>
		Effect.gen(function* () {
			const selected = yield* Conform.paths(counter, { abstraction, depth: 3 })
			expect(actionsOf(selected)).toEqual(["take take release", "take release take"])
		}),
	)

	it.effect("ends a path where the model has no successor", () =>
		Effect.gen(function* () {
			const finite: Oracle.Model<number> = { initial: 0, next: (n) => (n < 1 ? [["step", n + 1]] : []) }
			expect(actionsOf(yield* Conform.paths(finite, { abstraction, depth: 4 }))).toEqual(["step"])
		}),
	)

	it.effect("replays the same random walks from the same seed", () =>
		Effect.gen(function* () {
			const options = { abstraction, walks: { count: 5, length: 6, seed: 7 } }
			const first = actionsOf(yield* Conform.paths(counter, options))
			expect(first.length).toBeGreaterThan(1)
			expect(actionsOf(yield* Conform.paths(counter, options))).toEqual(first)
		}),
	)

	it.effect("rejects an explicit sequence that is not a path of the model", () =>
		Effect.gen(function* () {
			const failure = yield* Effect.flip(Conform.paths(counter, { abstraction, paths: [["release"]] }))
			expect(failure.message).toBe("release is not a successor after []")
		}),
	)

	it.effect("stops pulling successors once a level exceeds maxPaths", () =>
		Effect.gen(function* () {
			let pulled = 0
			const wide: Oracle.Model<number> = {
				initial: 0,
				*next(n) {
					if (n > 0) return
					for (let i = 1; i <= 100_000; i++) {
						pulled++
						yield [`a${i}`, i]
					}
				},
			}
			const failure = yield* Effect.flip(Conform.paths(wide, { abstraction, depth: 1, maxPaths: 1 }))
			expect(failure.message).toBe("Exceeded 1 paths")
			expect(pulled).toBe(2)
			const none = yield* Effect.flip(Conform.paths(counter, { abstraction, depth: 0, maxPaths: 0 }))
			expect(none.message).toBe("Exceeded 0 paths")
		}),
	)

	it.effect("expands a deep path without growing the stack", () =>
		Effect.gen(function* () {
			const chain: Oracle.Model<number> = { initial: 0, next: (n) => [["step", n + 1]] }
			const selected = yield* Conform.paths(chain, { abstraction, depth: 50_000, maxPaths: 1 })
			expect(selected[0]?.length).toBe(50_000)
		}),
	)

	it.effect("rejects one action name leading to two different states", () =>
		Effect.gen(function* () {
			const ambiguous: Oracle.Model<string> = {
				initial: "start",
				next: (s) =>
					s === "start"
						? [
								["choose", "left"],
								["choose", "right"],
							]
						: s === "right"
							? [["finish", "end"]]
							: [],
			}
			const options = { abstraction: (s: string) => s }
			const bfs = yield* Effect.flip(Conform.paths(ambiguous, { ...options, depth: 1 }))
			expect(bfs.message).toContain("choose leads to two different states after []")
			expect(bfs.path).toEqual(["choose"])
			const explicit = yield* Effect.flip(
				Conform.paths(ambiguous, { ...options, paths: [["choose", "finish"]] }),
			)
			expect(explicit.message).toContain("choose leads to two different states")
			// The same action to an equal state is one transition, not an ambiguity.
			const twice: Oracle.Model<number> = {
				initial: 0,
				next: (n) =>
					n === 0
						? [
								["go", 1],
								["go", 1],
							]
						: [],
			}
			expect(actionsOf(yield* Conform.paths(twice, { abstraction, depth: 2 }))).toEqual(["go"])
		}),
	)
})

describe("Conform.check", () => {
	it.effect("passes when the system follows the model on every path", () =>
		Effect.gen(function* () {
			const report = yield* Conform.check(counter, driver(), {
				abstraction,
				depth: 4,
				walks: { count: 3, length: 8, seed: 1 },
			})
			expect(report.paths).toBeGreaterThan(3)
		}),
	)

	it.effect("fails with the trace and the first differing field when the system diverges", () =>
		Effect.gen(function* () {
			// Broken: a release from two drops to zero.
			const broken = driver((n, action) => (action === "take" ? n + 1 : n === 2 ? 0 : n - 1))
			const error = yield* Effect.flip(Conform.check(counter, broken, { abstraction, depth: 3 }))
			expect(error.actions).toEqual(["take", "take", "release"])
			expect(error.message).toContain("at .held the system has 0, the model 1")
		}),
	)

	it.effect("names the path when the driver itself fails", () =>
		Effect.gen(function* () {
			const failing = {
				...driver(),
				apply: (_: Ref.Ref<number>, action: string) =>
					action === "release" ? Effect.fail("stuck") : Effect.void,
			}
			const error = yield* Effect.flip(
				Conform.check(
					counter,
					{ ...failing, abstract: () => Effect.succeed({ held: 0 }) },
					{ abstraction: () => ({ held: 0 }), paths: [["take", "release"]] },
				),
			)
			expect(error.actions).toEqual(["take", "release"])
			expect(error.message).toContain("The driver failed")
		}),
	)

	it.effect("keeps the trace when the driver's error cannot be formatted", () =>
		Effect.gen(function* () {
			const cyclic: Cyclic = {}
			cyclic.self = cyclic
			const error = yield* Effect.flip(
				Conform.check(
					counter,
					{
						setup: Effect.void,
						apply: () => Effect.fail(cyclic),
						abstract: () => Effect.succeed({ held: 0 }),
					},
					{ abstraction: () => ({ held: 0 }), paths: [["take"]] },
				),
			)
			expect(error.actions).toEqual(["take"])
			expect(error.path).toEqual(["take"])
			expect(error.message).toContain("The driver failed after [take] of [take]")
		}),
	)

	it.effect("observes the system after apply has run", () =>
		Effect.gen(function* () {
			// `abstract` reads the context when called, so an eager call would see the old count.
			const eager = {
				setup: Effect.sync(() => ({ held: 0 })),
				apply: (ctx: { held: number }, action: string) =>
					Effect.sync(() => {
						ctx.held += action === "take" ? 1 : -1
					}),
				abstract: (ctx: { held: number }) => Effect.succeed({ held: ctx.held }),
			}
			const report = yield* Conform.check(counter, eager, { abstraction, depth: 3 })
			expect(report.steps).toBe(6)
		}),
	)
})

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
})

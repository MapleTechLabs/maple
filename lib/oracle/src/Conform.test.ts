import { describe, expect, it } from "@effect/vitest"
import { Effect, Ref } from "effect"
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
})

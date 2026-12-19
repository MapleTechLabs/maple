import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Order, type Schema } from "effect"
import { Oracle } from "./index"

describe("Oracle.explore", () => {
	it("rejects cyclic data within a state", () => {
		{
			const cycle: Schema.Json[] = []
			cycle.push(cycle)
			expect(() => Oracle.explore({ initial: cycle, next: () => [] }, { Safe: () => true })).toThrow(
				/cyclic/i,
			)
		}
		{
			// never passes an empty set of checks or a truncated search
			const model: Oracle.Model<number> = { initial: 0, maxStates: 2, next: (n) => [["step", n + 1]] }
			expect(() => Oracle.explore(model, {})).toThrow("at least one invariant")
			expect(() => Oracle.explore(model, { Safe: () => true })).toThrow("exceeded 2 states")
		}
		{
			// rejects state that could silently change or collapse during exploration
			const check = { Safe: () => true }
			expect(() => Oracle.explore({ initial: NaN, next: () => [] }, check)).toThrow(TypeError)
			expect(() =>
				Oracle.explore(
					{
						initial: {
							get n() {
								return 1
							},
						},
						next: () => [],
					},
					check,
				),
			).toThrow(TypeError)
			const model: Oracle.Model<{ xs: number[] }> = {
				initial: { xs: [] },
				next: (s) => {
					s.xs.push(1)
					return []
				},
			}
			expect(() => Oracle.explore(model, check)).toThrow(TypeError)
		}
	})

	describe("terminal", () => {
		const counter = (drop: boolean): Oracle.Model<number> => ({
			initial: 0,
			terminal: (n) => n === 3,
			*next(n) {
				if (n < 3 && !(drop && n === 1)) yield ["step", n + 1]
			},
		})

		it("reports a dropped transition that allowDeadlock would hide", () => {
			expect(Oracle.explore(counter(true), { Safe: () => true })).toEqual({
				_tag: "Deadlock",
				trace: [
					{ action: "Init", state: 0 },
					{ action: "step", state: 1 },
				],
			})
			expect(
				Oracle.explore({ ...counter(true), allowDeadlock: true }, { Safe: () => true }),
			).toMatchObject({
				_tag: "Passed",
			})
		})
	})

	describe("symmetry", () => {
		// Two interchangeable workers, each idle (0) or done (1).
		const workers: Oracle.Model<readonly number[]> = {
			initial: [0, 0],
			terminal: (s) => s[0] === 1 && s[1] === 1,
			*next(s) {
				for (const [i, w] of s.entries()) {
					if (w === 0) yield [`Finish(w${i + 1})`, Arr.map(s, (x, j) => (j === i ? 1 : x))]
				}
			},
		}
		const sorted = (s: readonly number[]) => Arr.sort(s, Order.Number)

		it("still finds a violation, with a trace of real transitions", () => {
			const result = Oracle.explore(
				{ ...workers, symmetry: sorted },
				{ NotBothDone: (s) => !(s[0] === 1 && s[1] === 1) },
			)
			expect(result).toEqual({
				_tag: "Violated",
				invariant: "NotBothDone",
				trace: [
					{ action: "Init", state: [0, 0] },
					{ action: "Finish(w1)", state: [1, 0] },
					{ action: "Finish(w2)", state: [1, 1] },
				],
			})
		})
	})

	describe("symmetry with eventually", () => {
		// 0 and 1 share a representative, so a reduced lasso would print the swap as a self-loop.
		const swap: Oracle.Model<number> = {
			initial: 0,
			*next(n) {
				yield ["swap", 1 - n]
			},
		}

		it("is rejected, since a reduced cycle may not close on a concrete state", () => {
			expect(() =>
				Oracle.explore({ ...swap, symmetry: () => 0 }, {}, { eventually: { Two: (n) => n === 2 } }),
			).toThrow(/cannot be combined with `symmetry`/)
			expect(Oracle.explore(swap, {}, { eventually: { Two: (n) => n === 2 } })).toMatchObject({
				_tag: "Liveness",
				cycle: [
					{ action: "swap", state: 1 },
					{ action: "swap", state: 0 },
				],
			})
		})
	})

	describe("action invariants", () => {
		const model = (jump: boolean): Oracle.Model<number> => ({
			initial: 0,
			terminal: (n) => n >= 3,
			*next(n) {
				if (n < 3) yield ["step", n + 1]
				if (jump && n === 1) yield ["jump", 3]
			},
		})
		const checks = {
			actionInvariants: { ByOne: (from: number, _a: string, to: number) => to === from + 1 },
		}

		it("returns the shortest trace ending in the offending transition", () => {
			expect(Oracle.explore(model(true), {}, checks)).toEqual({
				_tag: "ActionViolated",
				invariant: "ByOne",
				trace: [
					{ action: "Init", state: 0 },
					{ action: "step", state: 1 },
					{ action: "jump", state: 3 },
				],
			})
		})
	})

	describe("eventually", () => {
		it("fails at a terminal state that misses the goal, with the shortest trace", () => {
			const model: Oracle.Model<number> = {
				initial: 0,
				terminal: (n) => n >= 2,
				*next(n) {
					if (n === 0) yield ["slow", 1]
					if (n === 0) yield ["stop", 9]
					if (n === 1) yield ["finish", 2]
				},
			}
			expect(Oracle.explore(model, {}, { eventually: { Two: (n) => n === 2 } })).toEqual({
				_tag: "Liveness",
				goal: "Two",
				trace: [
					{ action: "Init", state: 0 },
					{ action: "stop", state: 9 },
				],
				cycle: [],
			})
		})
	})
})

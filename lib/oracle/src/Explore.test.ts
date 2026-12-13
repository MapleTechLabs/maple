import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Order, type Schema } from "effect"
import { Oracle } from "./index"

describe("Oracle.explore", () => {
	it("checks the initial state before expanding it", () => {
		const result = Oracle.explore({ initial: 0, next: () => [] }, { Positive: (n) => n > 0 })
		expect(result).toEqual({
			_tag: "Violated",
			invariant: "Positive",
			trace: [{ action: "Init", state: 0 }],
		})
	})

	it("checks and indexes the same initial state even when it comes from a getter", () => {
		let reads = 0
		const model: Oracle.Model<number> = {
			get initial() {
				return reads++
			},
			next: () => [["advance", 1]],
		}
		expect(Oracle.explore(model, { Zero: (n) => n === 0 })).toMatchObject({
			_tag: "Violated",
			invariant: "Zero",
		})
		expect(reads).toBe(1)
	})

	it("uses actual array entries even when the array overrides map", () => {
		class Misleading extends Array<number> {
			override map<U>(): U[] {
				return []
			}
		}
		const model: Oracle.Model<readonly number[]> = {
			initial: Misleading.of(0),
			next: () => [["advance", Misleading.of(1)]],
		}
		expect(Oracle.explore(model, { Zero: (xs) => xs[0] === 0 })).toMatchObject({
			_tag: "Violated",
			invariant: "Zero",
		})
	})

	it("indexes shared children once and merges equivalent copies", () => {
		let visits = 0
		const leaf = new Proxy(
			{ n: 1 },
			{
				ownKeys(target) {
					if (++visits > 10) throw new Error("repeated traversal of shared leaf")
					return Reflect.ownKeys(target)
				},
			},
		)
		const nest = (leaf: Schema.Json): Schema.Json => {
			let tree = leaf
			for (let i = 0; i < 32; i++) tree = { a: tree, b: tree }
			return tree
		}
		const model: Oracle.Model<Schema.Json> = {
			initial: [nest(leaf), nest(leaf)],
			maxStates: 1,
			next: () => [["copy", [nest({ n: 1 }), nest({ n: 1 })]]],
		}
		expect(Oracle.explore(model, { Safe: () => true })).toEqual({
			_tag: "Passed",
			states: 1,
			transitions: 1,
		})
	})

	it("rejects cyclic data within a state", () => {
		const cycle: Schema.Json[] = []
		cycle.push(cycle)
		expect(() => Oracle.explore({ initial: cycle, next: () => [] }, { Safe: () => true })).toThrow(
			/cyclic/i,
		)
	})

	it("returns the shortest route to a violation even when a longer branch comes first", () => {
		const model: Oracle.Model<number> = {
			initial: 0,
			*next(n) {
				if (n < 3) yield ["step", n + 1]
				if (n === 0) yield ["jump", 3]
			},
		}
		expect(Oracle.explore(model, { Nonnegative: (n) => n >= 0, Small: (n) => n < 3 })).toEqual({
			_tag: "Violated",
			invariant: "Small",
			trace: [
				{ action: "Init", state: 0 },
				{ action: "jump", state: 3 },
			],
		})
	})

	it("merges structurally equal states across paths and cycles, even with reordered keys", () => {
		const model: Oracle.Model<{ a: number; b: readonly string[] }> = {
			initial: { a: 0, b: [] },
			maxStates: 2,
			*next(s) {
				yield ["stay", s]
				yield ["forward", { a: 1, b: ["x"] }]
				yield ["back", { b: [], a: 0 }]
			},
		}
		expect(Oracle.explore(model, { Bound: (s) => s.a < 2 })).toEqual({
			_tag: "Passed",
			states: 2,
			transitions: 6,
		})
	})

	it("keeps delimiter-shaped data and signed zeros distinct", () => {
		const model: Oracle.Model<readonly (string | number)[]> = {
			initial: ["a,s1:b"],
			allowDeadlock: true,
			*next(s) {
				if (s.length === 1) {
					yield ["split", ["a", "b"]]
					yield ["zero", [0]]
					yield ["negative", [-0]]
				}
			},
		}
		expect(Oracle.explore(model, { Nonempty: (s) => s.length > 0 })).toMatchObject({
			_tag: "Passed",
			states: 4,
		})
	})

	it("reports a dead end unless terminal states are allowed", () => {
		const model = { initial: false, next: () => [] }
		const checks = { Safe: () => true }
		expect(Oracle.explore(model, checks)).toEqual({
			_tag: "Deadlock",
			trace: [{ action: "Init", state: false }],
		})
		expect(Oracle.explore({ ...model, allowDeadlock: true }, checks)).toEqual({
			_tag: "Passed",
			states: 1,
			transitions: 0,
		})
	})

	it("never passes an empty set of checks or a truncated search", () => {
		const model: Oracle.Model<number> = { initial: 0, maxStates: 2, next: (n) => [["step", n + 1]] }
		expect(() => Oracle.explore(model, {})).toThrow("at least one invariant")
		expect(() => Oracle.explore(model, { Safe: () => true })).toThrow("exceeded 2 states")
	})

	it("rejects state that could silently change or collapse during exploration", () => {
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
	})

	describe("terminal", () => {
		const counter = (drop: boolean): Oracle.Model<number> => ({
			initial: 0,
			terminal: (n) => n === 3,
			*next(n) {
				if (n < 3 && !(drop && n === 1)) yield ["step", n + 1]
			},
		})

		it("passes when only declared terminal states are dead ends", () => {
			expect(Oracle.explore(counter(false), { Safe: () => true })).toEqual({
				_tag: "Passed",
				states: 4,
				transitions: 3,
			})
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

		it("explores one representative per orbit", () => {
			expect(Oracle.explore(workers, { Safe: () => true })).toMatchObject({ _tag: "Passed", states: 4 })
			expect(Oracle.explore({ ...workers, symmetry: sorted }, { Safe: () => true })).toMatchObject({
				_tag: "Passed",
				states: 3,
			})
		})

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

		it("passes when every transition keeps the relation", () => {
			expect(Oracle.explore(model(false), {}, checks)).toEqual({
				_tag: "Passed",
				states: 4,
				transitions: 3,
			})
		})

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

		it("checks a transition back to a visited state", () => {
			const ring: Oracle.Model<number> = {
				initial: 0,
				next: (n) => [n < 2 ? ["step", n + 1] : ["reset", 0]],
			}
			expect(Oracle.explore(ring, {}, checks)).toEqual({
				_tag: "ActionViolated",
				invariant: "ByOne",
				trace: [
					{ action: "Init", state: 0 },
					{ action: "step", state: 1 },
					{ action: "step", state: 2 },
					{ action: "reset", state: 0 },
				],
			})
		})
	})

	it("counts every self-loop of a safety-only search within a one-state limit", () => {
		const model: Oracle.Model<number> = {
			initial: 0,
			maxStates: 1,
			next: () => Arr.makeBy(10_000, (i): readonly [string, number] => [`stay${i}`, 0]),
		}
		expect(Oracle.explore(model, { Zero: (n) => n === 0 })).toEqual({
			_tag: "Passed",
			states: 1,
			transitions: 10_000,
		})
	})

	describe("eventually", () => {
		type Phase = "wait" | "ready" | "done"
		// "wait" spins on itself and may go to "done"; with `toggle`, "go" is enabled only in "ready".
		const loop = (toggle: boolean): Oracle.Model<Phase> => ({
			initial: "wait",
			terminal: (s) => s === "done",
			*next(s) {
				if (s === "done") return
				if (toggle) {
					yield ["flip", s === "wait" ? "ready" : "wait"]
					if (s === "ready") yield ["go", "done"]
					return
				}
				yield ["spin", "wait"]
				yield ["go", "done"]
			},
		})
		const done = { eventually: { Done: (s: Phase) => s === "done" } }

		it("passes when weak fairness forces a continuously enabled action", () => {
			expect(Oracle.explore(loop(false), {}, done)).toEqual({
				_tag: "Passed",
				states: 2,
				transitions: 2,
			})
		})

		it("returns a lasso when the action that makes progress is not fair", () => {
			expect(Oracle.explore(loop(false), {}, { ...done, fair: (a) => a !== "go" })).toEqual({
				_tag: "Liveness",
				goal: "Done",
				trace: [{ action: "Init", state: "wait" }],
				cycle: [{ action: "spin", state: "wait" }],
			})
		})

		it("is weak fairness: an action enabled only now and then may be ignored forever", () => {
			expect(Oracle.explore(loop(true), {}, done)).toEqual({
				_tag: "Liveness",
				goal: "Done",
				trace: [{ action: "Init", state: "wait" }],
				cycle: [
					{ action: "flip", state: "ready" },
					{ action: "flip", state: "wait" },
				],
			})
		})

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

		it("takes the shortest route into a fair cycle and meets every obligation in it", () => {
			// "b" is enabled in 2 and 3, so the cycle takes it; "a" is not, so the cycle visits 3.
			const model: Oracle.Model<number> = {
				initial: 0,
				*next(n) {
					if (n < 2) yield ["walk", n + 1]
					if (n === 0) yield ["skip", 2]
					if (n === 2) yield ["a", 3]
					if (n >= 2) yield ["b", 2]
				},
			}
			const result = Oracle.explore(model, {}, { eventually: { Never: () => false } })
			expect(result).toEqual({
				_tag: "Liveness",
				goal: "Never",
				trace: [
					{ action: "Init", state: 0 },
					{ action: "skip", state: 2 },
				],
				cycle: [
					{ action: "a", state: 3 },
					{ action: "b", state: 2 },
				],
			})
		})

		it("closes a fair cycle around a large sparse ring with one local action per state", () => {
			// "exit" is enabled everywhere but stays inside only from the last state, so the cycle
			// walks the whole ring; each "local<i>" is enabled in one state and needs no visit.
			const size = 2000
			const model: Oracle.Model<number | "done"> = {
				initial: 0,
				terminal: (s) => s === "done",
				*next(s) {
					if (s === "done") return
					yield ["step", (s + 1) % size]
					yield ["exit", s === size - 1 ? 0 : "done"]
					yield [`local${s}`, s]
				},
			}
			const result = Oracle.explore(model, {}, { eventually: { Done: (s) => s === "done" } })
			expect(result).toMatchObject({
				_tag: "Liveness",
				goal: "Done",
				trace: [{ action: "Init", state: 0 }],
			})
			if (result._tag !== "Liveness") return
			expect(result.cycle).toHaveLength(size)
			expect(result.cycle.at(-1)).toEqual({ action: "exit", state: 0 })
			expect(Arr.every(result.cycle.slice(0, -1), (step) => step.action === "step")).toBe(true)
		})
	})
})

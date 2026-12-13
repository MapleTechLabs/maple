import { describe, expect, it } from "@effect/vitest"
import type { Schema } from "effect"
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
})

import { describe, expect, it } from "vitest"
import { Array as Arr } from "effect"
import {
	frameModule,
	matchedValue,
	OUTSIDE_NAME,
	type ProfileInput,
	profileTree,
	scopedStacks,
	topFunctions,
} from "./profile-tree"

const stack = (frames: ReadonlyArray<string>, value: number) => ({
	frames,
	files: Arr.map(frames, () => "/app/server.js"),
	// A function starts on one line, wherever it is on the stack.
	lines: Arr.map(frames, (name) => name.length),
	value,
})

/** Two `(anonymous)` callbacks in one file, reached from different callers. */
const closures: ProfileInput = {
	stacks: [
		{
			frames: ["parse", "(anonymous)"],
			files: ["/app/server.js", "/app/server.js"],
			lines: [5, 20],
			value: 30,
		},
		{
			frames: ["render", "(anonymous)"],
			files: ["/app/server.js", "/app/server.js"],
			lines: [6, 80],
			value: 70,
		},
	],
	totalValue: 100,
}

const input: ProfileInput = {
	stacks: [
		stack(["main", "handle", "parse"], 60),
		stack(["main", "handle", "render"], 30),
		stack(["main", "handle"], 5),
		stack(["main", "gc"], 5),
	],
	totalValue: 100,
}

describe("topFunctions", () => {
	it("ranks functions by their own value and counts a recursive function's stack once", () => {
		const rows = topFunctions(
			{
				stacks: [stack(["main", "walk", "walk", "walk"], 10), stack(["main", "walk", "leaf"], 4)],
				totalValue: 14,
			},
			10,
		)
		expect(Arr.map(rows, (row) => [row.name, row.self, row.total])).toEqual([
			["walk", 10, 14],
			["leaf", 4, 4],
			["main", 0, 14],
		])
	})
})

describe("same-named functions in one file", () => {
	it("stay two functions in the top functions, each with its own line", () => {
		const rows = Arr.filter(topFunctions(closures, 10), (row) => row.name === "(anonymous)")
		expect(Arr.map(rows, (row) => [row.line, row.self])).toEqual([
			[80, 70],
			[20, 30],
		])
	})
})

describe("matchedValue", () => {
	it("sums the subtrees of matching frames without counting a nested match twice", () => {
		expect(matchedValue(profileTree(input), "HANDLE")).toBe(95)
		expect(matchedValue(profileTree(input), "")).toBe(0)
	})
})

describe("frameModule", () => {
	it("derives module names from frame paths", () => {
		for (const [file, module] of [
			["/app/node_modules/effect/dist/Fiber.js", "effect"],
			["/app/node_modules/.bun/x/node_modules/@effect/platform/dist/a.js", "@effect/platform"],
			["node:internal/timers", "(runtime)"],
			["/app/src/server.ts", "app"],
			["", "(native)"],
		] as const) {
			expect.soft(frameModule(file), String(file)).toBe(module)
		}
	})
})

describe("scopedStacks", () => {
	const mixed: ProfileInput = {
		stacks: [
			{
				frames: ["runLoop", "handle", "stringify"],
				files: ["/app/node_modules/effect/dist/internal/effect.js", "/app/src/server.ts", ""],
				lines: [464, 12, 0],
				value: 30,
			},
			{
				frames: ["runLoop", "handle", "parse"],
				files: [
					"/app/node_modules/effect/dist/internal/effect.js",
					"/app/src/server.ts",
					"/app/node_modules/qs/index.js",
				],
				lines: [464, 12, 40],
				value: 20,
			},
			{ frames: ["(program)"], files: [""], lines: [0], value: 50 },
		],
		totalValue: 100,
	}

	it("keeps only the service's own frames, so library time counts as the own caller's", () => {
		const own = scopedStacks(mixed, "app")
		expect.soft(Arr.map(own.stacks, (each) => [each.frames, each.value])).toEqual([
			[["handle"], 50],
			[[OUTSIDE_NAME], 50],
		])
		expect.soft(Arr.map(topFunctions(own, 5), (row) => [row.name, row.self])).toEqual([
			["handle", 50],
			[OUTSIDE_NAME, 50],
		])

		// leaves the total and the unscoped stacks as they were
		expect.soft(scopedStacks(mixed, "app").totalValue).toBe(100)
		expect.soft(scopedStacks(mixed, "all")).toBe(mixed)
	})
})

import { Array as Arr, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
	SymbolicatedStack,
	decodeDebugIds,
	isInAppPath,
	parseJsStack,
	urlMatchesMinifiedPath,
} from "./js-stack"

const V8 = `TypeError: Cannot read properties of undefined (reading 'id')
    at handleClick (https://app.example.com/assets/index-Bx81.js:1:2345)
    at https://app.example.com/assets/vendor.js?v=3:12:40
    at async loadUser (https://app.example.com/assets/index-Bx81.js:2:10)
    at new Store (webpack-internal:///./src/store.ts:7:3)
    at eval (eval at compile (https://app.example.com/assets/index-Bx81.js:3:15), <anonymous>:1:1)
    at Array.map (<anonymous>)
    at fiber (#12)
    at myEffectSpan`

it("parseJsStack", () => {
	{
		// parses V8 frames top first and keeps the header out of the frames
		const parsed = parseJsStack(V8)
		expect.soft(parsed.message).toBe("TypeError: Cannot read properties of undefined (reading 'id')")
		expect
			.soft(Arr.map(parsed.frames, (frame) => [frame.function, frame.url, frame.line, frame.column]))
			.toEqual([
				["handleClick", "https://app.example.com/assets/index-Bx81.js", 1, 2345],
				[null, "https://app.example.com/assets/vendor.js?v=3", 12, 40],
				["loadUser", "https://app.example.com/assets/index-Bx81.js", 2, 10],
				["Store", "webpack-internal:///./src/store.ts", 7, 3],
				["eval", "https://app.example.com/assets/index-Bx81.js", 3, 15],
				["Array.map", null, null, null],
			])
		expect
			.soft(parsed.frames[0]?.raw)
			.toBe("at handleClick (https://app.example.com/assets/index-Bx81.js:1:2345)")
	}
	{
		// keeps a header with an `@` in its message as the message, not a frame
		const parsed = parseJsStack(
			"Error: invalid token for user@api:401\n    at a (https://a.test/app.js:1:5)\nrender@https://a.test/app.js:2:3",
		)
		expect.soft(parsed.message).toBe("Error: invalid token for user@api:401")
		expect.soft(Arr.map(parsed.frames, (frame) => [frame.function, frame.url])).toEqual([
			["a", "https://a.test/app.js"],
			["render", "https://a.test/app.js"],
		])
	}
})

describe("decodeDebugIds", () => {
	it("reads the JSON object and treats anything else as empty", () => {
		const ids = decodeDebugIds('{"https://a.example/x.js":"0f1e2d3c-0000-4000-8000-000000000001"}')
		expect(ids.get("https://a.example/x.js")).toBe("0f1e2d3c-0000-4000-8000-000000000001")
		expect(decodeDebugIds(undefined).size).toBe(0)
		expect(decodeDebugIds("{not json").size).toBe(0)
		expect(decodeDebugIds('["a"]').size).toBe(0)
		expect(decodeDebugIds('{"a":1}').size).toBe(0)
	})
})

describe("urlMatchesMinifiedPath", () => {
	it("matches minified URLs to uploaded paths", () => {
		for (const [url, path, expected] of [
			["https://app.example.com/assets/index-Bx81.js", "assets/index-Bx81.js", true],
			["https://app.example.com/assets/index-Bx81.js?v=2#x", "assets/index-Bx81.js", true],
			["https://app.example.com/base/assets/index-Bx81.js", "assets/index-Bx81.js", true],
			["https://app.example.com/assets/index-Bx81.js", "/assets/index-Bx81.js", true],
			["https://app.example.com/myassets/index-Bx81.js", "assets/index-Bx81.js", false],
			["https://app.example.com/assets/index-Bx81.js", "assets/other.js", false],
			["file:///srv/app/dist/main.js", "dist/main.js", true],
			["app:///dist/main.js", "dist/main.js", true],
			["/srv/app/dist/main.js", "dist/main.js", true],
			["https://app.example.com/assets/index.js", "", false],
		] as const) {
			expect(urlMatchesMinifiedPath(url, path), url + " " + path).toBe(expected)
		}
	})
})

describe("isInAppPath", () => {
	it("classifies application frames", () => {
		for (const [path, expected] of [
			["src/components/Button.tsx", true],
			["https://app.example.com/assets/index.js", true],
			["../node_modules/react-dom/cjs/react-dom.development.js", false],
			["webpack/runtime/jsonp chunk loading", false],
			["webpack/bootstrap", false],
			["chrome-extension://abc/content.js", false],
			["moz-extension://abc/content.js", false],
			["safari-extension://abc/content.js", false],
			["node:internal/process/task_queues", false],
			["<anonymous>", false],
			["native", false],
		] as const) {
			expect(isInAppPath(path), path).toBe(expected)
		}
	})
})

describe("SymbolicatedStack schema", () => {
	it("round-trips the wire shape", () => {
		const wire = {
			status: "partial",
			frames: [
				{
					raw: "at a (https://x/a.js:1:1)",
					function: "a",
					file: "src/a.ts",
					line: 3,
					column: 1,
					in_app: true,
					resolved: true,
					context: { pre: ["x"], line: "y", post: [] },
				},
			],
			missing: ["https://x/b.js"],
		}
		expect(
			Schema.encodeSync(SymbolicatedStack)(Schema.decodeUnknownSync(SymbolicatedStack)(wire)),
		).toEqual(wire)
		expect(() => Schema.decodeUnknownSync(SymbolicatedStack)({ ...wire, status: "done" })).toThrow()
	})
})

import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"

import type { StackFrame, SymbolicatedStack } from "../errors/js-stack"
import { explainGrouping, groupingKey, groupingParts, type GroupingSample } from "./grouping"
import { compileGroupingRules, GroupingConfig, groupingConfigDigest, OrgGroupingRule } from "./grouping-rules"

const node = (
	type: string,
	message: string,
	frames: ReadonlyArray<string>,
	overrides: Partial<GroupingSample> = {},
): GroupingSample => ({
	serviceName: "api",
	exceptionType: type,
	statusMessage: message,
	exceptionStacktrace: Arr.join(
		[`${type}: ${message}`, ...Arr.map(frames, (frame) => `    at ${frame}`)],
		"\n",
	),
	...overrides,
})

describe("org grouping rules", () => {
	const rules = (...list: ReadonlyArray<ConstructorParameters<typeof OrgGroupingRule>[0]>) =>
		compileGroupingRules(
			new GroupingConfig({ rules: Arr.map(list, (rule) => new OrgGroupingRule(rule)) }),
		)

	it("a merge rule joins every matching error of a service, whatever the message", () => {
		const timeouts = rules({ id: "db-timeouts", kind: "merge", message: "*timed out*" })
		const a = node("TypeError", "query on orders timed out after 30s", ["a (/app/a.ts:1:1)"])
		const b = node("RangeError", "insert into events timed out", ["b (/app/b.ts:1:1)"])
		const other = node("TypeError", "connection refused", ["a (/app/a.ts:1:1)"])
		expect(explainGrouping(a, timeouts).orgRule?.id).toBe("db-timeouts")
		expect(groupingKey(a, timeouts)).toBe(groupingKey(b, timeouts))
		expect(groupingKey(other, timeouts)).not.toBe(groupingKey(a, timeouts))
	})

	it("a library-frames rule keys an error on its caller instead of a shared package", () => {
		const shared = rules({ id: "acme-http", kind: "library-frames", frame: "*packages/http/*" })
		const viaCheckout = node("FetchFailed", "", [
			"request (/app/packages/http/client.ts:4:2)",
			"loadCart (/app/checkout/cart.ts:9:1)",
		])
		const viaBilling = node("FetchFailed", "", [
			"request (/app/packages/http/client.ts:4:2)",
			"loadInvoice (/app/billing/invoice.ts:3:3)",
		])
		expect(groupingKey(viaCheckout)).toBe(groupingKey(viaBilling))
		expect(groupingKey(viaCheckout, shared)).not.toBe(groupingKey(viaBilling, shared))
		expect(explainGrouping(viaCheckout, shared).skippedFrames).toHaveLength(1)
	})

	it("lets a later rule override an earlier broad one, and matches services by glob", () => {
		const layered = rules(
			{ id: "all-type-errors", kind: "merge", exceptionType: "TypeError" },
			{ id: "checkout-plan", kind: "merge", service: "checkout-*", message: "*plan*" },
		)
		const plan = node("TypeError", "plan missing", ["a (/app/a.ts:1:1)"], { serviceName: "checkout-web" })
		const other = node("TypeError", "cart empty", ["a (/app/a.ts:1:1)"], { serviceName: "checkout-web" })
		expect(explainGrouping(plan, layered).orgRule?.id).toBe("checkout-plan")
		expect(explainGrouping(other, layered).orgRule?.id).toBe("all-type-errors")
	})

	it("applies a frame rule only to the errors its other fields name", () => {
		const scoped = rules({
			id: "http",
			kind: "library-frames",
			exceptionType: "FetchFailed",
			frame: "*packages/http/*",
		})
		const frames = ["request (/app/packages/http/client.ts:4:2)", "loadCart (/app/checkout/cart.ts:9:1)"]
		expect(explainGrouping(node("FetchFailed", "", frames), scoped).skippedFrames).toHaveLength(1)
		expect(explainGrouping(node("OtherFailed", "", frames), scoped).skippedFrames).toHaveLength(0)
	})

	it("matches a hostile glob against a long message in bounded time", () => {
		const hostile = rules({ id: "h", kind: "merge", message: `${Str.repeat(40)("*a")}*b` })
		const started = performance.now()
		groupingKey(node("TypeError", Str.repeat(5000)("a"), []), hostile)
		expect(performance.now() - started).toBeLessThan(200)
	})

	it("leaves the default grouping untouched with no rules, and names no rules with an empty digest", () => {
		const sample = node("TypeError", "boom", ["a (/app/a.ts:1:1)", "b (/app/b.ts:2:2)"])
		expect(groupingKey(sample, rules())).toBe(groupingKey(sample))
		expect(groupingConfigDigest(new GroupingConfig({ rules: [] }))).toBe("")
	})
})

describe("source-mapped frames", () => {
	const mappedFrame = (raw: string, fn: string | null, file: string): StackFrame => ({
		raw,
		function: fn,
		function_from_map: fn !== null,
		file,
		line: 12,
		column: 4,
		in_app: !Str.includes("node_modules/")(file),
		resolved: true,
		context: null,
	})
	const stackOf = (frames: ReadonlyArray<StackFrame>): SymbolicatedStack => {
		const resolved = Arr.filter(frames, (frame) => frame.resolved).length
		return {
			status: resolved === 0 ? "missing_map" : resolved === frames.length ? "resolved" : "partial",
			frames,
			missing: [],
		}
	}
	const withStack = (sample: GroupingSample, frames: ReadonlyArray<StackFrame>): GroupingSample => ({
		...sample,
		symbolicatedStack: stackOf(frames),
	})

	it("keeps the rules above frames in front: custom keys, org merges, chunk loads, type and message", () => {
		const frames = [
			mappedFrame("at a (https://app.example/a-1.js:1:1)", "renderInvoice", "src/invoice.ts"),
		]
		const custom = withStack(node("TypeError", "boom", ["a (https://app.example/a-1.js:1:1)"]), frames)
		const keyed = { ...custom, customFingerprint: "invoice" }
		expect(groupingParts(keyed).rule).toBe("custom")
		const extended = { ...custom, customFingerprint: "{{default}} tenant-a" }
		expect(groupingParts(extended).parts).toContain("tenant-a")
		expect(groupingParts(extended).rule).toBe("source-mapped")

		const merge = compileGroupingRules(
			new GroupingConfig({
				rules: [new OrgGroupingRule({ id: "booms", kind: "merge", message: "boom" })],
			}),
		)
		expect(groupingParts(custom, merge).rule).toBe("org-rule")

		const chunk = withStack(
			node("TypeError", "Failed to fetch dynamically imported module: https://app.example/a-1.js", []),
			frames,
		)
		expect(groupingParts(chunk).rule).toBe("chunk-load")

		const tagged = withStack(
			node("InvoiceMissing", "no invoice", ["a (https://app.example/a-1.js:1:1)"]),
			frames,
		)
		expect(groupingParts(tagged).rule).toBe("type-message")
		expect(groupingKey(tagged)).toBe(groupingKey(stripStack(tagged)))
	})
})

const stripStack = ({ symbolicatedStack: _stack, ...sample }: GroupingSample): GroupingSample => sample

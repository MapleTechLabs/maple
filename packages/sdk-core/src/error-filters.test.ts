import { beforeEach, describe, expect, it } from "vitest"
import { type ErrorFilter, type ErrorFilterOptions, frameUrls, makeErrorFilter } from "./error-filters"

const V8_STACK = `TypeError: x is undefined
    at render (https://app.test/assets/index-abc.js:10:5)
    at https://cdn.test/vendor.js:1:200`

const errorWith = (message: string, stack?: string, name = "Error"): Error => {
	const error = new Error(message)
	error.name = name
	if (stack === undefined) delete error.stack
	else error.stack = stack
	return error
}
let shouldCapture: ErrorFilter = makeErrorFilter()
const configureErrorFilters = (options: ErrorFilterOptions): void => {
	shouldCapture = makeErrorFilter(options)
}
/** As the SDK calls it for a thrown Error: the error is its own original. */
const check = (error: Error, frameUrl?: string): boolean =>
	shouldCapture(error, { source: "captureException", originalError: error }, frameUrl)

beforeEach(() => configureErrorFilters({}))

describe("frameUrls", () => {
	it("reads line-only frames, async frames and ports, and skips frames with no script URL", () => {
		expect(
			frameUrls(
				[
					"    at async load (https://app.test:8443/a.js:12)",
					"    at https://app.test/b.js:3:4",
					"    at native",
					"    at f (<anonymous>)",
					"g@https://app.test/c.js:5:6",
				].join("\n"),
			),
		).toEqual(["https://app.test:8443/a.js", "https://app.test/b.js", "https://app.test/c.js"])
	})
})

describe("makeErrorFilter", () => {
	it("matches allowUrls and denyUrls against the top frame only", () => {
		configureErrorFilters({ denyUrls: ["cdn.test"] })
		expect(check(errorWith("x", V8_STACK))).toBe(true)
		configureErrorFilters({ allowUrls: [/^https:\/\/app\.test\//] })
		expect(check(errorWith("x", V8_STACK))).toBe(true)
		expect(check(errorWith("x", "Error: x\n    at f (https://widget.test/w.js:1:1)"))).toBe(false)
		expect(check(errorWith("no frames"))).toBe(true)
		expect(check(errorWith("no frames"), "https://widget.test/w.js")).toBe(false)
		// These name no script, so the lists cannot judge them.
		for (const filename of ["", " ", "<anonymous>", "[native code]"])
			expect(check(errorWith("no frames"), filename)).toBe(true)
	})

	it("lets beforeCapture drop an error, and keeps it when the hook throws", () => {
		const seen: unknown[] = []
		configureErrorFilters({
			beforeCapture: (error, { originalError }) => {
				seen.push(originalError)
				return error.message !== "drop me"
			},
		})
		expect(
			shouldCapture(errorWith("drop me"), { source: "unhandledrejection", originalError: "raw" }),
		).toBe(false)
		expect(seen).toEqual(["raw"])
		configureErrorFilters({
			beforeCapture: () => {
				throw new Error("hook bug")
			},
		})
		expect(check(errorWith("keep me"))).toBe(true)
	})

	it("drops the link scanner's rejection by default and keeps look-alikes", () => {
		const scanner = "Object Not Found Matching Id:2, MethodName:update, ParamCount:4"
		const rejected = (message: string) =>
			shouldCapture(errorWith(message), { source: "unhandledrejection", originalError: message })
		expect(rejected(scanner)).toBe(false)
		expect(rejected(`${scanner} in checkout`)).toBe(true)
		expect(rejected("Object Not Found Matching Id: order-7")).toBe(true)
		configureErrorFilters({ defaultFilters: false })
		expect(rejected(scanner)).toBe(true)
	})
})

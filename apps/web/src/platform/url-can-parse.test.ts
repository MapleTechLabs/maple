import { assert, describe, it } from "@effect/vitest"
import { installUrlCanParse, type UrlParseSupport } from "./url-can-parse"

describe("installUrlCanParse", () => {
	it("answers as the browser does when the method is missing", () => {
		const target: UrlParseSupport = {}
		installUrlCanParse(target)
		const cases: ReadonlyArray<readonly [string, string?]> = [
			["https://acme.example/a"],
			["/quick-start", "https://x.invalid"],
			["/quick-start"],
			["https://"],
			[""],
		]
		for (const [url, base] of cases) {
			assert.strictEqual(target.canParse?.(url, base), URL.canParse(url, base), `${url} ${base}`)
		}
	})

	it("leaves the browser's own method alone", () => {
		const own = () => true
		const target = { canParse: own }
		installUrlCanParse(target)
		assert.strictEqual(target.canParse, own)
	})
})

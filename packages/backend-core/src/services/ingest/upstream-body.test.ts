import { describe, expect, it } from "vitest"
import { isIngestRefusal, summarizeUpstreamBody } from "./upstream-body"
import { Array as Arr } from "effect"

describe("summarizeUpstreamBody", () => {
	it("keeps only visible text for markup without a title", () => {
		expect(summarizeUpstreamBody("<html><body><h1>Forbidden</h1></body></html>", {})).toBe(
			"HTML response: Forbidden",
		)
		expect(summarizeUpstreamBody('  <div class="err"><b>Access</b> denied</div>', {})).toBe(
			"HTML response: Access denied",
		)
		expect(summarizeUpstreamBody("<script>window.__cf={a:1}</script><p>Blocked</p>", {})).toBe(
			"HTML response: Blocked",
		)
		expect(summarizeUpstreamBody("<script>var x = 1</script>", {})).toBe("HTML response")
	})
})

describe("isIngestRefusal", () => {
	it("treats billing and key refusals as refusals, not transient errors", () => {
		expect(Arr.every([401, 402, 403], isIngestRefusal)).toBe(true)
		expect(Arr.some([400, 429, 500, 503], isIngestRefusal)).toBe(false)
	})
})

import { describe, expect, it } from "vitest"
import { pullRequestAddressOf, shellQuoted, webAddressOf } from "./web-address"

describe("webAddressOf", () => {
	it("stores the parsed address", () => {
		expect(webAddressOf("HTTPS://Example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c")
	})

	it.each([
		["another scheme", "javascript:alert(1)"],
		["a login", "https://user:secret@example.com/"],
		["a name before the host", "https://github.com@example.com/"],
		["a space", "https://example.com/a b"],
		["a line break", "https://example.com/\nrun this"],
		["a hidden character", "https://example.com/\u202eabc"],
		["no address", "example.com/a"],
	])("refuses %s", (_name, value) => {
		expect(webAddressOf(value)).toBeNull()
	})
})

describe("pullRequestAddressOf", () => {
	it("takes the addresses of code hosts", () => {
		const address = "https://github.com/acme/shop.api/pull/12"
		expect(pullRequestAddressOf(address)).toBe(address)
		expect(pullRequestAddressOf("https://gitlab.com/~acme/shop/-/merge_requests/3")).not.toBeNull()
	})

	it.each(["https://github.com/a/b/pull/1;ls", "https://github.com/a/$(ls)", "https://github.com/a/b?c=d"])(
		"refuses %s",
		(value) => {
			expect(pullRequestAddressOf(value)).toBeNull()
		},
	)
})

describe("shellQuoted", () => {
	it("keeps a quote inside the word", () => {
		expect(shellQuoted("it's")).toBe(`'it'\\''s'`)
	})
})

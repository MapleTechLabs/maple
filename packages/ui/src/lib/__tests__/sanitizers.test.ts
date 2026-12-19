import { describe, expect, it } from "vitest"
import {
	escapeJsonInHtml,
	validateCssColor,
	validateInternalRedirect,
	validateUrlScheme,
} from "../sanitizers"

describe("validateCssColor", () => {
	it("accepts supported CSS colors", () => {
		for (const value of [
			"#fff",
			"#ffffff",
			"rgb(0, 0, 0)",
			"hsl(0 0% 0%)",
			"oklch(0.696 0.17 162.48)",
			"oklab(0.7 0.1 -0.05)",
			"var(--color-primary)",
			"transparent",
			"currentColor",
		]) {
			expect(validateCssColor(value), value).toBe(value)
		}
	})

	it("rejects unsafe CSS values", () => {
		for (const value of ["red; background:url(http://x)", "</style>", "<script>alert(1)</script>", ";"]) {
			expect(validateCssColor(value), value).toBeNull()
		}
	})

	it("rejects empty / null", () => {
		expect(validateCssColor("")).toBeNull()
		expect(validateCssColor(null)).toBeNull()
		expect(validateCssColor(undefined)).toBeNull()
	})
})

describe("validateUrlScheme", () => {
	it("accepts supported URL schemes and paths", () => {
		for (const value of [
			"https://example.com",
			"http://example.com/x",
			"mailto:hi@example.com",
			"/relative/path",
			"/page?x=1",
		]) {
			expect(validateUrlScheme(value), value).toBe(value)
		}
	})

	it("rejects unsafe URL schemes", () => {
		for (const value of [
			"javascript:alert(1)",
			"JAVASCRIPT:alert(1)",
			"data:text/html,<script>",
			"vbscript:msgbox(1)",
			"//attacker.com/",
			"file:///etc/passwd",
			"",
		]) {
			expect(validateUrlScheme(value), value).toBeNull()
		}
	})
})

describe("escapeJsonInHtml", () => {
	it("escapes script-terminator characters", () => {
		const escaped = escapeJsonInHtml(JSON.stringify({ msg: "</script><script>alert(1)</script>" }))
		expect(escaped).not.toContain("</script>")
		expect(escaped).toContain("\\u003c/script\\u003e")
	})
	it("escapes line terminators", () => {
		const lineSep = String.fromCharCode(0x2028)
		const paraSep = String.fromCharCode(0x2029)
		const escaped = escapeJsonInHtml(JSON.stringify({ msg: `a${lineSep}b${paraSep}c` }))
		expect(escaped).toContain("\\u2028")
		expect(escaped).toContain("\\u2029")
	})
})

describe("validateInternalRedirect", () => {
	it("accepts internal destinations", () => {
		for (const value of ["/", "/dashboard", "/path?x=1", "/a/b#c"]) {
			expect(validateInternalRedirect(value), value).toBe(value)
		}
	})

	it("rejects external destinations", () => {
		for (const value of [
			"//attacker.com",
			"https://attacker.com",
			"javascript:alert(1)",
			"dashboard",
			"",
			"/\\bad",
		]) {
			expect(validateInternalRedirect(value), value).toBeNull()
		}
	})

	it("rejects ambiguous redirects", () => {
		for (const value of [
			"/\tevil.com",
			"/%09/evil.com",
			"/\n/evil.com",
			"/%0a/evil.com",
			"/%5cevil.com",
			"/%2F/evil.com",
			"/a\\b",
			"/x%00y",
		]) {
			expect(validateInternalRedirect(value), value).toBeNull()
		}
	})

	it("keeps ordinary percent-encoded paths", () => {
		expect(validateInternalRedirect("/search?q=a%20b%2Fc")).toBe("/search?q=a%20b%2Fc")
	})
})

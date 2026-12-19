import { expect, it } from "vitest"
import {
	escapeJsonInHtml,
	validateCssColor,
	validateInternalRedirect,
	validateUrlScheme,
} from "../sanitizers"

it("validateCssColor", () => {
	// accepts supported CSS colors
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
		expect.soft(validateCssColor(value), value).toBe(value)
	}

	// rejects unsafe CSS values
	for (const value of ["red; background:url(http://x)", "</style>", "<script>alert(1)</script>", ";"]) {
		expect.soft(validateCssColor(value), value).toBeNull()
	}

	// rejects empty / null
	expect.soft(validateCssColor("")).toBeNull()
	expect.soft(validateCssColor(null)).toBeNull()
	expect.soft(validateCssColor(undefined)).toBeNull()
})

it("validateUrlScheme", () => {
	// accepts supported URL schemes and paths
	for (const value of [
		"https://example.com",
		"http://example.com/x",
		"mailto:hi@example.com",
		"/relative/path",
		"/page?x=1",
	]) {
		expect.soft(validateUrlScheme(value), value).toBe(value)
	}

	// rejects unsafe URL schemes
	for (const value of [
		"javascript:alert(1)",
		"JAVASCRIPT:alert(1)",
		"data:text/html,<script>",
		"vbscript:msgbox(1)",
		"//attacker.com/",
		"file:///etc/passwd",
		"",
	]) {
		expect.soft(validateUrlScheme(value), value).toBeNull()
	}
})

it("escapeJsonInHtml", () => {
	{
		// escapes script-terminator characters
		const escaped = escapeJsonInHtml(JSON.stringify({ msg: "</script><script>alert(1)</script>" }))
		expect.soft(escaped).not.toContain("</script>")
		expect.soft(escaped).toContain("\\u003c/script\\u003e")
	}
	{
		// escapes line terminators
		const lineSep = String.fromCharCode(0x2028)
		const paraSep = String.fromCharCode(0x2029)
		const escaped = escapeJsonInHtml(JSON.stringify({ msg: `a${lineSep}b${paraSep}c` }))
		expect.soft(escaped).toContain("\\u2028")
		expect.soft(escaped).toContain("\\u2029")
	}
})

it("validateInternalRedirect", () => {
	// accepts internal destinations
	for (const value of ["/", "/dashboard", "/path?x=1", "/a/b#c"]) {
		expect.soft(validateInternalRedirect(value), value).toBe(value)
	}

	// rejects external destinations
	for (const value of [
		"//attacker.com",
		"https://attacker.com",
		"javascript:alert(1)",
		"dashboard",
		"",
		"/\\bad",
	]) {
		expect.soft(validateInternalRedirect(value), value).toBeNull()
	}

	// rejects ambiguous redirects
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
		expect.soft(validateInternalRedirect(value), value).toBeNull()
	}

	// keeps ordinary percent-encoded paths
	expect.soft(validateInternalRedirect("/search?q=a%20b%2Fc")).toBe("/search?q=a%20b%2Fc")
})

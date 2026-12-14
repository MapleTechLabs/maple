import { describe, expect, it } from "vitest"
import { resolveColor, tokenProperty } from "./theme-colors"

describe("theme-colors", () => {
	it("extracts custom property names from var() and bare tokens", () => {
		expect(tokenProperty("var(--severity-error)")).toBe("--severity-error")
		expect(tokenProperty("var(--color-severity-error)")).toBe("--color-severity-error")
		expect(tokenProperty("--chart-1")).toBe("--chart-1")
		expect(tokenProperty("#ed9235")).toBeUndefined()
	})

	it("resolves --color-* tokens against their base theme property", () => {
		const lightTheme = {
			"--severity-error": "oklch(0.637 0.237 25.331)",
			"--severity-info": "oklch(0.64 0.15 162)",
		}
		expect(resolveColor(lightTheme, "var(--severity-error)")).toBe("oklch(0.637 0.237 25.331)")
		expect(resolveColor(lightTheme, "var(--color-severity-error)")).toBe("oklch(0.637 0.237 25.331)")
		expect(resolveColor(lightTheme, "var(--color-severity-info)")).toBe("oklch(0.64 0.15 162)")
	})

	it("prefers an explicit --color-* entry when both are present", () => {
		const theme = {
			"--severity-error": "oklch(0.637 0.237 25.331)",
			"--color-severity-error": "oklch(0.555 0.205 26)",
		}
		expect(resolveColor(theme, "var(--color-severity-error)")).toBe("oklch(0.555 0.205 26)")
	})

	it("keeps different service hues before the theme mount, even with a chart fallback", () => {
		expect(resolveColor({}, "var(--identity-0)", "#fff")).toBe("oklch(0.57 0.17 250)")
		expect(resolveColor({}, "var(--identity-1)", "#fff")).toBe("oklch(0.57 0.17 185)")
	})
	it("falls back to tokenFallback when the token is unresolved", () => {
		expect(resolveColor({}, "var(--primary)")).toBe("#ed9235")
		expect(resolveColor({}, "var(--color-primary)")).toBe("#ed9235")
		expect(resolveColor({}, "#123456")).toBe("#123456")
	})
})

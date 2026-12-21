import { exampleFor } from "./Preview"
import { describe, expect, it } from "vitest"
import { iconSvg } from "../../lib/icon-svg"
import { components, pages } from "./catalog"
import { icons } from "./icons"

describe("public design system", () => {
	it("has a unique route and navigation target for each page", () => {
		expect(new Set(pages.map((page) => page.slug)).size).toBe(pages.length)
		expect(new Set(pages.map((page) => page.href)).size).toBe(pages.length)
	})

	it("publishes one live example per component", () => {
		for (const { slug } of components) {
			const { example, controls } = exampleFor(slug)
			expect(example, slug).toBeTypeOf("function")
			expect(Object.keys(controls).length, slug).toBeGreaterThan(0)
			for (const values of Object.values(controls)) {
				expect(values.length, slug).toBeGreaterThan(1)
				expect(new Set(values).size, slug).toBe(values.length)
			}
		}
	})

	it("only lists standalone, themeable SVG glyphs", () => {
		expect(new Set(icons).size).toBe(icons.length)
		expect(icons).not.toContain("MapleMark")
		expect(icons).not.toContain("GithubIcon")
		for (const name of icons) {
			const svg = iconSvg(name)
			expect(svg).toMatch(/^<svg .*viewBox=/)
			expect(svg).toContain("currentColor")
			expect(svg).not.toMatch(/<(image|text|foreignObject|script|use)\b/)
		}
	})
})
